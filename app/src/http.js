// http.js — S1 HTTP transport seam for WeatherGlass.
// All network I/O flows through this module. Tests install a deterministic
// FixtureTransport via setTransport() before app.run(); production uses the
// single shared SoupTransport session. Error messages name only the host,
// never query strings or coordinates.

import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import Soup from 'gi://Soup?version=3.0';

export const HTTP_TIMEOUT_SEC = 15;
export const USER_AGENT = 'dev.vijaybala.weatherglassapp/1.0 (standalone GJS app)';

/** Extract the hostname from a URL without leaking path or query parameters. */
export function hostOf(url) {
    const raw = String(url ?? '');
    try {
        const uri = GLib.Uri.parse(raw, GLib.UriFlags.NONE);
        const host = uri?.get_host();
        if (host) return host;
    } catch {
        // fall through to regex fallback
    }
    const m = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/?#:]+)/.exec(raw);
    return m ? m[1].replace(/^[^@]*@/, '') : 'unknown';
}

export class TransportError extends Error {
    kind;
    url;

    constructor(kind, url, message = null, options = undefined) {
        const host = hostOf(url);
        const normalizedKind = kind === 'timeout' || kind === 'cancelled' ? kind : 'network';
        super(message ?? `${normalizedKind} error contacting ${host}`, options);
        this.name = 'TransportError';
        this.kind = normalizedKind;
        this.url = String(url ?? '');
    }
}

export class HttpError extends Error {
    status;
    url;
    body;

    constructor(status, url, body = '', message = null) {
        const host = hostOf(url);
        const code = Number.isFinite(status) ? Math.trunc(status) : 0;
        const defaultMsg = code === 0
            ? `Invalid JSON response from ${host}`
            : `HTTP ${code} from ${host}`;
        super(message ?? defaultMsg);
        this.name = 'HttpError';
        this.status = code;
        this.url = String(url ?? '');
        this.body = body == null ? '' : String(body);
    }
}

/** Extract RFC 7807 / NWS JSON problem `type` field from a response body, or ''. */
export function problemType(body) {
    if (!body) return '';
    try {
        const parsed = typeof body === 'string' ? JSON.parse(body) : body;
        return typeof parsed?.type === 'string' ? parsed.type : '';
    } catch {
        return '';
    }
}

/** Default production transport backed by a single Soup.Session. */
export class SoupTransport {
    #session = null;

    #getSession() {
        if (!this.#session) {
            this.#session = new Soup.Session();
            this.#session.timeout = HTTP_TIMEOUT_SEC;
            this.#session.user_agent = USER_AGENT;
        }
        return this.#session;
    }

    send({ method = 'GET', url, headers = {} }) {
        return new Promise((resolve, reject) => {
            let msg;
            try {
                msg = Soup.Message.new(method, url);
            } catch (e) {
                reject(new TransportError('network', url, null, { cause: e }));
                return;
            }
            if (!msg) {
                reject(new TransportError('network', url));
                return;
            }
            const reqHeaders = msg.get_request_headers();
            for (const [k, v] of Object.entries(headers ?? {}))
                reqHeaders.replace(k, String(v));

            const session = this.#getSession();
            session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null, (_s, res) => {
                try {
                    const bytes = session.send_and_read_finish(res);
                    const status = msg.get_status();
                    if (!status) {
                        reject(new TransportError('network', url));
                        return;
                    }
                    const body = bytes ? new TextDecoder().decode(bytes.get_data()) : '';
                    const resHeaders = {};
                    msg.get_response_headers().foreach((name, value) => {
                        resHeaders[String(name).toLowerCase()] = value;
                    });
                    resolve({ status, body, headers: resHeaders });
                } catch (e) {
                    let kind = 'network';
                    if (e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.TIMED_OUT))
                        kind = 'timeout';
                    else if (e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        kind = 'cancelled';
                    reject(new TransportError(kind, url, null, { cause: e }));
                }
            });
        });
    }
}

const defaultTransport = new SoupTransport();
let _transport = defaultTransport;

export function setTransport(transport) {
    if (!transport || typeof transport.send !== 'function')
        throw new TypeError('transport must expose send({ method, url, headers })');
    _transport = transport;
}

export function resetTransport() {
    _transport = defaultTransport;
}

export async function httpGet(url, { accept = [200], headers = {} } = {}) {
    const res = await _transport.send({ method: 'GET', url, headers });
    const status = res?.status ?? 0;
    const body = res?.body == null ? '' : String(res.body);
    const resHeaders = res?.headers ?? {};
    if (Array.isArray(accept) && !accept.includes(status))
        throw new HttpError(status, url, body);
    return { status, body, headers: resHeaders };
}

export async function httpGetText(url, opts) {
    const { body } = await httpGet(url, opts);
    return body;
}

export async function httpGetJson(url, opts) {
    const { body } = await httpGet(url, opts);
    try {
        return JSON.parse(body);
    } catch {
        throw new HttpError(0, url, body);
    }
}
