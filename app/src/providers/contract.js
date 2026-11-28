// providers/contract.js — Canonical forecast schema 2, ProviderError,
// capability matrix (design-doc.md §4.2–4.3), attribution registry, and pure
// derivation rules.
// Port source pin: extension/weather.js at commit f7f1e2febacae9beeafc6a9014e8666c93f2aca0
// (blob 1ecc5b529a657e76db7be5fc72e586a5d88e526e).

import { _, fmt, N_ } from '../i18n.js';
import { isValidZone } from '../timezone.js';

export const FORECAST_SCHEMA = 2;

/**
 * @typedef {object} ForecastTz
 * @property {string} iana
 * @property {number} utcOffsetSec
 * @property {'config'|'provider'|'geocoder'|'ip'|'resolver'} source
 */

/**
 * @typedef {object} ForecastMeta
 * @property {string} requestedProvider
 * @property {string|null} requestedOmModel
 * @property {string} servedProvider
 * @property {string|null} servedOmModel
 * @property {boolean} providerFallback
 * @property {boolean} modelFallback
 * @property {boolean} nwsOutOfCoverage
 * @property {string} attributionId
 * @property {string[]} derived
 */

/**
 * @typedef {object} ForecastCurrent
 * @property {number|null} temp
 * @property {number|null} feels
 * @property {number|null} code
 * @property {boolean} isDay
 * @property {number|null} humidity
 * @property {number|null} precip
 * @property {number|null} cloud
 * @property {number|null} dew
 * @property {number|null} wind
 * @property {number|null} windDeg
 * @property {number|null} gust
 * @property {number|null} pressure
 * @property {number|null} uv
 * @property {number|null} visibility
 * @property {number|null} cape
 * @property {number|null} observedAtUtcMs
 */

/**
 * @typedef {object} ForecastDay
 * @property {string} date
 * @property {number|null} code
 * @property {number|null} tmax
 * @property {number|null} tmin
 * @property {number|null} feelsMax
 * @property {number|null} feelsMin
 * @property {number|null} precipProb
 * @property {number|null} precipSum
 * @property {number|null} precipHours
 * @property {string|null} sunrise
 * @property {string|null} sunset
 * @property {'provider'|'almanac'|'polar-day'|'polar-night'} sunSource
 * @property {number|null} daylightSec
 * @property {number|null} uv
 * @property {number|null} windMax
 * @property {number|null} gustMax
 * @property {number|null} windDir
 */

/**
 * @typedef {object} ForecastHourly
 * @property {string[]} time
 * @property {(number|null)[]} temp
 * @property {(number|null)[]} precipProb
 * @property {(number|null)[]} wind
 * @property {(number|null)[]} windDeg
 * @property {(number|null)[]} code
 * @property {boolean[]} isDay
 */

/**
 * @typedef {object} CanonicalForecast
 * @property {2} schema
 * @property {number} fetchedAtWallMs
 * @property {number} latitude
 * @property {number} longitude
 * @property {ForecastTz} tz
 * @property {ForecastMeta} meta
 * @property {ForecastCurrent} current
 * @property {ForecastDay[]} daily
 * @property {ForecastHourly} hourly
 * @property {object[]} alerts
 * @property {'ok'|'none'|'failed'} alertsCoverage
 * @property {number} [cityClockOffsetMs]
 */

export const ATTRIBUTION = Object.freeze({
    'open-meteo': Object.freeze({
        id: 'open-meteo',
        text: N_('Forecast by Open-Meteo.com (CC BY 4.0)'),
        url: 'https://open-meteo.com/',
    }),
    'met-norway': Object.freeze({
        id: 'met-norway',
        text: N_('Forecast by MET Norway (CC BY-SA 4.0)'),
        url: 'https://www.met.no/',
    }),
    'noaa-nws': Object.freeze({
        id: 'noaa-nws',
        text: N_('Forecast by NOAA National Weather Service'),
        url: 'https://www.weather.gov/',
    }),
    'open-meteo-nws-fallback': Object.freeze({
        id: 'open-meteo-nws-fallback',
        text: N_('Forecast by Open-Meteo.com (outside NWS coverage)'),
        url: 'https://open-meteo.com/',
    }),
    'open-meteo-model-fallback': Object.freeze({
        id: 'open-meteo-model-fallback',
        text: N_('Forecast by Open-Meteo.com (CC BY 4.0) · {model} unavailable here, using Best match'),
        url: 'https://open-meteo.com/',
    }),
});

export const ATTRIBUTION_IDS = Object.freeze(Object.keys(ATTRIBUTION));

export function formatAttribution(attributionId, vars = {}) {
    const entry = ATTRIBUTION[attributionId] ?? ATTRIBUTION['open-meteo'];
    return fmt(_(entry.text), vars);
}

const VALID_ERROR_KINDS = new Set([
    'transient', 'rate-limited', 'malformed', 'timezone', 'unsupported-point',
]);

function buildUserMessage(kind, host) {
    const safeHost = host || _('weather service');
    switch (kind) {
    case 'rate-limited':
        return fmt(_('{host} is busy — try again shortly'), { host: safeHost });
    case 'malformed':
        return fmt(_('Unexpected response from {host}'), { host: safeHost });
    case 'timezone':
        return _('Could not determine this city’s time zone');
    case 'unsupported-point':
        return fmt(_('{host} does not provide a forecast for this location'), { host: safeHost });
    default:
        return fmt(_('Could not reach {host}'), { host: safeHost });
    }
}

export class ProviderError extends Error {
    kind;
    provider;
    host;
    status;
    userMessage;

    constructor(kind, { provider = '', host = '', status = 0, userMessage = null, cause = undefined } = {}) {
        const normalizedKind = VALID_ERROR_KINDS.has(kind) ? kind : 'transient';
        const safeHost = String(host ?? '');
        const msg = userMessage ?? buildUserMessage(normalizedKind, safeHost);
        super(msg, cause !== undefined ? { cause } : undefined);
        this.name = 'ProviderError';
        this.kind = normalizedKind;
        this.provider = String(provider ?? '');
        this.host = safeHost;
        this.status = Number.isFinite(status) ? Math.trunc(status) : 0;
        this.userMessage = msg;
    }
}

/** Provider × field capability matrix (design-doc.md §4.3, the AC-4 oracle).
 *  V    = reported by provider (always present)
 *  V?   = reported when available for this place/model, else null
 *  D    = derived by stated rule and recorded in meta.derived
 *  N    = always null
 *  V|D  = reported when present, else derived
 *  V?|D = reported when present, else derived
 *  D|N  = derived when coverage allows, else null */
export const CAPABILITIES = Object.freeze({
    'open-meteo': Object.freeze({
        'current.temp': 'V',
        'current.feels': 'V',
        'current.code': 'V?',
        'current.isDay': 'V',
        'current.humidity': 'V',
        'current.precip': 'V',
        'current.cloud': 'V',
        'current.dew': 'D',
        'current.wind': 'V',
        'current.windDeg': 'V',
        'current.gust': 'V?',
        'current.pressure': 'V',
        'current.uv': 'V?',
        'current.visibility': 'V?',
        'current.cape': 'V?',
        'daily.date': 'V',
        'daily.code': 'V',
        'daily.tmax': 'V',
        'daily.tmin': 'V',
        'daily.feelsMax': 'V',
        'daily.feelsMin': 'V',
        'daily.precipProb': 'V?|D',
        'daily.precipSum': 'V',
        'daily.precipHours': 'V',
        'daily.sunrise': 'V',
        'daily.sunset': 'V',
        'daily.daylightSec': 'V',
        'daily.uv': 'V?',
        'daily.windMax': 'V',
        'daily.gustMax': 'V?',
        'daily.windDir': 'V',
        'hourly.time': 'V',
        'hourly.temp': 'V',
        'hourly.precipProb': 'V|D',
        'hourly.wind': 'V',
        'hourly.windDeg': 'V',
        'hourly.code': 'V',
        'hourly.isDay': 'V',
    }),
    'met-norway': Object.freeze({
        'current.temp': 'V',
        'current.feels': 'V?|D',
        'current.code': 'D',
        'current.isDay': 'D',
        'current.humidity': 'V',
        'current.precip': 'V',
        'current.cloud': 'V',
        'current.dew': 'V',
        'current.wind': 'V',
        'current.windDeg': 'V',
        'current.gust': 'V?',
        'current.pressure': 'V',
        'current.uv': 'V',
        'current.visibility': 'N',
        'current.cape': 'N',
        'daily.date': 'D',
        'daily.code': 'D',
        'daily.tmax': 'D',
        'daily.tmin': 'D',
        'daily.feelsMax': 'D',
        'daily.feelsMin': 'D',
        'daily.precipProb': 'D',
        'daily.precipSum': 'D',
        'daily.precipHours': 'D|N',
        'daily.sunrise': 'D',
        'daily.sunset': 'D',
        'daily.daylightSec': 'D',
        'daily.uv': 'D',
        'daily.windMax': 'D',
        'daily.gustMax': 'V?',
        'daily.windDir': 'D',
        'hourly.time': 'D',
        'hourly.temp': 'V',
        'hourly.precipProb': 'V?|D',
        'hourly.wind': 'V',
        'hourly.windDeg': 'V',
        'hourly.code': 'D',
        'hourly.isDay': 'D',
    }),
    'noaa-nws': Object.freeze({
        'current.temp': 'V?|D',
        'current.feels': 'D',
        'current.code': 'D',
        'current.isDay': 'D',
        'current.humidity': 'V?|D',
        'current.precip': 'V?',
        'current.cloud': 'N',
        'current.dew': 'V?|D',
        'current.wind': 'V?|D',
        'current.windDeg': 'V?|D',
        'current.gust': 'V?',
        'current.pressure': 'V?',
        'current.uv': 'N',
        'current.visibility': 'V?',
        'current.cape': 'N',
        'daily.date': 'D',
        'daily.code': 'D',
        'daily.tmax': 'V',
        'daily.tmin': 'V',
        'daily.feelsMax': 'N',
        'daily.feelsMin': 'N',
        'daily.precipProb': 'V',
        'daily.precipSum': 'N',
        'daily.precipHours': 'N',
        'daily.sunrise': 'D',
        'daily.sunset': 'D',
        'daily.daylightSec': 'D',
        'daily.uv': 'N',
        'daily.windMax': 'D',
        'daily.gustMax': 'N',
        'daily.windDir': 'D',
        'hourly.time': 'D',
        'hourly.temp': 'V',
        'hourly.precipProb': 'V',
        'hourly.wind': 'D',
        'hourly.windDeg': 'D',
        'hourly.code': 'D',
        'hourly.isDay': 'V',
    }),
});

/** Australian Bureau of Meteorology apparent temperature formula (design-doc.md §4.3).
 *  Returns null if any input is null or non-finite. */
export function apparentTemp(tempC, humidityPct, windKmh) {
    if (tempC == null || humidityPct == null || windKmh == null) return null;
    if (!Number.isFinite(tempC) || !Number.isFinite(humidityPct) || !Number.isFinite(windKmh))
        return null;
    const e = (humidityPct / 100) * 6.105 * Math.exp((17.27 * tempC) / (237.7 + tempC));
    const ws = windKmh / 3.6;
    return tempC + 0.33 * e - 0.70 * ws - 4.00;
}

/** Ported verbatim from extension/weather.js:500-505 (commit f7f1e2f, blob 1ecc5b529a...). */
export function precipProbFrom(amountMm, cloudPct = 0) {
    const mm = Number(amountMm) || 0;
    if (mm >= 0.05)
        return Math.min(100, Math.round(40 + 60 * (1 - Math.exp(-mm))));
    return Math.round(Math.min(40, (Number(cloudPct) || 0) * 0.4));
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const STAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const TZ_SOURCES = new Set(['config', 'provider', 'geocoder', 'ip', 'resolver']);
const SUN_SOURCES = new Set(['provider', 'almanac', 'polar-day', 'polar-night']);
const ALERT_COV = new Set(['ok', 'none', 'failed']);

function checkFiniteOrNull(val, path, errors) {
    if (val !== null && (typeof val !== 'number' || !Number.isFinite(val)))
        errors.push(`${path}: expected finite number or null, got ${typeof val} (${val})`);
}

function checkIntOrNull(val, path, errors) {
    if (val !== null && (typeof val !== 'number' || !Number.isInteger(val)))
        errors.push(`${path}: expected integer or null, got ${typeof val} (${val})`);
}

/** Validate a schema-2 CanonicalForecast. Returns an array of violations ([] = valid). */
export function validateForecast(data) {
    const errors = [];
    if (!data || typeof data !== 'object')
        return ['forecast: expected object'];

    if (data.schema !== FORECAST_SCHEMA)
        errors.push(`schema: expected ${FORECAST_SCHEMA}, got ${data.schema}`);
    if (typeof data.fetchedAtWallMs !== 'number' || !Number.isFinite(data.fetchedAtWallMs))
        errors.push('fetchedAtWallMs: expected finite number');
    if (typeof data.latitude !== 'number' || !Number.isFinite(data.latitude)
        || data.latitude < -90 || data.latitude > 90)
        errors.push('latitude: expected finite number in [-90, 90]');
    if (typeof data.longitude !== 'number' || !Number.isFinite(data.longitude)
        || data.longitude < -180 || data.longitude > 180)
        errors.push('longitude: expected finite number in [-180, 180]');

    // tz
    if (!data.tz || typeof data.tz !== 'object') {
        errors.push('tz: expected object');
    } else {
        if (typeof data.tz.iana !== 'string' || !data.tz.iana || !isValidZone(data.tz.iana))
            errors.push(`tz.iana: expected valid IANA zone, got "${data.tz.iana}"`);
        if (typeof data.tz.utcOffsetSec !== 'number' || !Number.isInteger(data.tz.utcOffsetSec))
            errors.push('tz.utcOffsetSec: expected integer');
        if (!TZ_SOURCES.has(data.tz.source))
            errors.push(`tz.source: invalid value "${data.tz.source}"`);
    }

    // meta
    if (!data.meta || typeof data.meta !== 'object') {
        errors.push('meta: expected object');
    } else {
        if (typeof data.meta.requestedProvider !== 'string' || !data.meta.requestedProvider)
            errors.push('meta.requestedProvider: expected non-empty string');
        if (typeof data.meta.servedProvider !== 'string' || !data.meta.servedProvider)
            errors.push('meta.servedProvider: expected non-empty string');
        if (!ATTRIBUTION[data.meta.attributionId])
            errors.push(`meta.attributionId: unknown id "${data.meta.attributionId}"`);
        for (const boolKey of ['providerFallback', 'modelFallback', 'nwsOutOfCoverage']) {
            if (typeof data.meta[boolKey] !== 'boolean')
                errors.push(`meta.${boolKey}: expected boolean`);
        }
        if (!Array.isArray(data.meta.derived))
            errors.push('meta.derived: expected array');
    }

    // current
    if (!data.current || typeof data.current !== 'object') {
        errors.push('current: expected object');
    } else {
        const c = data.current;
        for (const k of ['temp', 'feels', 'humidity', 'precip', 'cloud', 'dew',
            'wind', 'windDeg', 'gust', 'pressure', 'uv', 'visibility', 'cape', 'observedAtUtcMs'])
            checkFiniteOrNull(c[k], `current.${k}`, errors);
        checkIntOrNull(c.code, 'current.code', errors);
        if (typeof c.isDay !== 'boolean')
            errors.push('current.isDay: expected boolean');
    }

    // daily
    if (!Array.isArray(data.daily)) {
        errors.push('daily: expected array');
    } else {
        data.daily.forEach((d, i) => {
            if (!d || typeof d !== 'object') {
                errors.push(`daily[${i}]: expected object`);
                return;
            }
            if (typeof d.date !== 'string' || !DATE_RE.test(d.date))
                errors.push(`daily[${i}].date: invalid date "${d.date}"`);
            checkIntOrNull(d.code, `daily[${i}].code`, errors);
            for (const k of ['tmax', 'tmin', 'feelsMax', 'feelsMin', 'precipProb',
                'precipSum', 'precipHours', 'daylightSec', 'uv', 'windMax', 'gustMax', 'windDir'])
                checkFiniteOrNull(d[k], `daily[${i}].${k}`, errors);
            if (d.sunrise !== null && (typeof d.sunrise !== 'string' || !STAMP_RE.test(d.sunrise)))
                errors.push(`daily[${i}].sunrise: invalid stamp "${d.sunrise}"`);
            if (d.sunset !== null && (typeof d.sunset !== 'string' || !STAMP_RE.test(d.sunset)))
                errors.push(`daily[${i}].sunset: invalid stamp "${d.sunset}"`);
            if (!SUN_SOURCES.has(d.sunSource))
                errors.push(`daily[${i}].sunSource: invalid "${d.sunSource}"`);
            if (d.sunSource === 'polar-day' && (d.sunrise !== null || d.sunset !== null || d.daylightSec !== 86400))
                errors.push(`daily[${i}]: polar-day requires null sunrise/sunset and daylightSec 86400`);
            if (d.sunSource === 'polar-night' && (d.sunrise !== null || d.sunset !== null || d.daylightSec !== 0))
                errors.push(`daily[${i}]: polar-night requires null sunrise/sunset and daylightSec 0`);
        });
    }

    // hourly
    if (!data.hourly || typeof data.hourly !== 'object') {
        errors.push('hourly: expected object');
    } else {
        const h = data.hourly;
        const keys = ['time', 'temp', 'precipProb', 'wind', 'windDeg', 'code', 'isDay'];
        const missing = keys.filter(k => !Array.isArray(h[k]));
        if (missing.length) {
            errors.push(`hourly: missing arrays [${missing.join(', ')}]`);
        } else {
            const len = h.time.length;
            for (const k of keys) {
                if (h[k].length !== len)
                    errors.push(`hourly.${k}: ragged length ${h[k].length} !== ${len}`);
            }
            for (let i = 0; i < len; i++) {
                if (typeof h.time[i] !== 'string' || !STAMP_RE.test(h.time[i]))
                    errors.push(`hourly.time[${i}]: invalid stamp "${h.time[i]}"`);
                checkFiniteOrNull(h.temp[i], `hourly.temp[${i}]`, errors);
                checkFiniteOrNull(h.precipProb[i], `hourly.precipProb[${i}]`, errors);
                checkFiniteOrNull(h.wind[i], `hourly.wind[${i}]`, errors);
                checkFiniteOrNull(h.windDeg[i], `hourly.windDeg[${i}]`, errors);
                checkIntOrNull(h.code[i], `hourly.code[${i}]`, errors);
                if (typeof h.isDay[i] !== 'boolean')
                    errors.push(`hourly.isDay[${i}]: expected boolean`);
            }
        }
    }

    // alerts
    if (!Array.isArray(data.alerts))
        errors.push('alerts: expected array');
    if (!ALERT_COV.has(data.alertsCoverage))
        errors.push(`alertsCoverage: invalid "${data.alertsCoverage}"`);

    return errors;
}
