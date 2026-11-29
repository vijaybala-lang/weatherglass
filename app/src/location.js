// location.js — My Location service (S4): GeoClue2 -> IP cascade + BigDataCloud
// reverse geocoding (design-doc.md §4.8).
// Port source pin: extension/weather.js at commit f7f1e2febacae9beeafc6a9014e8666c93f2aca0
// (blob 1ecc5b529a657e76db7be5fc72e586a5d88e526e).

import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import { httpGetJson } from './http.js';
import { clock } from './clock.js';
import { logw } from './bus.js';
import { _ } from './i18n.js';
import { isValidZone } from './timezone.js';

export const MY_LOCATION_ID = '@me';
export const DEFAULT_DESKTOP_ID = 'dev.vijaybala.weatherglassapp';
export const GEOCLUE_TIMEOUT_SEC = 5;
export const GEOCLUE_RETRY_SEC = 1800;       // first retry after 30 min, ...
export const GEOCLUE_RETRY_MAX_SEC = 86400;  // ... backing off to once a day
export const DETECT_TTL_SEC = 1800;          // 30-minute fix cache
export const MOVE_THRESHOLD_DEG = 0.05;      // cache miss when fix moves > 0.05 deg in either axis

export const IPINFO_API = 'https://ipinfo.io/json';
export const IPAPI_API = 'https://ipapi.co/json/';
export const REVERSE_GEOCODE_API = 'https://api.bigdatacloud.net/data/reverse-geocode-client';

function isValidLatLon(lat, lon) {
    return typeof lat === 'number' && Number.isFinite(lat) && lat >= -90 && lat <= 90
        && typeof lon === 'number' && Number.isFinite(lon) && lon >= -180 && lon <= 180;
}

function cleanStr(val) {
    return typeof val === 'string' ? val.trim() : '';
}

function parseCoord(val) {
    if (val === null || val === undefined) return NaN;
    if (typeof val === 'string' && !val.trim()) return NaN;
    return Number(val);
}

/** ipinfo.io ('loc: "lat,lon"') and ipapi.co (split fields) -> one fix shape,
 *  carrying a validated IANA timezone when present.
 *  Ported from extension/weather.js:1554-1562 (commit f7f1e2f). */
export function fixFromIp(raw) {
    if (!raw || typeof raw !== 'object')
        throw new Error('IP geolocation failed');

    let lat = NaN;
    let lon = NaN;
    if (typeof raw.loc === 'string' && raw.loc.trim()) {
        const parts = raw.loc.split(',');
        if (parts.length === 2) {
            lat = parseCoord(parts[0]);
            lon = parseCoord(parts[1]);
        }
    } else {
        lat = parseCoord(raw.latitude);
        lon = parseCoord(raw.longitude);
    }

    if (!isValidLatLon(lat, lon))
        throw new Error('IP geolocation failed');

    const city = cleanStr(raw.city);
    const country = cleanStr(raw.country);
    const countryCode = cleanStr(raw.country_code) || cleanStr(raw.countryCode) || country;
    const rawTz = cleanStr(raw.timezone);
    const timezone = rawTz && isValidZone(rawTz) ? rawTz : '';

    return {
        latitude: lat,
        longitude: lon,
        name: city || country || '',
        countryCode,
        timezone,
    };
}

/** BigDataCloud payload: city first, locality only as its fallback.
 *  Ported from extension/weather.js:1570-1572 (commit f7f1e2f). */
export function cityFromReverseGeocode(raw) {
    if (!raw || typeof raw !== 'object') return '';
    return cleanStr(raw.city) || cleanStr(raw.locality) || '';
}

/** Retry window after `failures` consecutive GeoClue failures (quadrupling, capped daily).
 *  Ported from extension/weather.js:1565-1567 (commit f7f1e2f). */
export function geoRetryDelaySec(failures = 0) {
    const n = Number.isFinite(failures) ? Math.max(0, Math.trunc(failures)) : 0;
    return Math.min(GEOCLUE_RETRY_SEC * (4 ** n), GEOCLUE_RETRY_MAX_SEC);
}

/** True iff two fixes differ by strictly more than `thresholdDeg` in either axis. */
export function fixMoved(a, b, thresholdDeg = MOVE_THRESHOLD_DEG) {
    if (!a || !b) return false;
    if (!isValidLatLon(a.latitude, a.longitude) || !isValidLatLon(b.latitude, b.longitude))
        return false;
    return Math.abs(a.latitude - b.latitude) > thresholdDeg
        || Math.abs(a.longitude - b.longitude) > thresholdDeg;
}

function sanitizeCachedFix(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const lat = parseCoord(raw.latitude);
    const lon = parseCoord(raw.longitude);
    if (!isValidLatLon(lat, lon)) return null;
    const rawTz = cleanStr(raw.timezone);
    const timezone = rawTz && isValidZone(rawTz) ? rawTz : '';
    const source = raw.source === 'geoclue' || raw.source === 'ip' ? raw.source : 'cache';
    return {
        latitude: lat,
        longitude: lon,
        name: cleanStr(raw.name),
        countryCode: cleanStr(raw.countryCode),
        timezone,
        source,
    };
}

function coordsFromCacheEntry(entry) {
    if (!entry || typeof entry !== 'object') return null;
    if (isValidLatLon(entry.data?.latitude, entry.data?.longitude))
        return { latitude: entry.data.latitude, longitude: entry.data.longitude };
    if (typeof entry.cityKey === 'string') {
        const m = /^(-?\d+),(-?\d+)$/.exec(entry.cityKey.trim());
        if (m) {
            const lat = Number(m[1]) / 1000;
            const lon = Number(m[2]) / 1000;
            if (isValidLatLon(lat, lon))
                return { latitude: lat, longitude: lon };
        }
    }
    return null;
}

/** Run one GeoClue2 Simple probe against an injected or imported `Geoclue`
 *  namespace, honoring `timeoutMs` (via S2 `clock`) and `cancellable`, and
 *  always cancelling `init_async` and disconnecting `notify::location` on
 *  settle, timeout, or abort. */
export function locateWithGeoclue(Geoclue, { desktopId, timeoutMs, cancellable = null } = {}) {
    if (cancellable?.is_cancelled?.())
        return Promise.reject(new Error('location probe cancelled'));

    const simple = new Geoclue.Simple({
        desktopId,
        accuracyLevel: Geoclue.AccuracyLevel.EXACT,
    });
    const innerCancellable = new Gio.Cancellable();

    return new Promise((resolve, reject) => {
        let sigId = 0;
        let timerId = 0;
        let cancelId = 0;
        let inCancelCb = false;
        let done = false;

        const finish = fn => {
            if (done) return;
            done = true;
            if (timerId) {
                clock.clearTimeout(timerId);
                timerId = 0;
            }
            if (sigId) {
                try { simple.disconnect(sigId); } catch {}
                sigId = 0;
            }
            if (cancelId) {
                const id = cancelId;
                cancelId = 0;
                if (!inCancelCb) {
                    try { cancellable?.disconnect?.(id); } catch {}
                }
            }
            fn();
        };

        if (cancellable && typeof cancellable.connect === 'function') {
            cancelId = cancellable.connect(() => {
                inCancelCb = true;
                try {
                    if (!innerCancellable.is_cancelled())
                        innerCancellable.cancel();
                    finish(() => reject(new Error('location probe cancelled')));
                } finally {
                    inCancelCb = false;
                }
            });
            if (done) return;
        }

        if (Number.isFinite(timeoutMs) && timeoutMs >= 0) {
            timerId = clock.setTimeout(timeoutMs, () => {
                timerId = 0;
                if (!innerCancellable.is_cancelled())
                    innerCancellable.cancel();
                finish(() => reject(new Error(`no fix within ${timeoutMs}ms`)));
            });
        }

        simple.init_async(GLib.PRIORITY_DEFAULT, innerCancellable, (client, res) => {
            let location = null;
            try {
                client.init_finish(res);
                if (done) return;
                location = client.get_location();
            } catch (err) {
                finish(() => reject(new Error(`access denied (${err.message})`)));
                return;
            }
            const take = loc => {
                if (!loc || !isValidLatLon(loc.latitude, loc.longitude)) {
                    finish(() => reject(new Error('invalid GeoClue location')));
                    return;
                }
                finish(() => resolve({
                    latitude: loc.latitude,
                    longitude: loc.longitude,
                }));
            };
            if (location) {
                take(location);
            } else {
                sigId = client.connect('notify::location', c => {
                    const next = c.get_location();
                    if (next) take(next);
                });
            }
        });
    });
}

/** Default production GeoClue2 bridge. Dynamically imports gi://Geoclue so
 *  tests and headless environments without the typelib never fail at import time. */
export const defaultGeoclue = {
    async locate({ desktopId, timeoutMs, cancellable = null }) {
        if (cancellable?.is_cancelled?.())
            throw new Error('location probe cancelled');
        const { default: Geoclue } = await import('gi://Geoclue');
        if (cancellable?.is_cancelled?.())
            throw new Error('location probe cancelled');
        return locateWithGeoclue(Geoclue, { desktopId, timeoutMs, cancellable });
    },
};

export class LocationService {
    #bus;
    #geoclue;
    #desktopId;
    #timeoutSec;
    #state = { status: 'off', fix: null, error: null };
    #started = false;
    #generation = 0;
    #inflight = null;
    #activeTimers = new Set();
    #abortProbe = null;
    #cachedFix = null;
    #cachedAtSec = -Infinity;
    #geoFailures = 0;
    #geoRetryAtSec = 0;
    #offConfig = null;

    constructor(bus, {
        geoclue = defaultGeoclue,
        desktopId = DEFAULT_DESKTOP_ID,
        timeoutSec = GEOCLUE_TIMEOUT_SEC,
    } = {}) {
        this.#bus = bus;
        this.#geoclue = geoclue;
        this.#desktopId = desktopId;
        this.#timeoutSec = Number.isFinite(timeoutSec) && timeoutSec >= 0
            ? timeoutSec : GEOCLUE_TIMEOUT_SEC;

        if (this.#bus?.on) {
            this.#offConfig = this.#bus.on('config-changed', key => {
                if (key !== 'autoLocation') return;
                if (this.#isEnabled()) {
                    void this.start().catch(err => logw(`location start failed (${err?.message ?? 'error'})`));
                } else {
                    this.#stopInternal({ clearCache: true });
                }
            });
        }
    }

    #isEnabled() {
        return Boolean(this.#bus?.config?.autoLocation);
    }

    #monoSec() {
        return clock.monoUs() / 1e6;
    }

    #emitChanged() {
        this.#bus?.emit?.('location-changed', this.state);
    }

    #clearTimersAndAbort() {
        const abort = this.#abortProbe;
        this.#abortProbe = null;
        if (abort) {
            try { abort(); } catch {}
        }
        for (const id of [...this.#activeTimers]) {
            clock.clearTimeout(id);
            this.#activeTimers.delete(id);
        }
    }

    #stopInternal({ clearCache = false } = {}) {
        const wasActive = this.#started
            || this.#state.status !== 'off'
            || this.#state.fix !== null
            || this.#state.error !== null;

        this.#generation++;
        this.#started = false;
        this.#inflight = null;
        this.#clearTimersAndAbort();

        if (clearCache) {
            this.#cachedFix = null;
            this.#cachedAtSec = -Infinity;
            this.#geoFailures = 0;
            this.#geoRetryAtSec = 0;
            this.#bus?.cache?.setMyLocation?.(null);
            this.#bus?.cache?.remove?.(MY_LOCATION_ID);
            this.#bus?.cache?.setNwsPoint?.(MY_LOCATION_ID, null);
        }

        this.#state = { status: 'off', fix: null, error: null };
        if (wasActive || clearCache)
            this.#emitChanged();
    }

    /** Synchronously load a cached fix into state before UI construction without
     *  emitting events or starting GeoClue/IP probes (design-doc.md §§2.3, 4.8).
     *  Returns true iff a cached fix is loaded and available via city(). */
    hydrateFromCache() {
        if (!this.#isEnabled())
            return false;
        if (this.#state.status === 'ready' && this.#state.fix)
            return true;
        const cached = sanitizeCachedFix(this.#bus?.cache?.getMyLocation?.());
        if (!cached)
            return false;
        this.#state = { status: 'ready', fix: cached, error: null };
        return true;
    }

    start() {
        if (!this.#isEnabled())
            return Promise.resolve(this.state);
        if (this.#started)
            return this.#inflight ?? Promise.resolve(this.state);

        this.#started = true;

        // Warm start: publish cached fix immediately as 'ready', then refresh.
        // If hydrateFromCache() already loaded the cached fix before UI boot,
        // skip the redundant emit while still refreshing in the background.
        if (this.#state.status !== 'ready' || !this.#state.fix) {
            const cached = sanitizeCachedFix(this.#bus?.cache?.getMyLocation?.());
            if (cached) {
                this.#state = { status: 'ready', fix: cached, error: null };
                this.#emitChanged();
            }
        }

        return this.refresh({ force: false });
    }

    stop() {
        this.#stopInternal({ clearCache: false });
    }

    destroy() {
        this.stop();
        if (this.#offConfig) {
            this.#offConfig();
            this.#offConfig = null;
        }
    }

    get state() {
        return {
            status: this.#state.status,
            fix: this.#state.fix ? { ...this.#state.fix } : null,
            error: this.#state.error,
        };
    }

    city() {
        const fix = this.#state.fix;
        if (!fix || this.#state.status === 'off')
            return null;
        const out = {
            id: MY_LOCATION_ID,
            pinned: true,
            name: fix.name || '',
            countryCode: fix.countryCode || '',
            latitude: fix.latitude,
            longitude: fix.longitude,
            timezone: fix.timezone || '',
        };
        if (fix.timezone && fix.source === 'ip')
            out.timezoneSource = 'ip';
        return out;
    }

    async refresh({ force = false } = {}) {
        if (!this.#isEnabled())
            return this.state;

        if (!force && this.#inflight)
            return this.#inflight;

        const nowSec = this.#monoSec();
        if (!force && this.#cachedFix
            && nowSec >= this.#cachedAtSec
            && (nowSec - this.#cachedAtSec) < DETECT_TTL_SEC) {
            if (this.#state.status !== 'ready' || !this.#state.fix) {
                this.#state = { status: 'ready', fix: { ...this.#cachedFix }, error: null };
                this.#emitChanged();
            }
            return this.state;
        }

        if (force && this.#inflight) {
            this.#generation++;
            this.#clearTimersAndAbort();
        }

        const gen = ++this.#generation;
        if (!this.#state.fix) {
            this.#state = { status: 'locating', fix: null, error: null };
            this.#emitChanged();
        }

        const promise = this.#detect(gen);
        this.#inflight = promise;
        try {
            return await promise;
        } finally {
            if (this.#inflight === promise)
                this.#inflight = null;
        }
    }

    #probeGeoClue(gen) {
        if (!this.#geoclue || typeof this.#geoclue.locate !== 'function')
            return Promise.reject(new Error('GeoClue unavailable'));

        const timeoutMs = Math.max(0, Math.round(this.#timeoutSec * 1000));
        const cancellable = new Gio.Cancellable();
        return new Promise((resolve, reject) => {
            let settled = false;
            let timerId = 0;

            const cleanup = () => {
                if (timerId) {
                    clock.clearTimeout(timerId);
                    this.#activeTimers.delete(timerId);
                    timerId = 0;
                }
                if (this.#abortProbe === abortFn)
                    this.#abortProbe = null;
            };

            const finish = (ok, val) => {
                if (settled) return;
                settled = true;
                cleanup();
                if (!ok && !cancellable.is_cancelled())
                    cancellable.cancel();
                if (ok) resolve(val);
                else reject(val);
            };

            const abortFn = () => finish(false, new Error('location probe cancelled'));
            this.#abortProbe = abortFn;

            timerId = clock.setTimeout(timeoutMs, () => {
                this.#activeTimers.delete(timerId);
                timerId = 0;
                finish(false, new Error(`no fix within ${this.#timeoutSec}s`));
            });
            this.#activeTimers.add(timerId);

            let locatePromise;
            try {
                locatePromise = Promise.resolve(this.#geoclue.locate({
                    desktopId: this.#desktopId,
                    timeoutMs,
                    cancellable,
                }));
            } catch (err) {
                finish(false, err instanceof Error ? err : new Error(String(err)));
                return;
            }

            locatePromise.then(loc => {
                if (gen !== this.#generation) {
                    finish(false, new Error('location probe superseded'));
                    return;
                }
                const lat = parseCoord(loc?.latitude);
                const lon = parseCoord(loc?.longitude);
                if (!loc || !isValidLatLon(lat, lon)) {
                    finish(false, new Error('invalid GeoClue coordinates'));
                    return;
                }
                finish(true, { latitude: lat, longitude: lon });
            }, err => {
                finish(false, err instanceof Error ? err : new Error(String(err)));
            });
        });
    }

    async #reverseGeocode(fix) {
        if (fix.name)
            return fix;
        try {
            const url = `${REVERSE_GEOCODE_API}?latitude=${encodeURIComponent(fix.latitude.toFixed(4))}`
                + `&longitude=${encodeURIComponent(fix.longitude.toFixed(4))}&localityLanguage=en`;
            const raw = await httpGetJson(url);
            return {
                ...fix,
                name: cityFromReverseGeocode(raw),
                countryCode: cleanStr(raw?.countryCode) || fix.countryCode || '',
            };
        } catch (err) {
            logw(`reverse geocode unavailable (${err?.message ?? 'error'}); leaving label empty`);
            return fix;
        }
    }

    async #detect(gen) {
        let fix = null;
        const startSec = this.#monoSec();

        if (startSec >= this.#geoRetryAtSec) {
            try {
                const coords = await this.#probeGeoClue(gen);
                if (gen !== this.#generation)
                    return this.state;
                this.#geoFailures = 0;
                this.#geoRetryAtSec = 0;
                fix = {
                    latitude: coords.latitude,
                    longitude: coords.longitude,
                    name: '',
                    countryCode: '',
                    timezone: '',
                    source: 'geoclue',
                };
            } catch (err) {
                if (gen !== this.#generation)
                    return this.state;
                const failSec = this.#monoSec();
                this.#geoRetryAtSec = failSec + geoRetryDelaySec(this.#geoFailures);
                this.#geoFailures++;
                logw(`GeoClue unusable (${err?.message ?? 'failed'}); using IP lookup`);
            }
        }

        if (!fix) {
            try {
                const ipRaw = await httpGetJson(IPINFO_API);
                if (gen !== this.#generation)
                    return this.state;
                fix = { ...fixFromIp(ipRaw), source: 'ip' };
            } catch {
                if (gen !== this.#generation)
                    return this.state;
                try {
                    const fallbackRaw = await httpGetJson(IPAPI_API);
                    if (gen !== this.#generation)
                        return this.state;
                    fix = { ...fixFromIp(fallbackRaw), source: 'ip' };
                } catch (err) {
                    if (gen !== this.#generation)
                        return this.state;
                    logw(`IP geolocation failed (${err?.message ?? 'unavailable'})`);
                    const msg = _('Could not determine your current location');
                    const locErr = new Error(msg);
                    locErr.userMessage = msg;
                    this.#state = {
                        status: 'unavailable',
                        fix: this.#state.fix,
                        error: locErr,
                    };
                    this.#emitChanged();
                    return this.state;
                }
            }
        }

        fix = await this.#reverseGeocode(fix);
        if (gen !== this.#generation)
            return this.state;

        const storedFix = {
            latitude: fix.latitude,
            longitude: fix.longitude,
            name: fix.name || '',
            countryCode: fix.countryCode || '',
            timezone: fix.timezone || '',
            source: fix.source,
        };

        // Invalidate the @me forecast cache entry if the fix moved > 0.05° in either axis.
        const prevFix = this.#state.fix ?? sanitizeCachedFix(this.#bus?.cache?.getMyLocation?.());
        const cachedEntryCoords = coordsFromCacheEntry(this.#bus?.cache?.get?.(MY_LOCATION_ID));
        if (fixMoved(prevFix, storedFix) || fixMoved(cachedEntryCoords, storedFix)) {
            this.#bus?.cache?.remove?.(MY_LOCATION_ID);
            this.#bus?.cache?.setNwsPoint?.(MY_LOCATION_ID, null);
        }

        this.#bus?.cache?.setMyLocation?.(storedFix);
        this.#cachedFix = storedFix;
        this.#cachedAtSec = this.#monoSec();
        this.#state = { status: 'ready', fix: storedFix, error: null };
        this.#emitChanged();
        return this.state;
    }
}
