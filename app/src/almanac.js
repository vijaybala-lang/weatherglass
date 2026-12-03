// almanac.js — solar geometry, daylight/polar times, and lunar phase.
// Contract (design-doc.md §4.5): EVERY timestamp argument (`utcMs`) is a
// UTC instant in epoch milliseconds — NEVER city wall milliseconds.

import { clock } from './clock.js';
import { _, N_ } from './i18n.js';
import { cityNaiveToInstant, instantToCityNaive, isValidZone } from './timezone.js';

export const SYNODIC_MONTH_DAYS = 29.530588853;
export const NEW_MOON_EPOCH = Date.UTC(2000, 0, 6, 18, 14);

const MOON_PHASE_NAMES = [
    N_('New moon'),
    N_('Waxing crescent'),
    N_('First quarter'),
    N_('Waxing gibbous'),
    N_('Full moon'),
    N_('Waning gibbous'),
    N_('Last quarter'),
    N_('Waning crescent'),
];

/** Low-precision NOAA solar geometry at UTC instant `utcMs`.
 *  Returns `{ altitude (deg), sunrise (UTC ms | null), sunset (UTC ms | null) }`. */
export function sunGeometry(latitude, longitude, utcMs) {
    const rad = Math.PI / 180;
    const jd = utcMs / 86400000 + 2440587.5;
    const T = (jd - 2451545.0) / 36525.0;
    const L0 = 280.46646 + T * (36000.76983 + 0.0003032 * T);
    const M = 357.52911 + T * (35999.05029 - 0.0001537 * T);
    const e = 0.016708634 - T * (0.000042037 + 0.0000001250 * T);
    const C = Math.sin(M * rad) * (1.914602 - T * (0.004817 + 0.00000014 * T))
        + Math.sin(2 * M * rad) * (0.019993 - 0.000101 * T)
        + Math.sin(3 * M * rad) * 0.000289;
    const omega = 125.04 - 1934.136 * T;
    const lambda = L0 + C - 0.00569 - 0.00478 * Math.sin(omega * rad);
    const eps = 23 + (26 + (21.448 - T * (46.815 + T * (0.00059 - T * 0.001813))) / 60) / 60
        + 0.00256 * Math.cos(omega * rad);
    const decl = Math.asin(Math.sin(eps * rad) * Math.sin(lambda * rad));
    const varY = Math.tan((eps * rad) / 2) ** 2;
    const eqTime = 4 * (180 / Math.PI) * (
        varY * Math.sin(2 * L0 * rad)
        - 2 * e * Math.sin(M * rad)
        + 4 * e * varY * Math.sin(M * rad) * Math.cos(2 * L0 * rad)
        - 0.5 * varY * varY * Math.sin(4 * L0 * rad)
        - 1.25 * e * e * Math.sin(2 * M * rad));                 // minutes
    const dayStart = Math.floor(utcMs / 86400000) * 86400000;
    const solarNoonMin = 720 - 4 * longitude - eqTime;           // UTC minutes
    const cosH = Math.cos(90.833 * rad) / Math.cos(latitude * rad)
        - Math.tan(latitude * rad) * Math.tan(decl);
    let sunrise = null;
    let sunset = null;
    if (Math.abs(cosH) <= 1) {
        const ha = Math.acos(cosH) / rad;                        // degrees
        sunrise = dayStart + (solarNoonMin - 4 * ha) * 60000;
        sunset = dayStart + (solarNoonMin + 4 * ha) * 60000;
    }
    const solarTimeMin = (utcMs - dayStart) / 60000 + eqTime + 4 * longitude;
    const hourAngle = (solarTimeMin / 4 - 180) * rad;
    const altitude = Math.asin(Math.sin(latitude * rad) * Math.sin(decl)
        + Math.cos(latitude * rad) * Math.cos(decl) * Math.cos(hourAngle)) / rad;
    return { altitude, sunrise, sunset };
}

/** Live sun shading (per-minute cached): golden-hour glow (±12° smoothstep)
 *  and 0..1 daytime solar climb. `utcMs` MUST be a UTC instant (clock.now()). */
const _shadeCache = new Map(); // key -> { minute, glow, solar }

export function sunShade(key, latitude, longitude, utcMs = clock.now()) {
    const minute = Math.floor(utcMs / 60000);
    const hit = _shadeCache.get(key);
    if (hit && hit.minute === minute)
        return { glow: hit.glow, solar: hit.solar };
    const t = minute * 60000;
    const sun = sunGeometry(latitude, longitude, t);
    let glow = 0;
    let solar = null;
    if (sun.altitude > -12 && sun.altitude < 12) {
        const near = 1 - Math.abs(sun.altitude) / 12;
        glow = near * near * (3 - 2 * near);
    }
    if (sun.sunrise !== null && sun.altitude > 0) {
        let sr = sun.sunrise;
        let ss = sun.sunset;
        // Guard dateline UTC-day wrap (e.g. UTC+13 / UTC-11)
        if (t < sr - 12 * 3600e3) { sr -= 86400000; ss -= 86400000; }
        else if (t > ss + 12 * 3600e3) { sr += 86400000; ss += 86400000; }
        const f = (t - sr) / (ss - sr);
        solar = Math.sin(Math.PI * Math.min(1, Math.max(0, f)));
    }
    _shadeCache.set(key, { minute, glow, solar });
    return { glow, solar };
}

/** Sunrise, sunset, daylightSec, and sunSource for local calendar date `dateIso`
 *  ('YYYY-MM-DD') in IANA time zone `iana`. Handles polar day and polar night. */
export function sunTimes(latitude, longitude, dateIso, iana) {
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || !dateIso || !isValidZone(iana))
        return { sunrise: null, sunset: null, daylightSec: null, sunSource: 'almanac' };

    const noonUtc = cityNaiveToInstant(`${String(dateIso).slice(0, 10)}T12:00`, iana);
    if (noonUtc === null)
        return { sunrise: null, sunset: null, daylightSec: null, sunSource: 'almanac' };

    let sun = sunGeometry(latitude, longitude, noonUtc);
    const noonAlt = sun.altitude;
    if (sun.sunrise === null || sun.sunset === null) {
        return noonAlt > 0
            ? { sunrise: null, sunset: null, daylightSec: 86400, sunSource: 'polar-day' }
            : { sunrise: null, sunset: null, daylightSec: 0, sunSource: 'polar-night' };
    }

    // Near the international date line (e.g. UTC+13 / UTC-11), local noon's UTC dayStart
    // can belong to the adjacent solar day; re-evaluate on the ±24 h UTC day so dayStart
    // is guaranteed to step across the UTC midnight boundary.
    const solarMid = (sun.sunrise + sun.sunset) / 2;
    if (solarMid < noonUtc - 12 * 3600e3)
        sun = sunGeometry(latitude, longitude, noonUtc + 24 * 3600e3);
    else if (solarMid > noonUtc + 12 * 3600e3)
        sun = sunGeometry(latitude, longitude, noonUtc - 24 * 3600e3);

    if (sun.sunrise === null || sun.sunset === null) {
        return noonAlt > 0
            ? { sunrise: null, sunset: null, daylightSec: 86400, sunSource: 'polar-day' }
            : { sunrise: null, sunset: null, daylightSec: 0, sunSource: 'polar-night' };
    }

    return {
        sunrise: instantToCityNaive(sun.sunrise, iana),
        sunset: instantToCityNaive(sun.sunset, iana),
        daylightSec: Math.round((sun.sunset - sun.sunrise) / 1000),
        sunSource: 'almanac',
    };
}

/** True iff the sun is above the standard refraction horizon (-0.833°) at `utcMs`. */
export function isDayAt(latitude, longitude, utcMs = clock.now()) {
    return sunGeometry(latitude, longitude, utcMs).altitude > -0.833;
}

/** Synodic moon phase at UTC instant `utcMs`. */
export function moonPhase(utcMs = clock.now()) {
    let f = (((utcMs - NEW_MOON_EPOCH) / 86400000) % SYNODIC_MONTH_DAYS) / SYNODIC_MONTH_DAYS;
    if (f < 0) f += 1;
    const illum = (1 - Math.cos(2 * Math.PI * f)) / 2;
    let idx;
    if (f < 0.03 || f > 0.97) idx = 0;
    else if (f < 0.22) idx = 1;
    else if (f < 0.28) idx = 2;
    else if (f < 0.47) idx = 3;
    else if (f < 0.53) idx = 4;
    else if (f < 0.72) idx = 5;
    else if (f < 0.78) idx = 6;
    else idx = 7;
    return { phase: f, illum, name: _(MOON_PHASE_NAMES[idx]) };
}
