/* tests/http-live.test.mjs -- weather.js getText against REAL libsoup and two
 * loopback Soup.Server origins. Deliberately does NOT import soup-mock.mjs:
 * the mock replaces send_and_read_async, so libsoup's redirect handling and
 * its header-value warning never run there. Loopback only (127.0.0.1); no
 * request leaves the host. Needs a working `lo`; inside a network namespace run
 *   unshare -rn sh -c 'ip link set lo up && gjs -m tests/http-live.test.mjs'
 */
import { file, test, eq, ok, report } from './harness.mjs';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';
import { getText, HttpError } from '../weather.js';

file('http-live');

const CANARY = 'QA0OPENAQ0CANARY0KEY0e8d2b6f41a07';
const KEY_HEAD = CANARY.slice(0, 20);
const KEY_TAIL = CANARY.slice(20);

let glibLog = null;
const QUIET = GLib.LogLevelFlags.LEVEL_DEBUG | GLib.LogLevelFlags.LEVEL_INFO;
GLib.log_set_writer_func((level, fields) => {
    const raw = fields.MESSAGE;
    const text = raw ? new TextDecoder().decode(raw) : '';
    if (glibLog)
        glibLog.push(text);
    else if (text && !(level & QUIET))
        print(text);
    return GLib.LogWriterOutput.HANDLED;
});

function startOrigin(handler) {
    const server = new Soup.Server({});
    const hits = [];
    server.add_handler(null, (_srv, msg) => {
        const headers = {};
        msg.get_request_headers().foreach((k, v) => {
            headers[k.toLowerCase()] = v;
        });
        hits.push({path: msg.get_uri().get_path(), headers});
        handler(msg);
    });
    server.listen_local(0, Soup.ServerListenOptions.IPV4_ONLY);
    const port = server.get_uris()[0].get_port();
    return {server, hits, base: `http://127.0.0.1:${port}`};
}

function reply(msg, status, body, extraHeaders = {}) {
    for (const [k, v] of Object.entries(extraHeaders))
        msg.get_response_headers().append(k, v);
    msg.set_status(status, null);
    msg.set_response('text/plain', Soup.MemoryUse.COPY, new TextEncoder().encode(body));
}

const target = startOrigin(msg => reply(msg, 200, 'landed'));
const origin = startOrigin(msg => reply(msg, 302, '', {Location: `${target.base}/landing`}));

async function outcome(promise) {
    try {
        return {value: await promise};
    } catch (err) {
        return {err};
    }
}

function resetHits() {
    origin.hits.length = 0;
    target.hits.length = 0;
}

/* Control: proves the loopback pair really redirects and libsoup really
 * forwards the key, so the noRedirect lock below can fail. */
resetHits();
const followed = await outcome(getText(`${origin.base}/start`, {headers: {'X-API-Key': CANARY}}));
test('control: default getText follows a cross-origin 302 and forwards X-API-Key', () => {
    eq(followed.err?.message, undefined, 'default request must resolve (is lo up?):');
    eq(followed.value, 'landed');
    eq(target.hits.length, 1, 'target hits');
    eq(target.hits[0].headers['x-api-key'], CANARY, 'forwarded header');
});

resetHits();
const blocked = await outcome(getText(`${origin.base}/start`,
    {headers: {'X-API-Key': CANARY}, noRedirect: true}));
test('F-2: noRedirect surfaces the 302 as HttpError and the other origin sees nothing', () => {
    ok(blocked.err instanceof HttpError, `expected HttpError, got ${blocked.err ?? blocked.value}`);
    eq(blocked.err.status, 302);
    eq(origin.hits.length, 1, 'origin hits');
    eq(origin.hits[0].headers['x-api-key'], CANARY, 'first hop still carries the key');
    eq(target.hits.length, 0, 'target hits');
});

resetHits();
glibLog = [];
const wrapped = await outcome(getText(`${target.base}/plain`,
    {headers: {'X-API-Key': `${KEY_HEAD}\n${KEY_TAIL}`}, noRedirect: true}));
const logged = glibLog.join('\n');
glibLog = null;
test('F-1: a wrapped key is refused before libsoup, so no request and no journal line carry it', () => {
    ok(wrapped.err instanceof Error, 'must reject');
    eq(wrapped.err.message, 'bad header value: X-API-Key');
    eq(target.hits.length, 0, 'target hits');
    ok(!logged.includes(KEY_HEAD) && !logged.includes(KEY_TAIL),
        `key half reached the log: ${logged}`);
});

origin.server.disconnect();
target.server.disconnect();

report('http-live');
