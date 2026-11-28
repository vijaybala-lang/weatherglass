// timezone.js — authoritative IANA city-local time engine backed by
// GLib.TimeZone and system tzdata (design-doc.md §4.4).
// Rule: a city's clock is always clock.now() plus the IANA zone's offset
// at that instant — never a provider's floored current.time stamp.

import GLib from 'gi://GLib?version=2.0';
import { clock } from './clock.js';

export const NOW_BACKFILL_HOURS = 2;

const _zoneCache = new Map();

function getZone(iana) {
    if (typeof iana !== 'string') return null;
    const key = iana.trim();
    if (!key) return null;
    if (_zoneCache.has(key)) return _zoneCache.get(key);
    let tz = null;
    try {
        tz = GLib.TimeZone.new_identifier(key);
    } catch {
        tz = null;
    }
    _zoneCache.set(key, tz);
    return tz;
}

/** True iff `iana` resolves to a valid system time zone via GLib. */
export function isValidZone(iana) {
    return getZone(iana) !== null;
}

/** Offset in integer seconds east of UTC for `iana` at UTC instant `utcMs`, or null. */
export function zoneOffsetSec(iana, utcMs = clock.now()) {
    const tz = getZone(iana);
    if (!tz || !Number.isFinite(utcMs)) return null;
    const dtUtc = GLib.DateTime.new_from_unix_utc(Math.floor(utcMs / 1000));
    if (!dtUtc) return null;
    const local = dtUtc.to_timezone(tz);
    return Math.round(local.get_utc_offset() / 1e6);
}

/** Parse naive 'YYYY-MM-DD[T HH:mm]' as UTC milliseconds purely for naive arithmetic. */
export function naiveMs(stamp) {
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(stamp || '');
    if (!m) return NaN;
    return Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0));
}

/** Format city-wall milliseconds (read via UTC getters) as naive 'YYYY-MM-DDTHH:mm'. */
export function wallNaiveStamp(wallMs) {
    const d = new Date(wallMs);
    const p = n => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`
        + `T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

/** City wall milliseconds at UTC instant `utcMs` (read through UTC getters).
 *  Accepts an IANA string, a `{ iana, utcOffsetSec }` tz record, or a forecast
 *  object carrying `tz` (or legacy `cityClockOffsetMs`). */
export function cityWallMs(tzOrData, utcMs = clock.now()) {
    if (typeof tzOrData === 'string') {
        const off = zoneOffsetSec(tzOrData, utcMs);
        return off !== null ? utcMs + off * 1000 : utcMs;
    }
    const tz = tzOrData?.tz ?? tzOrData;
    if (tz?.iana && isValidZone(tz.iana)) {
        const off = zoneOffsetSec(tz.iana, utcMs);
        if (off !== null) return utcMs + off * 1000;
    }
    if (Number.isFinite(tz?.utcOffsetSec))
        return utcMs + tz.utcOffsetSec * 1000;
    if (Number.isFinite(tzOrData?.cityClockOffsetMs))
        return utcMs + tzOrData.cityClockOffsetMs;
    return utcMs;
}

/** Current naive 'YYYY-MM-DDTHH:mm' in `tz` at `utcMs`. */
export function cityNowIso(tz, utcMs = clock.now()) {
    return wallNaiveStamp(cityWallMs(tz, utcMs));
}

/** Current city-local calendar date 'YYYY-MM-DD' in `tz` at `utcMs`. */
export function cityToday(tz, utcMs = clock.now()) {
    return cityNowIso(tz, utcMs).slice(0, 10);
}

/** Convert a UTC epoch ms instant to naive 'YYYY-MM-DDTHH:mm' in `iana`, or null. */
export function instantToCityNaive(utcMs, iana) {
    const off = zoneOffsetSec(iana, utcMs);
    if (off === null || !Number.isFinite(utcMs)) return null;
    return wallNaiveStamp(utcMs + off * 1000);
}

/** Convert an ISO-8601 instant ('Z' or '±hh:mm') to naive 'YYYY-MM-DDTHH:mm' in `iana`, or null. */
export function isoInstantToCityNaive(iso, iana) {
    if (!iso || !isValidZone(iana)) return null;
    const raw = String(iso).trim();
    // Reject naive timestamps lacking an explicit UTC/offset designator so
    // Date.parse can never silently interpret them in the viewer's TZ.
    if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) return null;
    const utcMs = Date.parse(raw);
    if (!Number.isFinite(utcMs)) return null;
    return instantToCityNaive(utcMs, iana);
}

/** Convert a city-local naive stamp ('YYYY-MM-DD[THH:mm]') in `iana` to UTC epoch ms.
 *  On a DST gap or overlap, resolves using the earlier chronological offset.
 *  Returns null for invalid stamps or unresolvable zones. */
export function cityNaiveToInstant(stamp, iana) {
    if (!isValidZone(iana)) return null;
    const w = naiveMs(stamp);
    if (!Number.isFinite(w)) return null;

    // Two-step convergence puts `approx` within ±1 h of the true instant even for UTC±14.
    const off0 = zoneOffsetSec(iana, w);
    const t0 = w - off0 * 1000;
    const off1 = zoneOffsetSec(iana, t0);
    const approx = w - off1 * 1000;

    // Bracket ±3 h around `approx` to detect any nearby DST transition.
    const offEarly = zoneOffsetSec(iana, approx - 3 * 3600e3);
    const offLate = zoneOffsetSec(iana, approx + 3 * 3600e3);
    if (offEarly === offLate)
        return w - offEarly * 1000;

    const tEarly = w - offEarly * 1000;
    const tLate = w - offLate * 1000;
    const validEarly = zoneOffsetSec(iana, tEarly) === offEarly;
    const validLate = zoneOffsetSec(iana, tLate) === offLate;

    if (validEarly && !validLate) return tEarly;
    if (!validEarly && validLate) return tLate;
    // Both valid (fall-back overlap) or neither valid (spring-forward gap):
    // contract selects the earlier chronological offset.
    return tEarly;
}

function sliceFrom(hourly, idxs) {
    const pick = a => (Array.isArray(a) ? idxs.map(i => a[i] ?? null) : idxs.map(() => null));
    return {
        time: pick(hourly.time),
        temp: pick(hourly.temp),
        precipProb: pick(hourly.precipProb),
        wind: pick(hourly.wind),
        windDeg: pick(hourly.windDeg),
        code: pick(hourly.code),
        isDay: pick(hourly.isDay),
    };
}

/** Hourly windowing: dayIndex 0 = rolling 24 h from cityWall with backfill,
 *  1..n = exact calendar day slices. Comparisons use naive city stamps so the
 *  viewer's timezone never tips a boundary. */
export function daySlice(hourly, daily, dayIndex, cityWall) {
    const times = hourly?.time ?? [];
    let idxs = [];
    if (dayIndex === 0) {
        const nowNaive = naiveMs(wallNaiveStamp(cityWall));
        const back = nowNaive - NOW_BACKFILL_HOURS * 3600e3;
        const end = nowNaive + 23.5 * 3600e3;
        for (let i = 0; i < times.length; i++) {
            const t = naiveMs(times[i]);
            if (t >= back && t <= end) idxs.push(i);
        }
        if (idxs.length < 3 && times.length)
            idxs = [...Array(Math.min(times.length, 24))].map((_, i) => i);
    } else {
        const day = daily?.[Math.min(dayIndex, (daily?.length ?? 1) - 1)];
        if (day?.date) {
            for (let i = 0; i < times.length; i++)
                if (times[i].startsWith(day.date)) idxs.push(i);
        }
    }
    const slice = sliceFrom(hourly ?? {}, idxs);
    slice.dayIndex = dayIndex;
    slice.nowFrac = 0;
    if (dayIndex === 0 && idxs.length > 1) {
        const first = naiveMs(slice.time[0]);
        const last = naiveMs(slice.time[idxs.length - 1]);
        const now = naiveMs(wallNaiveStamp(cityWall));
        slice.nowFrac = last > first
            ? Math.min(1, Math.max(0, (now - first) / (last - first)))
            : 0;
    }
    return slice;
}
