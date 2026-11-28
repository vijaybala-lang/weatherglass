// cache.js — In-memory CacheStore stub with the final public API (design-doc.md §4.7).
// Disk persistence, corruption backup, and debounced atomic writes are implemented
// by the cache_coordinator workstream.

import { clock } from './clock.js';
import { cityToday, cityNowIso } from './timezone.js';
import { isDayAt } from './almanac.js';
import { activeAlerts } from './alerts.js';

export const CACHE_VERSION = 1;
export const MAX_AGE_MS = 48 * 3600e3;
export const WRITE_DEBOUNCE_MS = 1000;

export function entryIsUsable(entry, {
    nowMs = clock.now(),
    provider = 'open-meteo',
    omModel = 'best_match',
    cityKey = null,
} = {}) {
    if (!entry || typeof entry !== 'object' || !entry.data)
        return { ok: false, reason: 'missing' };
    const age = nowMs - entry.fetchedAtWallMs;
    if (!Number.isFinite(age) || age < 0)
        return { ok: false, reason: 'clock-rewound' };
    if (age > MAX_AGE_MS)
        return { ok: false, reason: 'expired' };
    if (entry.requestedProvider !== provider)
        return { ok: false, reason: 'provider-mismatch' };
    if (provider === 'open-meteo' && entry.requestedOmModel !== omModel)
        return { ok: false, reason: 'model-mismatch' };
    if (cityKey != null && entry.cityKey !== cityKey)
        return { ok: false, reason: 'city-mismatch' };
    return { ok: true, reason: 'ok' };
}

export function hydrateEntry(entry, { nowMs = clock.now(), city = null } = {}) {
    if (!entry?.data) return null;
    const data = entry.data;
    const tz = data.tz ?? (city?.timezone ? { iana: city.timezone } : null);
    const today = cityToday(tz, nowMs);
    const nowIso = cityNowIso(tz, nowMs);
    const daily = (data.daily ?? []).filter(d => d?.date >= today);
    if (!daily.length) return null;
    const lat = city?.latitude ?? data.latitude;
    const lon = city?.longitude ?? data.longitude;
    const isDay = Number.isFinite(lat) && Number.isFinite(lon)
        ? isDayAt(lat, lon, nowMs)
        : Boolean(data.current?.isDay);
    return {
        ...data,
        current: { ...data.current, isDay },
        daily,
        alerts: activeAlerts(data.alerts, nowIso),
    };
}

export class CacheStore {
    #path;
    #entries = new Map();
    #nwsPoints = new Map();
    #myLocation = null;

    constructor({ path = null } = {}) {
        this.#path = path;
    }

    load() {
        return { entries: this.#entries.size, dropped: 0 };
    }

    get(cityId) {
        return this.#entries.get(cityId) ?? null;
    }

    put(cityId, entry) {
        if (!cityId || !entry) return;
        this.#entries.set(cityId, entry);
    }

    remove(cityId) {
        this.#entries.delete(cityId);
    }

    take(cityId) {
        const hit = this.#entries.get(cityId) ?? null;
        this.#entries.delete(cityId);
        return hit;
    }

    restore(cityId, entry) {
        if (cityId && entry) this.#entries.set(cityId, entry);
    }

    getNwsPoint(cityId) {
        return this.#nwsPoints.get(cityId) ?? null;
    }

    setNwsPoint(cityId, record) {
        if (!cityId) return;
        if (record == null) this.#nwsPoints.delete(cityId);
        else this.#nwsPoints.set(cityId, record);
    }

    getMyLocation() {
        return this.#myLocation;
    }

    setMyLocation(fix) {
        this.#myLocation = fix ?? null;
    }

    gc(validIds) {
        const keep = new Set(validIds ?? []);
        for (const id of [...this.#entries.keys()])
            if (!keep.has(id)) this.#entries.delete(id);
        for (const id of [...this.#nwsPoints.keys()])
            if (!keep.has(id)) this.#nwsPoints.delete(id);
    }

    clear() {
        this.#entries.clear();
        this.#nwsPoints.clear();
    }

    flushSync() {
        void this.#path;
    }

    get pendingWrite() {
        return false;
    }
}
