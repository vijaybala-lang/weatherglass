// tests/lib/fixture-transport.js — S1 offline deterministic FixtureTransport.
// Every unmatched URL rejects with TransportError('network') and is logged as
// 'unmatched', guaranteeing a fixture run can never reach the real network.

import GLib from 'gi://GLib?version=2.0';
import { TransportError, hostOf } from '../../src/http.js';

const DEFAULT_FIXTURES_DIR = GLib.filename_from_uri(import.meta.url)[0]
    .replace(/lib\/[^/]+$/, 'fixtures/default');

function matches(matcher, url, req) {
    if (matcher == null) return true;
    if (typeof matcher === 'string') return url.includes(matcher);
    if (matcher instanceof RegExp) return matcher.test(url);
    if (typeof matcher === 'function') return Boolean(matcher(url, req));
    return false;
}

function readFixtureFile(filePath, baseDir) {
    const fullPath = filePath.startsWith('/')
        ? filePath
        : `${baseDir ?? DEFAULT_FIXTURES_DIR}/${filePath}`;
    const [ok, bytes] = GLib.file_get_contents(fullPath);
    if (!ok) throw new Error(`Fixture file unreadable: ${fullPath}`);
    return new TextDecoder().decode(bytes);
}

function resolveBody(route, baseDir) {
    if (route.body !== undefined) return String(route.body);
    if (route.json !== undefined) return JSON.stringify(route.json);
    if (route.file !== undefined) return readFixtureFile(route.file, baseDir);
    return '';
}

export class FixtureTransport {
    #routes = [];
    #clock;
    #baseDir;
    #seq = 0;
    #held = [];
    log = [];

    constructor({ routes = [], clock = null, baseDir = null } = {}) {
        this.#clock = clock;
        this.#baseDir = baseDir;
        for (const r of routes)
            this.addRoute(r);
    }

    addRoute(route) {
        this.#routes.push({
            ...route,
            status: route.status ?? 200,
            headers: route.headers ? { ...route.headers } : {},
            hold: Boolean(route.hold),
            error: route.error ?? null,
            times: route.times ?? Infinity,
            _used: 0,
        });
    }

    #nowMs() {
        return this.#clock ? this.#clock.now() : 0;
    }

    send(req) {
        const url = String(req?.url ?? '');
        const seq = ++this.#seq;
        const startedAtMs = this.#nowMs();
        const host = hostOf(url);

        const route = this.#routes.find(r => r._used < r.times && matches(r.match, url, req));
        if (!route) {
            this.log.push({
                seq, url, host, startedAtMs,
                settledAtMs: this.#nowMs(),
                status: null,
                outcome: 'unmatched',
            });
            return Promise.reject(new TransportError('network', url));
        }
        route._used++;

        const entry = {
            seq, url, host, startedAtMs,
            settledAtMs: null,
            status: null,
            outcome: 'held',
        };
        this.log.push(entry);

        const settleWith = (resolve, reject, spec) => {
            entry.settledAtMs = this.#nowMs();
            if (spec.error) {
                const kind = spec.error === 'timeout' || spec.error === 'cancelled'
                    ? spec.error : 'network';
                entry.status = null;
                entry.outcome = kind;
                reject(new TransportError(kind, url));
                return;
            }
            const status = spec.status ?? 200;
            const body = resolveBody(spec, this.#baseDir);
            const headers = {};
            for (const [k, v] of Object.entries(spec.headers ?? {}))
                headers[String(k).toLowerCase()] = String(v);
            entry.status = status;
            entry.outcome = status >= 200 && status < 300 ? 'ok' : 'http';
            resolve({ status, body, headers });
        };

        if (route.hold) {
            return new Promise((resolve, reject) => {
                this.#held.push({ url, req, route, entry, resolve, reject, settleWith });
            });
        }

        return new Promise((resolve, reject) => {
            settleWith(resolve, reject, route);
        });
    }

    /** Settle held responses matching `matcher` (or all held responses if omitted). */
    release(matcher = null, override = null) {
        const remaining = [];
        let released = 0;
        for (const item of this.#held) {
            if (matches(matcher, item.url, item.req)) {
                released++;
                const spec = override ? { ...item.route, ...override } : item.route;
                item.settleWith(item.resolve, item.reject, spec);
            } else {
                remaining.push(item);
            }
        }
        this.#held = remaining;
        return released;
    }

    requestsTo(matcher = null) {
        return this.log.filter(e => matches(matcher, e.url, e));
    }

    resolvedCount() {
        return this.log.filter(e => e.outcome === 'ok' || e.outcome === 'http').length;
    }

    heldCount() {
        return this.#held.length;
    }

    resetLog() {
        this.log.length = 0;
    }
}

/** Build routes covering the four default cities, Berlin geocoding, and empty advisories. */
export function defaultFixtureRoutes({ hold = false, baseDir = DEFAULT_FIXTURES_DIR } = {}) {
    return [
        {
            match: url => url.includes('api.open-meteo.com/v1/forecast') && url.includes('latitude=12.97'),
            file: `${baseDir}/bengaluru.json`,
            hold,
        },
        {
            match: url => url.includes('api.open-meteo.com/v1/forecast') && url.includes('latitude=37.77'),
            file: `${baseDir}/san-francisco.json`,
            hold,
        },
        {
            match: url => url.includes('api.open-meteo.com/v1/forecast') && url.includes('latitude=51.50'),
            file: `${baseDir}/london.json`,
            hold,
        },
        {
            match: url => url.includes('api.open-meteo.com/v1/forecast') && url.includes('latitude=35.68'),
            file: `${baseDir}/tokyo.json`,
            hold,
        },
        {
            match: url => url.includes('geocoding-api.open-meteo.com/v1/search'),
            file: `${baseDir}/geocode-berlin.json`,
            hold,
        },
        {
            match: 'api.weather.gov/alerts/active',
            file: `${baseDir}/alerts-nws-empty.json`,
            hold,
        },
        {
            match: 'api.met.no/weatherapi/metalerts',
            file: `${baseDir}/alerts-met-empty.json`,
            hold,
        },
        {
            match: 'geo.weather.gc.ca/geomet',
            file: `${baseDir}/alerts-eccc-empty.json`,
            hold,
        },
        {
            match: 'feeds.meteoalarm.org/feeds/meteoalarm-legacy-atom-',
            file: `${baseDir}/alerts-meteoalarm-empty.xml`,
            hold,
        },
    ];
}
