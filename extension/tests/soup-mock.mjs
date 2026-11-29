/* tests/soup-mock.mjs -- in-process mocked HTTP for plain-gjs unit tests.
 * Patches Soup.Session.prototype.send_and_read_async / send_and_read_finish
 * and Soup.Message.prototype.get_status / get_response_headers. Messages
 * stay real, so getText's add_flags(NO_REDIRECT) is recorded as call.flags.
 * Import this BEFORE the module under test so no request ever hits the network.
 */
import Soup from 'gi://Soup?version=3.0';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

export const calls = [];          // {method, url, headers:{}, flags, userAgent, timeout, at}
const routes = [];                // {match: RegExp|string|fn, reply: object|fn(call)}
const pending = new WeakMap();    // GAsyncResult stand-in -> reply
const statusOf = new WeakMap();   // Soup.Message -> status
const respHdrs = new WeakMap();   // Soup.Message -> Soup.MessageHeaders
const activeTimers = new Set();   // GLib source ids for clean reset()

export function route(match, reply) {
    routes.push({match, reply});
}

export function reset() {
    routes.length = 0;
    calls.length = 0;
    for (const id of activeTimers)
        GLib.source_remove(id);
    activeTimers.clear();
}

function matchRoute(entry, url, call) {
    if (typeof entry.match === 'string')
        return url.includes(entry.match);
    if (entry.match instanceof RegExp)
        return entry.match.test(url);
    return entry.match(call);
}

Soup.Session.prototype.send_and_read_async = function (msg, _prio, cancellable, callback) {
    if (cancellable && cancellable.is_cancelled()) {
        const token = {};
        pending.set(token, {
            error: 'Operation was cancelled',
            ioCode: Gio.IOErrorEnum.CANCELLED,
        });
        const id = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            activeTimers.delete(id);
            callback(this, token);
            return GLib.SOURCE_REMOVE;
        });
        activeTimers.add(id);
        return;
    }

    const url = msg.get_uri().to_string();
    const headers = {};
    msg.get_request_headers().foreach((k, v) => {
        headers[k.toLowerCase()] = v;
    });
    const call = {
        method: msg.get_method(),
        url,
        headers,
        flags: msg.get_flags(),
        userAgent: this.user_agent,
        timeout: this.timeout,
        at: Date.now(),
    };
    calls.push(call);

    const matched = routes.find(entry => matchRoute(entry, url, call));
    const reply = matched
        ? (typeof matched.reply === 'function' ? matched.reply(call) : matched.reply)
        : {error: 'soup-mock: unrouted request'};

    let settled = false;
    let timerId = 0;
    let cancelId = 0;

    if (cancellable) {
        cancelId = cancellable.connect(() => {
            if (settled)
                return;
            settled = true;
            if (timerId) {
                activeTimers.delete(timerId);
                GLib.source_remove(timerId);
                timerId = 0;
            }
            const cancelToken = {};
            pending.set(cancelToken, {
                error: 'Operation was cancelled',
                ioCode: Gio.IOErrorEnum.CANCELLED,
            });
            const id = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                activeTimers.delete(id);
                callback(this, cancelToken);
                return GLib.SOURCE_REMOVE;
            });
            activeTimers.add(id);
        });
    }

    if (reply.hang)
        return;

    const token = {};
    pending.set(token, reply);
    statusOf.set(msg, reply.status ?? 200);
    const respHeaders = Soup.MessageHeaders.new(Soup.MessageHeadersType.RESPONSE);
    for (const [k, v] of Object.entries(reply.headers ?? {}))
        respHeaders.append(k, String(v));
    respHdrs.set(msg, respHeaders);

    timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, reply.delayMs ?? 0, () => {
        activeTimers.delete(timerId);
        timerId = 0;
        if (settled)
            return GLib.SOURCE_REMOVE;
        settled = true;
        if (cancellable && cancelId) {
            cancellable.disconnect(cancelId);
            cancelId = 0;
        }
        callback(this, token);
        return GLib.SOURCE_REMOVE;
    });
    activeTimers.add(timerId);
};

Soup.Session.prototype.send_and_read_finish = function (token) {
    const reply = pending.get(token);
    if (reply.error) {
        if (reply.error instanceof GLib.Error || reply.error instanceof Error)
            throw reply.error;
        throw new GLib.Error(
            Gio.io_error_quark(),
            reply.ioCode ?? Gio.IOErrorEnum.TIMED_OUT,
            String(reply.error),
        );
    }
    const body = reply.body === undefined || reply.body === null
        ? ''
        : (typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body));
    return new GLib.Bytes(new TextEncoder().encode(body));
};

const realStatus = Soup.Message.prototype.get_status;
Soup.Message.prototype.get_status = function () {
    return statusOf.has(this) ? statusOf.get(this) : realStatus.call(this);
};

const realHdrs = Soup.Message.prototype.get_response_headers;
Soup.Message.prototype.get_response_headers = function () {
    return respHdrs.get(this) ?? realHdrs.call(this);
};
