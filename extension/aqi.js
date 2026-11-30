/* aqi.js -- Air quality contract, EPA AQI calculation, and provider parsers.
 * Shell-free module (no GI/Shell/GTK imports); reusable by app/ in v2.
 */

const N_ = s => s;

/** @typedef {object} NormalizedAqi
 * @property {'airnow'|'openaq'} providerId
 * @property {number}  aqi            integer >= 0; may exceed 500
 * @property {number}  categoryIndex  1..6, always aqiCategoryIndex(aqi)
 * @property {string}  categoryLabel  English msgid from AQI_CATEGORIES; the UI translates it
 * @property {string}  dominantPollutant  one of AQI_POLLUTANTS
 * @property {Array<{code:string,label:string,aqi:number,value:number|null,unit:string|null}>} pollutants
 *           sorted by aqi descending, ties broken by AQI_POLLUTANTS order; pollutants[0].code === dominantPollutant
 * @property {string}  stationName
 * @property {number|null} distanceKm  null for AirNow
 * @property {string}  observedAtIso   'YYYY-MM-DDTHH:mm', the station's local wall clock (same convention as current.timeIso)
 * @property {number}  observedEpochMs UTC epoch; a reading without a parseable time is discarded
 * @property {boolean} isStale         age >= 3 h at delivery time
 * @property {boolean} isEstimated     true for OpenAQ
 * @property {boolean} isPreliminary   true for AirNow
 * @property {'AirNow'|'OpenAQ'} sourceName
 * @property {string|null} upstreamProvider  OpenAQ provider.name, shown as received
 * @property {string|null} licenseName       OpenAQ licenses[0].name
 * @property {string}  sourceUrl  'https://www.airnow.gov/' or 'https://explore.openaq.org/locations/{id}'
 */

export const AQI_PROVIDER_IDS = ['none', 'airnow', 'openaq'];

export const AQI_PROVIDERS = {
    airnow: {
        id: 'airnow',
        name: 'AirNow',
        host: 'www.airnowapi.org',
        keyUrl: 'https://docs.airnowapi.org/account/request/',
        linkLabel: 'AirNow.gov',
    },
    openaq: {
        id: 'openaq',
        name: 'OpenAQ',
        host: 'api.openaq.org',
        keyUrl: 'https://explore.openaq.org/register',
        linkLabel: 'OpenAQ',
    },
};

export const AQI_POLLUTANTS = ['PM2.5', 'PM10', 'O3', 'NO2', 'SO2', 'CO'];

export const AQI_CATEGORIES = [
    // TRANSLATORS: Official US EPA Air Quality Index category (0-50). Use the established translation in your language if one exists.
    N_('Good'),
    // TRANSLATORS: Official US EPA Air Quality Index category (51-100). Use the established translation in your language if one exists.
    N_('Moderate'),
    // TRANSLATORS: Official US EPA Air Quality Index category (101-150). Use the established translation in your language if one exists.
    N_('Unhealthy for Sensitive Groups'),
    // TRANSLATORS: Official US EPA Air Quality Index category (151-200). Use the established translation in your language if one exists.
    N_('Unhealthy'),
    // TRANSLATORS: Official US EPA Air Quality Index category (201-300). Use the established translation in your language if one exists.
    N_('Very Unhealthy'),
    // TRANSLATORS: Official US EPA Air Quality Index category (301 and above). Use the established translation in your language if one exists.
    N_('Hazardous'),
];

export const AQI_STALE_MS = 3 * 3600 * 1000;
export const AQI_MAX_AGE_MS = 24 * 3600 * 1000;
// Clock-skew allowance; a reading dated further ahead would never turn stale.
export const AQI_FUTURE_SKEW_MS = 3600 * 1000;
// Real readings top out near 1000 (wildfire smoke); above this is a broken feed.
export const AQI_MAX_VALUE = 2000;
const TEXT_MAX_CHARS = 80;

// C0/C1 controls become spaces; bidi embeddings, overrides, isolates and marks go.
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;
const BIDI_CHARS_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/* Third-party station, provider and license names: one line, at most
 * maxChars code points (an ellipsis marks a cut), '' for non-strings. */
export function cleanText(raw, maxChars = TEXT_MAX_CHARS) {
    if (typeof raw !== 'string')
        return '';
    const flat = raw.replace(BIDI_CHARS_RE, '')
        .replace(CONTROL_CHARS_RE, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const limit = Math.max(1, maxChars);
    const chars = Array.from(flat);
    if (chars.length <= limit)
        return flat;
    if (limit === 1)
        return '\u2026';
    return `${chars.slice(0, limit - 1).join('').trimEnd()}\u2026`;
}

function observedInWindow(observedMs, nowMs) {
    if (!Number.isFinite(nowMs))
        return true;
    const ageMs = nowMs - observedMs;
    return ageMs < AQI_MAX_AGE_MS && ageMs >= -AQI_FUTURE_SKEW_MS;
}

export function aqiCoordBucket(latitude, longitude) {
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude))
        return null;
    return `${latitude.toFixed(3)},${longitude.toFixed(3)}`;
}

export function aqiCategoryIndex(aqi) {
    if (aqi <= 50)
        return 1;
    if (aqi <= 100)
        return 2;
    if (aqi <= 150)
        return 3;
    if (aqi <= 200)
        return 4;
    if (aqi <= 300)
        return 5;
    return 6;
}

export class AqiError extends Error {
    constructor(kind, {status = null, retryAfterSec = null} = {}) {
        super(`air quality: ${kind}`);
        this.name = 'AqiError';
        this.kind = kind;
        this.status = status;
        this.retryAfterSec = retryAfterSec;
    }
}

export function redactSecrets(text, secrets = []) {
    let out = String(text).replace(/(\bAPI_KEY=)[^&\s"']*/gi, '$1REDACTED');
    if (Array.isArray(secrets)) {
        const literals = secrets.filter(Boolean).map(String)
            .sort((a, b) => b.length - a.length);
        for (const literal of literals) {
            out = out.split(literal).join('REDACTED');
            const encoded = encodeURIComponent(literal);
            if (encoded !== literal)
                out = out.split(encoded).join('REDACTED');
        }
    }
    return out;
}

/* -- EPA AQI calculation (40 CFR Part 58 Appendix G / EPA-454/B-24-002) - */

const EPA_TABLES = {
    'PM2.5': {
        perUnit: 10,
        rows: [
            [0, 90, 0, 50],
            [91, 354, 51, 100],
            [355, 554, 101, 150],
            [555, 1254, 151, 200],
            [1255, 2254, 201, 300],
            [2255, 3254, 301, 500],
        ],
    },
    'PM10': {
        perUnit: 1,
        rows: [
            [0, 54, 0, 50],
            [55, 154, 51, 100],
            [155, 254, 101, 150],
            [255, 354, 151, 200],
            [355, 424, 201, 300],
            [425, 604, 301, 500],
        ],
    },
    'CO': {
        perUnit: 10,
        rows: [
            [0, 44, 0, 50],
            [45, 94, 51, 100],
            [95, 124, 101, 150],
            [125, 154, 151, 200],
            [155, 304, 201, 300],
            [305, 504, 301, 500],
        ],
    },
    'NO2': {
        perUnit: 1,
        rows: [
            [0, 53, 0, 50],
            [54, 100, 51, 100],
            [101, 360, 101, 150],
            [361, 649, 151, 200],
            [650, 1249, 201, 300],
            [1250, 2049, 301, 500],
        ],
    },
};

const O3_8H_ROWS = [
    [0, 54, 0, 50],
    [55, 70, 51, 100],
    [71, 85, 101, 150],
    [86, 105, 151, 200],
    [106, 200, 201, 300],
];

const O3_1H_ROWS = [
    [405, 604, 301, 500],
];

const SO2_1H_ROWS = [
    [0, 35, 0, 50],
    [36, 75, 51, 100],
    [76, 185, 101, 150],
    [186, 304, 151, 200],
];

const SO2_24H_ROWS = [
    [305, 604, 201, 300],
    [605, 1004, 301, 500],
];

const MOLAR_VOLUME_L = 24.45;
const GAS_SPEC = {
    O3: {molarMass: 48.00, tableUnit: 'ppm', displayUnit: 'ppb'},
    NO2: {molarMass: 46.01, tableUnit: 'ppb', displayUnit: 'ppb'},
    SO2: {molarMass: 64.06, tableUnit: 'ppb', displayUnit: 'ppb'},
    CO: {molarMass: 28.01, tableUnit: 'ppm', displayUnit: 'ppm'},
};

const UG_M3_DISPLAY = '\u00b5g/m\u00b3';

// Truncate to the integer quantum, guarding IEEE-754 drift (35.5 * 10 must be 355).
function quanta(value, perUnit) {
    return Math.floor(Number((value * perUnit).toPrecision(12)));
}

// EPA Equation 1, rounded half up, in integers.
function eq1([lo, hi, ilo, ihi], q) {
    const num = (ihi - ilo) * (q - lo);
    const den = hi - lo;
    return ilo + Math.floor((2 * num + den) / (2 * den));
}

function lookupRows(rows, q) {
    for (const row of rows) {
        if (q >= row[0] && q <= row[1])
            return eq1(row, q);
    }
    const last = rows[rows.length - 1];
    if (q > last[1])
        return eq1(last, q);
    return null;
}

export function aqiSubIndex(code, concentration, {averaging = 'snapshot'} = {}) {
    if (!Number.isFinite(concentration) || concentration < 0)
        return null;

    if (code === 'O3') {
        const q = quanta(concentration, 1000);
        if (!Number.isFinite(q) || q < 0)
            return null;
        if (q <= 200)
            return lookupRows(O3_8H_ROWS, q);
        if (q <= 404)
            return 300;
        return lookupRows(O3_1H_ROWS, q);
    }

    if (code === 'SO2') {
        const q = quanta(concentration, 1);
        if (!Number.isFinite(q) || q < 0)
            return null;
        if (averaging === '24h')
            return lookupRows(SO2_24H_ROWS, q);
        if (q >= 305)
            return 200;
        return lookupRows(SO2_1H_ROWS, q);
    }

    if (!Object.hasOwn(EPA_TABLES, code))
        return null;
    const table = EPA_TABLES[code];
    const q = quanta(concentration, table.perUnit);
    if (!Number.isFinite(q) || q < 0)
        return null;
    return lookupRows(table.rows, q);
}

export function normalizeConcentration(code, value, unit) {
    if (!Number.isFinite(value) || value < 0 || typeof unit !== 'string')
        return null;
    const canonical = unit.toLowerCase()
        .replace(/[\u00b5\u03bc]/g, 'u')
        .replace(/\u00b3/g, '3')
        .replace(/\s+/g, '');

    if (code === 'PM2.5' || code === 'PM10') {
        if (canonical !== 'ug/m3')
            return null;
        return {value, display: {value, unit: UG_M3_DISPLAY}};
    }

    if (!Object.hasOwn(GAS_SPEC, code))
        return null;
    const spec = GAS_SPEC[code];

    let ppb;
    let ppm;
    if (canonical === 'ppm') {
        ppm = value;
        ppb = value * 1000;
    } else if (canonical === 'ppb') {
        ppb = value;
        ppm = value / 1000;
    } else if (canonical === 'ug/m3') {
        ppb = value * MOLAR_VOLUME_L / spec.molarMass;
        ppm = ppb / 1000;
    } else if (canonical === 'mg/m3') {
        ppb = value * 1000 * MOLAR_VOLUME_L / spec.molarMass;
        ppm = ppb / 1000;
    } else {
        return null;
    }

    if (!Number.isFinite(ppm) || !Number.isFinite(ppb))
        return null;

    const tableValue = spec.tableUnit === 'ppm' ? ppm : ppb;
    const displayValue = spec.displayUnit === 'ppm' ? ppm : ppb;
    return {value: tableValue, display: {value: displayValue, unit: spec.displayUnit}};
}

/* -- Shared parser helpers --------------------------------------------- */

function comparePollutants(a, b) {
    if (b.aqi !== a.aqi)
        return b.aqi - a.aqi;
    return AQI_POLLUTANTS.indexOf(a.code) - AQI_POLLUTANTS.indexOf(b.code);
}

function haversineMeters(lat1, lon1, lat2, lon2) {
    const toRad = Math.PI / 180;
    const dLat = (lat2 - lat1) * toRad;
    const dLon = (lon2 - lon1) * toRad;
    const a = Math.sin(dLat / 2) ** 2 +
        Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
    return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(a)));
}

/* -- AirNow parsing and body classification ---------------------------- */

const AIRNOW_PARAM_MAP = {
    'PM2.5': 'PM2.5',
    'PM10': 'PM10',
    'O3': 'O3',
    'OZONE': 'O3',
    'NO2': 'NO2',
    'SO2': 'SO2',
    'CO': 'CO',
};

const AIRNOW_TZ_OFFSETS = {
    EST: -5, EDT: -4,
    CST: -6, CDT: -5,
    MST: -7, MDT: -6,
    PST: -8, PDT: -7,
    AKST: -9, AKDT: -8,
    HST: -10,
    AST: -4, ADT: -3,
    UTC: 0, GMT: 0,
};

const AIRNOW_AUTH_RE = new RegExp(
    '\\b(?:' +
    'invalid\\s+api[\\s_-]*key|' +
    'api[\\s_-]*key\\s+(?:is\\s+)?(?:invalid|missing|required|inactive|unactivated|expired|revoked|not\\s+(?:valid|active|found))|' +
    'unactivated\\s+(?:api[\\s_-]*)?key|' +
    'unauthorized|not\\s+authorized|forbidden|access\\s+denied' +
    ')\\b',
    'i',
);

const AIRNOW_RATE_RE = new RegExp(
    '\\b(?:' +
    'rate[\\s-]*limit|too\\s+many\\s+requests|quota(?:\\s+exceeded)?|' +
    '(?:hourly|request|api)\\s+limit|limit\\s+exceeded|throttl(?:ed|ing)' +
    ')\\b',
    'i',
);

function parseAirNowTime(record, longitude) {
    const rawDate = record?.DateObserved;
    const hour = record?.HourObserved;
    if (typeof rawDate !== 'string' || !Number.isInteger(hour) || hour < 0 || hour > 23)
        return null;
    const dateStr = rawDate.trim();
    const match = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match)
        return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (probe.getUTCFullYear() !== year ||
        probe.getUTCMonth() !== month - 1 ||
        probe.getUTCDate() !== day)
        return null;

    const rawTz = record?.LocalTimeZone;
    const tzKey = typeof rawTz === 'string' ? rawTz.trim().toUpperCase() : '';
    let offsetHours = null;
    if (tzKey && Object.hasOwn(AIRNOW_TZ_OFFSETS, tzKey))
        offsetHours = AIRNOW_TZ_OFFSETS[tzKey];
    else if (Number.isFinite(longitude))
        offsetHours = Math.round(longitude / 15);
    else if (Number.isFinite(record?.Longitude))
        offsetHours = Math.round(record.Longitude / 15);
    else
        return null;

    const observedEpochMs = Date.UTC(year, month - 1, day, hour) - offsetHours * 3600 * 1000;
    const observedAtIso = `${dateStr}T${String(hour).padStart(2, '0')}:00`;
    return {observedAtIso, observedEpochMs};
}

export function classifyAirNowBody(text) {
    if (typeof text !== 'string' || text.trim() === '')
        return null;
    if (AIRNOW_RATE_RE.test(text))
        return 'rate-limit';
    if (AIRNOW_AUTH_RE.test(text))
        return 'auth';
    return null;
}

export function parseAirNow(raw, {nowMs, longitude} = {}) {
    if (!Array.isArray(raw))
        return null;

    const byCode = new Map();
    for (const record of raw) {
        const rawAqi = record?.AQI;
        if (!Number.isFinite(rawAqi) || rawAqi < 0 || rawAqi > AQI_MAX_VALUE)
            continue;
        const rawParam = record?.ParameterName;
        if (typeof rawParam !== 'string')
            continue;
        const paramKey = rawParam.trim().toUpperCase();
        if (!Object.hasOwn(AIRNOW_PARAM_MAP, paramKey))
            continue;
        const code = AIRNOW_PARAM_MAP[paramKey];

        const time = parseAirNowTime(record, longitude);
        if (!time || !observedInWindow(time.observedEpochMs, nowMs))
            continue;

        const aqi = Math.round(rawAqi);
        const stationName = cleanText(record?.ReportingArea);
        const prev = byCode.get(code);
        if (!prev || aqi > prev.aqi ||
            (aqi === prev.aqi && time.observedEpochMs > prev.observedEpochMs)) {
            byCode.set(code, {
                code,
                aqi,
                stationName,
                observedAtIso: time.observedAtIso,
                observedEpochMs: time.observedEpochMs,
            });
        }
    }

    if (byCode.size === 0)
        return null;

    const entries = [...byCode.values()].sort(comparePollutants);
    const winner = entries[0];
    const categoryIndex = aqiCategoryIndex(winner.aqi);
    const isStale = Number.isFinite(nowMs)
        ? nowMs - winner.observedEpochMs >= AQI_STALE_MS
        : false;

    return {
        providerId: 'airnow',
        aqi: winner.aqi,
        categoryIndex,
        categoryLabel: AQI_CATEGORIES[categoryIndex - 1],
        dominantPollutant: winner.code,
        pollutants: entries.map(e => ({
            code: e.code,
            label: e.code,
            aqi: e.aqi,
            value: null,
            unit: null,
        })),
        stationName: winner.stationName,
        distanceKm: null,
        observedAtIso: winner.observedAtIso,
        observedEpochMs: winner.observedEpochMs,
        isStale,
        isEstimated: false,
        isPreliminary: true,
        sourceName: AQI_PROVIDERS.airnow.name,
        upstreamProvider: null,
        licenseName: null,
        sourceUrl: 'https://www.airnow.gov/',
    };
}

/* -- OpenAQ v3 station ranking, sensor join and reading builder -------- */

const OPENAQ_PARAM_MAP = {
    pm25: 'PM2.5',
    pm10: 'PM10',
    o3: 'O3',
    no2: 'NO2',
    so2: 'SO2',
    co: 'CO',
};

const ISO_MINUTE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

export function rankOpenAqStations(raw, {nowMs, latitude, longitude} = {}) {
    const results = raw?.results;
    if (!Array.isArray(results))
        return [];

    const candidates = [];
    for (const loc of results) {
        const id = loc?.id;
        if (!Number.isSafeInteger(id) || id <= 0)
            continue;

        const utcStr = loc?.datetimeLast?.utc;
        if (typeof utcStr !== 'string')
            continue;
        const lastMs = Date.parse(utcStr);
        if (!Number.isFinite(lastMs))
            continue;
        if (Number.isFinite(nowMs) && nowMs - lastMs >= AQI_MAX_AGE_MS)
            continue;

        const rawSensors = loc?.sensors;
        if (!Array.isArray(rawSensors))
            continue;
        const sensors = {};
        let sensorCount = 0;
        for (const sensor of rawSensors) {
            const sid = sensor?.id;
            const pname = sensor?.parameter?.name;
            const unit = sensor?.parameter?.units;
            if (!Number.isSafeInteger(sid) || typeof pname !== 'string' || typeof unit !== 'string')
                continue;
            const key = pname.trim().toLowerCase();
            if (!Object.hasOwn(OPENAQ_PARAM_MAP, key))
                continue;
            sensors[sid] = {code: OPENAQ_PARAM_MAP[key], unit};
            sensorCount++;
        }
        if (sensorCount === 0)
            continue;

        let distanceM = null;
        const rawDist = loc?.distance;
        if (Number.isFinite(rawDist) && rawDist >= 0) {
            distanceM = rawDist;
        } else {
            const slat = loc?.coordinates?.latitude;
            const slon = loc?.coordinates?.longitude;
            if (Number.isFinite(latitude) && Number.isFinite(longitude) &&
                Number.isFinite(slat) && Number.isFinite(slon))
                distanceM = haversineMeters(latitude, longitude, slat, slon);
        }

        const upstreamProvider = cleanText(loc?.provider?.name);
        const licenseName = cleanText(Array.isArray(loc?.licenses) ? loc.licenses[0]?.name : null);

        candidates.push({
            id,
            name: cleanText(loc?.name),
            distanceM,
            isMonitor: loc?.isMonitor === true,
            isMobile: loc?.isMobile === true,
            lastMs,
            sensors,
            upstreamProvider: upstreamProvider || null,
            licenseName: licenseName || null,
        });
    }

    const stationary = candidates.filter(s => !s.isMobile);
    const pool = stationary.length > 0 ? stationary : candidates;
    const score = s => (Number.isFinite(s.distanceM) ? s.distanceM + (s.isMonitor ? 0 : 5000) : Infinity);

    pool.sort((a, b) => {
        const sa = score(a);
        const sb = score(b);
        if (sa !== sb)
            return sa - sb;
        return a.id - b.id;
    });

    return pool;
}

export function joinOpenAqLatest(raw, station, {nowMs} = {}) {
    const results = raw?.results;
    const sensors = station?.sensors;
    if (!Array.isArray(results) || !sensors)
        return [];

    const byCode = new Map();
    for (const item of results) {
        const sid = item?.sensorsId;
        if (!Number.isSafeInteger(sid) || !Object.hasOwn(sensors, sid))
            continue;
        const sensor = sensors[sid];
        if (!sensor || !AQI_POLLUTANTS.includes(sensor.code))
            continue;

        const val = item?.value;
        if (!Number.isFinite(val) || val < 0)
            continue;

        const utcStr = item?.datetime?.utc;
        if (typeof utcStr !== 'string')
            continue;
        const observedMs = Date.parse(utcStr);
        if (!Number.isFinite(observedMs) || !observedInWindow(observedMs, nowMs))
            continue;

        const localStr = item?.datetime?.local;
        const localIso = typeof localStr === 'string' && ISO_MINUTE_RE.test(localStr)
            ? localStr.slice(0, 16)
            : new Date(observedMs).toISOString().slice(0, 16);

        const prev = byCode.get(sensor.code);
        if (!prev || observedMs > prev.observedMs) {
            byCode.set(sensor.code, {
                code: sensor.code,
                value: val,
                unit: sensor.unit,
                observedMs,
                localIso,
            });
        }
    }

    return [...byCode.values()];
}

export function buildOpenAqReading(station, readings) {
    const id = station?.id;
    if (!Number.isSafeInteger(id) || id <= 0 || !Array.isArray(readings))
        return null;

    const byCode = new Map();
    for (const reading of readings) {
        const observedMs = reading?.observedMs;
        const localIso = reading?.localIso;
        if (!Number.isFinite(observedMs) || typeof localIso !== 'string' || !ISO_MINUTE_RE.test(localIso))
            continue;
        const norm = normalizeConcentration(reading?.code, reading?.value, reading?.unit);
        if (!norm)
            continue;
        const aqi = aqiSubIndex(reading.code, norm.value);
        if (aqi === null || aqi > AQI_MAX_VALUE)
            continue;

        const prev = byCode.get(reading.code);
        if (!prev || aqi > prev.aqi ||
            (aqi === prev.aqi && observedMs > prev.observedMs)) {
            byCode.set(reading.code, {
                code: reading.code,
                aqi,
                display: norm.display,
                observedMs,
                localIso: localIso.slice(0, 16),
            });
        }
    }

    if (byCode.size === 0)
        return null;

    const entries = [...byCode.values()].sort(comparePollutants);
    const winner = entries[0];
    const categoryIndex = aqiCategoryIndex(winner.aqi);
    const upstreamProvider = cleanText(station?.upstreamProvider);
    const licenseName = cleanText(station?.licenseName);
    const distanceM = station?.distanceM;

    return {
        providerId: 'openaq',
        aqi: winner.aqi,
        categoryIndex,
        categoryLabel: AQI_CATEGORIES[categoryIndex - 1],
        dominantPollutant: winner.code,
        pollutants: entries.map(e => ({
            code: e.code,
            label: e.code,
            aqi: e.aqi,
            value: e.display.value,
            unit: e.display.unit,
        })),
        stationName: cleanText(station?.name),
        distanceKm: Number.isFinite(distanceM) ? distanceM / 1000 : null,
        observedAtIso: winner.localIso,
        observedEpochMs: winner.observedMs,
        isStale: false,
        isEstimated: true,
        isPreliminary: false,
        sourceName: AQI_PROVIDERS.openaq.name,
        upstreamProvider: upstreamProvider || null,
        licenseName: licenseName || null,
        sourceUrl: `https://explore.openaq.org/locations/${id}`,
    };
}

export function withFreshness(aqi, nowMs) {
    if (!aqi || !Number.isFinite(aqi.observedEpochMs) || !Number.isFinite(nowMs))
        return null;
    if (!observedInWindow(aqi.observedEpochMs, nowMs))
        return null;
    return {...aqi, isStale: nowMs - aqi.observedEpochMs >= AQI_STALE_MS};
}
