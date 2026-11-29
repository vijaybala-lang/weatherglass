// cache.js — Disk-backed forecast cache, NWS point coverage store, and
// My Location last-fix persistence (design-doc.md §§3.2, 4.7).
// Stored at $XDG_CACHE_HOME/weatherglass/cache.json (0700 directory) with
// atomic temp-file-then-rename writes debounced through clock.setTimeout.

import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import { clock } from './clock.js';
import { logw, logerr } from './bus.js';
import { isValidZone, zoneOffsetSec, cityToday, cityNowIso } from './timezone.js';
import { isDayAt } from './almanac.js';
import { activeAlerts } from './alerts.js';
import { FORECAST_SCHEMA } from './providers/contract.js';

const APP_DIR = 'weatherglass';
const FILE_NAME = 'cache.json';
const NWS_URL_PREFIX = 'https://api.weather.gov/';

export const CACHE_VERSION = 1;
export const MAX_AGE_MS = 48 * 3600e3;
export const WRITE_DEBOUNCE_MS = 1000;
export const NWS_POINT_IN_TTL_MS = 7 * 24 * 3600e3;
export const NWS_POINT_OUT_TTL_MS = 30 * 24 * 3600e3;
export const MY_LOCATION_MAX_DELTA_DEG = 0.05;

const textEncoder = new TextEncoder();
const textDecoderStrict = new TextDecoder('utf-8', { fatal: true });

function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isSafeNwsUrl(url) {
    return typeof url === 'string' && url.startsWith(NWS_URL_PREFIX);
}

function isStructurallyValidEntry(entry) {
    if (!isPlainObject(entry)) return false;
    if (typeof entry.requestedProvider !== 'string' || !entry.requestedProvider)
        return false;
    if (typeof entry.fetchedAtWallMs !== 'number' || !Number.isFinite(entry.fetchedAtWallMs))
        return false;
    const data = entry.data;
    if (!isPlainObject(data) || data.schema !== FORECAST_SCHEMA)
        return false;
    if (!isPlainObject(data.current) || !Array.isArray(data.daily) || !isPlainObject(data.hourly))
        return false;
    return true;
}

function isStructurallyValidNwsPoint(rec) {
    if (!isPlainObject(rec)) return false;
    if (rec.verdict !== 'in' && rec.verdict !== 'out') return false;
    if (typeof rec.checkedAtWallMs !== 'number' || !Number.isFinite(rec.checkedAtWallMs))
        return false;
    if (typeof rec.cityKey !== 'string') return false;
    if (rec.verdict === 'in') {
        if (!isSafeNwsUrl(rec.forecastUrl) || !isSafeNwsUrl(rec.forecastHourlyUrl))
            return false;
        if (rec.stationsUrl != null && rec.stationsUrl !== '' && !isSafeNwsUrl(rec.stationsUrl))
            return false;
    }
    return true;
}

function isValidMyLocation(fix) {
    if (!isPlainObject(fix)) return false;
    return typeof fix.latitude === 'number' && Number.isFinite(fix.latitude)
        && fix.latitude >= -90 && fix.latitude <= 90
        && typeof fix.longitude === 'number' && Number.isFinite(fix.longitude)
        && fix.longitude >= -180 && fix.longitude <= 180;
}

/** Pure usability check for a cached forecast entry (design-doc.md §§3.2, 4.7).
 *  Returns `{ ok, reason }`. */
export function entryIsUsable(entry, {
    nowMs = clock.now(),
    provider = 'open-meteo',
    omModel = 'best_match',
    cityKey = null,
    coords = null,
    maxDeltaDeg = null,
} = {}) {
    if (!isPlainObject(entry) || !isPlainObject(entry.data))
        return { ok: false, reason: 'missing' };
    if (entry.data.schema !== FORECAST_SCHEMA)
        return { ok: false, reason: 'schema-mismatch' };
    if (typeof entry.fetchedAtWallMs !== 'number' || !Number.isFinite(entry.fetchedAtWallMs)
        || typeof nowMs !== 'number' || !Number.isFinite(nowMs))
        return { ok: false, reason: 'clock-rewound' };

    const age = nowMs - entry.fetchedAtWallMs;
    if (age < 0)
        return { ok: false, reason: 'clock-rewound' };
    if (age > MAX_AGE_MS)
        return { ok: false, reason: 'expired' };
    if (entry.requestedProvider !== provider)
        return { ok: false, reason: 'provider-mismatch' };
    if (provider === 'open-meteo' && entry.requestedOmModel !== omModel)
        return { ok: false, reason: 'model-mismatch' };

    if (coords != null && Number.isFinite(maxDeltaDeg)) {
        const eLat = entry.data.latitude;
        const eLon = entry.data.longitude;
        if (!Number.isFinite(coords.latitude) || !Number.isFinite(coords.longitude)
            || !Number.isFinite(eLat) || !Number.isFinite(eLon))
            return { ok: false, reason: 'city-mismatch' };
        if (Math.abs(eLat - coords.latitude) > maxDeltaDeg
            || Math.abs(eLon - coords.longitude) > maxDeltaDeg)
            return { ok: false, reason: 'city-mismatch' };
    } else if (cityKey != null && entry.cityKey !== cityKey) {
        return { ok: false, reason: 'city-mismatch' };
    }

    return { ok: true, reason: 'ok' };
}

/** Pure usability check for a cached NWS /points verdict record. */
export function nwsPointIsUsable(record, {
    nowMs = clock.now(),
    cityKey = null,
} = {}) {
    if (!isStructurallyValidNwsPoint(record))
        return { ok: false, reason: 'missing' };
    if (typeof nowMs !== 'number' || !Number.isFinite(nowMs))
        return { ok: false, reason: 'clock-rewound' };

    const age = nowMs - record.checkedAtWallMs;
    if (age < 0)
        return { ok: false, reason: 'clock-rewound' };

    const ttl = record.verdict === 'out' ? NWS_POINT_OUT_TTL_MS : NWS_POINT_IN_TTL_MS;
    if (age > ttl)
        return { ok: false, reason: 'expired' };
    if (cityKey != null && record.cityKey !== cityKey)
        return { ok: false, reason: 'city-mismatch' };

    return { ok: true, reason: 'ok' };
}

/** Hydrate a cached entry for instant display at `nowMs`:
 *  - recomputes the IANA offset at `nowMs` (handles DST transitions inside the window)
 *  - drops alerts ended at or before city-now
 *  - drops daily rows dated before city-local today so index 0 is today (miss if none remain)
 *  - recomputes current.isDay from the solar almanac at UTC `nowMs`
 *  - preserves fetchedAtWallMs verbatim for an honest age stamp. */
export function hydrateEntry(entry, { nowMs = clock.now(), city = null } = {}) {
    if (!isPlainObject(entry) || !isPlainObject(entry.data)) return null;
    if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return null;
    const data = entry.data;

    const iana = data.tz?.iana && isValidZone(data.tz.iana)
        ? data.tz.iana
        : (city?.timezone && isValidZone(city.timezone) ? city.timezone : null);

    let tz;
    if (iana) {
        const utcOffsetSec = zoneOffsetSec(iana, nowMs);
        if (utcOffsetSec === null) return null;
        tz = {
            iana,
            utcOffsetSec,
            source: data.tz?.iana === iana && data.tz?.source ? data.tz.source : 'config',
        };
    } else if (Number.isFinite(data.tz?.utcOffsetSec)) {
        tz = { ...data.tz };
    } else {
        return null;
    }

    const today = cityToday(tz, nowMs);
    const nowIso = cityNowIso(tz, nowMs);
    const daily = Array.isArray(data.daily)
        ? data.daily.filter(d => typeof d?.date === 'string' && d.date >= today)
        : [];
    if (!daily.length || daily[0].date !== today) return null;

    const lat = Number.isFinite(city?.latitude) ? city.latitude : data.latitude;
    const lon = Number.isFinite(city?.longitude) ? city.longitude : data.longitude;
    const isDay = Number.isFinite(lat) && Number.isFinite(lon)
        ? isDayAt(lat, lon, nowMs)
        : Boolean(data.current?.isDay);

    const rawAlerts = Array.isArray(data.alerts) ? data.alerts.filter(Boolean) : [];
    const alerts = activeAlerts(rawAlerts, nowIso);
    const fetchedAtWallMs = Number.isFinite(data.fetchedAtWallMs)
        ? data.fetchedAtWallMs
        : entry.fetchedAtWallMs;

    return {
        ...data,
        fetchedAtWallMs,
        tz,
        current: { ...data.current, isDay },
        daily,
        alerts,
        cityClockOffsetMs: tz.utcOffsetSec * 1000,
    };
}

export class CacheStore {
    #file;
    #entries = new Map();
    #nwsPoints = new Map();
    #myLocation = null;
    #dirty = false;
    #writeTimer = 0;

    constructor({ path } = {}) {
        if (path === null) {
            // Explicit null path: in-memory only (used by hermetic T0 tests).
            this.#file = null;
        } else if (typeof path === 'string' && path.length > 0) {
            this.#file = Gio.File.new_for_path(path);
        } else {
            const cacheRoot = GLib.getenv('XDG_CACHE_HOME')
                || GLib.build_filenamev([GLib.get_home_dir(), '.cache']);
            const dirPath = GLib.build_filenamev([cacheRoot, APP_DIR]);
            this.#file = Gio.File.new_for_path(dirPath).get_child(FILE_NAME);
        }
    }

    get path() {
        return this.#file ? this.#file.get_path() : null;
    }

    /** Synchronously load cache.json. A corrupt file is renamed to cache.json.corrupt
     *  (overwriting any previous corrupt backup) and treated as empty. */
    load() {
        if (this.#writeTimer) {
            clock.clearTimeout(this.#writeTimer);
            this.#writeTimer = 0;
        }
        this.#dirty = false;
        this.#entries.clear();
        this.#nwsPoints.clear();
        this.#myLocation = null;

        if (!this.#file)
            return { entries: 0, dropped: 0 };

        const filePath = this.#file.get_path();
        if (!GLib.file_test(filePath, GLib.FileTest.EXISTS))
            return { entries: 0, dropped: 0 };

        let parsed;
        try {
            const [ok, contents] = GLib.file_get_contents(filePath);
            if (!ok) throw new Error('unable to read cache file');
            const decoded = textDecoderStrict.decode(contents);
            parsed = JSON.parse(decoded);
            if (!isPlainObject(parsed))
                throw new Error('cache root must be a JSON object');
            if (parsed.version !== CACHE_VERSION)
                throw new Error(`unsupported cache version ${parsed.version}`);
            if (parsed.entries !== undefined && !isPlainObject(parsed.entries))
                throw new Error('cache entries must be an object');
            if (parsed.nwsPoints !== undefined && !isPlainObject(parsed.nwsPoints))
                throw new Error('cache nwsPoints must be an object');
        } catch (e) {
            const corruptPath = `${filePath}.corrupt`;
            try {
                this.#file.move(Gio.File.new_for_path(corruptPath),
                    Gio.FileCopyFlags.OVERWRITE, null, null);
            } catch (moveErr) {
                logerr(moveErr, 'setting corrupt cache aside');
            }
            logw(`cache unreadable (${e.message}); set aside as ${corruptPath}`);
            return { entries: 0, dropped: 0 };
        }

        let dropped = 0;
        for (const [cityId, entry] of Object.entries(parsed.entries ?? {})) {
            if (cityId && isStructurallyValidEntry(entry))
                this.#entries.set(cityId, entry);
            else
                dropped++;
        }

        for (const [cityId, rec] of Object.entries(parsed.nwsPoints ?? {})) {
            if (cityId && isStructurallyValidNwsPoint(rec))
                this.#nwsPoints.set(cityId, rec);
            else
                dropped++;
        }

        if (parsed.myLocation !== null && parsed.myLocation !== undefined) {
            if (isValidMyLocation(parsed.myLocation))
                this.#myLocation = parsed.myLocation;
            else
                dropped++;
        }

        return { entries: this.#entries.size, dropped };
    }

    get(cityId) {
        return this.#entries.get(cityId) ?? null;
    }

    put(cityId, entry) {
        if (!cityId || !entry) return;
        this.#entries.set(cityId, entry);
        this.#markDirty();
    }

    remove(cityId) {
        if (!cityId) return false;
        const removed = this.#entries.delete(cityId);
        if (removed) this.#markDirty();
        return removed;
    }

    take(cityId) {
        if (!cityId || !this.#entries.has(cityId)) return null;
        const hit = this.#entries.get(cityId);
        this.#entries.delete(cityId);
        this.#markDirty();
        return hit;
    }

    restore(cityId, entry) {
        if (!cityId || !entry) return;
        this.#entries.set(cityId, entry);
        this.#markDirty();
    }

    getNwsPoint(cityId, { nowMs = clock.now(), cityKey = null } = {}) {
        const rec = this.#nwsPoints.get(cityId) ?? null;
        if (!rec) return null;
        return nwsPointIsUsable(rec, { nowMs, cityKey }).ok ? rec : null;
    }

    setNwsPoint(cityId, record) {
        if (!cityId) return;
        if (record == null) {
            if (this.#nwsPoints.delete(cityId))
                this.#markDirty();
            return;
        }
        const normalized = isPlainObject(record) && Number.isFinite(record.checkedAtWallMs)
            ? record
            : (isPlainObject(record) ? { ...record, checkedAtWallMs: clock.now() } : null);
        if (!isStructurallyValidNwsPoint(normalized)) {
            logw('ignoring invalid NWS point cache record');
            return;
        }
        if (this.#nwsPoints.get(cityId) === normalized) return;
        this.#nwsPoints.set(cityId, normalized);
        this.#markDirty();
    }

    getMyLocation() {
        return this.#myLocation;
    }

    setMyLocation(fix) {
        if (fix == null) {
            if (this.#myLocation !== null) {
                this.#myLocation = null;
                this.#markDirty();
            }
            return;
        }
        if (!isValidMyLocation(fix)) return;
        this.#myLocation = fix;
        this.#markDirty();
    }

    gc(validIds) {
        const keep = new Set(validIds ?? []);
        let removed = 0;
        for (const id of [...this.#entries.keys()]) {
            if (!keep.has(id)) {
                this.#entries.delete(id);
                removed++;
            }
        }
        for (const id of [...this.#nwsPoints.keys()]) {
            if (!keep.has(id)) {
                this.#nwsPoints.delete(id);
                removed++;
            }
        }
        if (removed > 0) this.#markDirty();
        return removed;
    }

    /** Empty forecast entries and NWS point records while keeping myLocation. */
    clear() {
        const hadData = this.#entries.size > 0 || this.#nwsPoints.size > 0;
        this.#entries.clear();
        this.#nwsPoints.clear();
        if (hadData) this.#markDirty();
    }

    /** Flush any pending debounced write synchronously (called on shutdown). */
    flushSync() {
        if (this.#writeTimer) {
            clock.clearTimeout(this.#writeTimer);
            this.#writeTimer = 0;
        }
        if (!this.#file || !this.#dirty) return false;
        this.#dirty = false;
        return this.#writeNow();
    }

    get pendingWrite() {
        return this.#dirty || this.#writeTimer !== 0;
    }

    #markDirty() {
        if (!this.#file) return;
        this.#dirty = true;
        if (this.#writeTimer)
            clock.clearTimeout(this.#writeTimer);
        this.#writeTimer = clock.setTimeout(WRITE_DEBOUNCE_MS, () => {
            this.#writeTimer = 0;
            if (this.#dirty) {
                this.#dirty = false;
                this.#writeNow();
            }
        });
    }

    #writeNow() {
        if (!this.#file) return false;
        try {
            const parent = this.#file.get_parent();
            const dirPath = parent.get_path();
            if (!GLib.file_test(dirPath, GLib.FileTest.IS_DIR))
                GLib.mkdir_with_parents(dirPath, 0o700);

            const payload = {
                version: CACHE_VERSION,
                entries: Object.fromEntries(this.#entries),
                nwsPoints: Object.fromEntries(this.#nwsPoints),
                myLocation: this.#myLocation,
            };
            const tmpPath = GLib.build_filenamev([dirPath, `.${this.#file.get_basename()}.tmp`]);
            const tmpFile = Gio.File.new_for_path(tmpPath);
            tmpFile.replace_contents(
                textEncoder.encode(JSON.stringify(payload) + '\n'),
                null, false, Gio.FileCreateFlags.NONE, null);
            tmpFile.move(this.#file, Gio.FileCopyFlags.OVERWRITE, null, null);
            return true;
        } catch (e) {
            logerr(e, 'saving cache');
            return false;
        }
    }
}
