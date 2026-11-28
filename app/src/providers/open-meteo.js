// providers/open-meteo.js — Open-Meteo adapter emitting CanonicalForecast schema 2.
// Supports all 8 selectable Open-Meteo models with a single request shape,
// horizon trimming, per-element precipitation probability derivation, polar
// day/night handling, and strict model-fallback classification helpers.
// Port source pin: extension/weather.js at commit f7f1e2febacae9beeafc6a9014e8666c93f2aca0
// (blob 1ecc5b529a657e76db7be5fc72e586a5d88e526e).

import { HttpError, httpGetJson } from '../http.js';
import { clock } from '../clock.js';
import {
    isValidZone, zoneOffsetSec, naiveMs, cityNowIso, cityNaiveToInstant,
} from '../timezone.js';
import { sunTimes } from '../almanac.js';
import { FORECAST_SCHEMA, ProviderError, precipProbFrom } from './contract.js';

export const OPEN_METEO_FORECAST_API = 'https://api.open-meteo.com/v1/forecast';
export const FORECAST_DAYS = 8;

const CURRENT_FIELDS = [
    'temperature_2m', 'relative_humidity_2m', 'apparent_temperature', 'is_day',
    'precipitation', 'weather_code', 'cloud_cover', 'pressure_msl',
    'wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m',
    'uv_index', 'visibility', 'cape',
];

const HOURLY_FIELDS = [
    'temperature_2m', 'precipitation_probability', 'precipitation', 'cloud_cover',
    'wind_speed_10m', 'wind_direction_10m', 'weather_code', 'is_day', 'dew_point_2m',
];

const DAILY_FIELDS = [
    'weather_code', 'temperature_2m_max', 'temperature_2m_min',
    'apparent_temperature_max', 'apparent_temperature_min',
    'precipitation_probability_max', 'sunrise', 'sunset', 'uv_index_max',
    'wind_speed_10m_max', 'wind_gusts_10m_max',
    'wind_direction_10m_dominant', 'precipitation_sum',
    'precipitation_hours', 'daylight_duration',
];

export function forecastUrl(lat, lon, days = FORECAST_DAYS, { timezone = 'auto', model = 'best_match' } = {}) {
    const tz = timezone && timezone !== 'auto' ? encodeURIComponent(timezone) : 'auto';
    const parts = [
        OPEN_METEO_FORECAST_API, '?latitude=', Number(lat).toString(),
        '&longitude=', Number(lon).toString(),
        '&current=', CURRENT_FIELDS.join(','),
        '&hourly=', HOURLY_FIELDS.join(','),
        '&daily=', DAILY_FIELDS.join(','),
        '&timezone=', tz,
        '&forecast_days=', String(days),
        '&temperature_unit=celsius&wind_speed_unit=kmh',
    ];
    if (model && model !== 'best_match')
        parts.push('&models=', encodeURIComponent(model));
    return parts.join('');
}

/** Minimal one-shot timezone resolver URL used only by MET Norway when a city
 *  has no saved/geocoder/IP IANA zone (design-doc.md §4.4 step 5). */
export function resolverUrl(lat, lon) {
    return `${OPEN_METEO_FORECAST_API}?latitude=${Number(lat)}`
        + `&longitude=${Number(lon)}&current=is_day&timezone=auto&forecast_days=1`;
}

/** Resolve an IANA time zone for coordinates via one minimal Open-Meteo call.
 *  Returns a valid IANA zone string, or null if unavailable. */
export async function resolveZoneViaOpenMeteo(latitude, longitude) {
    const raw = await httpGetJson(resolverUrl(latitude, longitude));
    const zone = typeof raw?.timezone === 'string' ? raw.timezone.trim() : '';
    return isValidZone(zone) ? zone : null;
}

/** True iff `err` is an Open-Meteo HTTP 400 carrying JSON `{ error: true }`,
 *  the only HTTP error eligible for model fallback to best_match (§4.3). */
export function isOmModel400(err) {
    if (!(err instanceof HttpError) || err.status !== 400 || !err.body)
        return false;
    try {
        const parsed = JSON.parse(err.body);
        return parsed?.error === true;
    } catch {
        return false;
    }
}

function arr(a, i) {
    return Array.isArray(a) ? (a[i] ?? null) : null;
}

function fin(v) {
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function intOrNull(v) {
    return typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : null;
}

function stampOrNull(v) {
    if (typeof v !== 'string' || v.length < 16) return null;
    const s = v.slice(0, 16);
    return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s) ? s : null;
}

/** True iff a 200 Open-Meteo response has null current temperature AND all-null
 *  first 24 hourly temperatures (eligible for model fallback to best_match, §4.3). */
export function isAllNullCore(raw) {
    if (!raw || typeof raw !== 'object') return false;
    if (fin(raw.current?.temperature_2m) !== null) return false;
    const temps = raw.hourly?.temperature_2m;
    if (!Array.isArray(temps) || temps.length === 0) return true;
    const limit = Math.min(24, temps.length);
    for (let i = 0; i < limit; i++) {
        if (fin(temps[i]) !== null) return false;
    }
    return true;
}

export const openMeteoAdapter = {
    id: 'open-meteo',

    async request({ latitude, longitude, tz = null, days = FORECAST_DAYS, model = 'best_match' }) {
        const tzParam = tz?.iana && isValidZone(tz.iana) ? tz.iana : 'auto';
        const url = forecastUrl(latitude, longitude, days, { timezone: tzParam, model });
        return httpGetJson(url);
    },

    parse(raw, ctx = {}) {
        const nowMs = ctx.nowMs ?? clock.now();
        const daysLimit = ctx.days ?? FORECAST_DAYS;
        if (!raw || typeof raw !== 'object' || !raw.current || !raw.hourly || !raw.daily) {
            throw new ProviderError('malformed', {
                provider: 'open-meteo',
                host: 'api.open-meteo.com',
            });
        }

        const c = raw.current;
        const h = raw.hourly;
        const d = raw.daily;
        const derived = [];

        // Resolve IANA time zone: prefer valid response timezone, then caller tz.
        const rawTz = typeof raw.timezone === 'string' ? raw.timezone.trim() : '';
        let tz = null;
        if (isValidZone(rawTz)) {
            tz = {
                iana: rawTz,
                utcOffsetSec: zoneOffsetSec(rawTz, nowMs),
                source: ctx.tz?.iana === rawTz && ctx.tz?.source ? ctx.tz.source : 'provider',
            };
        } else if (ctx.tz?.iana && isValidZone(ctx.tz.iana)) {
            tz = {
                iana: ctx.tz.iana,
                utcOffsetSec: zoneOffsetSec(ctx.tz.iana, nowMs),
                source: ctx.tz.source ?? 'config',
            };
        } else if (ctx.legacyNormalize) {
            const offSec = Number.isFinite(raw.utc_offset_seconds)
                ? Math.trunc(raw.utc_offset_seconds)
                : (Number.isFinite(naiveMs(c.time))
                    ? Math.round((naiveMs(c.time) - nowMs) / 1000)
                    : 0);
            tz = { iana: 'UTC', utcOffsetSec: offSec, source: 'provider' };
        } else {
            throw new ProviderError('timezone', {
                provider: 'open-meteo',
                host: 'api.open-meteo.com',
            });
        }

        const latitude = fin(ctx.latitude) ?? fin(raw.latitude) ?? 0;
        const longitude = fin(ctx.longitude) ?? fin(raw.longitude) ?? 0;

        // Current dew point is hourly-only in Open-Meteo: sample the hour bracketing now.
        let dew = null;
        if (Array.isArray(h.time) && Array.isArray(h.dew_point_2m)) {
            const refStamp = ctx.legacyNormalize && c.time
                ? String(c.time)
                : cityNowIso(tz, nowMs);
            const nowNaive = naiveMs(refStamp);
            for (let i = 0; i < h.time.length; i++) {
                const ht = naiveMs(h.time[i]);
                if (Number.isFinite(ht) && ht <= nowNaive) {
                    const v = fin(h.dew_point_2m[i]);
                    if (v !== null) dew = v;
                } else if (Number.isFinite(ht)) {
                    break;
                }
            }
            if (dew !== null) derived.push('current.dew');
        }

        // Hourly series: trim horizon at the first trailing null in populated core
        // series (matching extension/weather.js:440-448) before deriving precipProb
        // so tail nulls never falsely mark hourly.precipProb as derived.
        const rawTimes = Array.isArray(h.time) ? h.time.map(s => String(s).slice(0, 16)) : [];
        const rawTemp = rawTimes.map((_, i) => fin(arr(h.temperature_2m, i)));
        const rawWind = rawTimes.map((_, i) => fin(arr(h.wind_speed_10m, i)));
        const rawCode = rawTimes.map((_, i) => intOrNull(arr(h.weather_code, i)));

        let horizon = rawTimes.length;
        for (const [src, series] of [
            [h.temperature_2m, rawTemp],
            [h.wind_speed_10m, rawWind],
            [h.weather_code, rawCode],
        ]) {
            if (Array.isArray(src) && src.length > 0) {
                const firstNull = series.findIndex(v => v === null);
                if (firstNull !== -1) horizon = Math.min(horizon, firstNull);
            }
        }

        const rawProb = Array.isArray(h.precipitation_probability) ? h.precipitation_probability : [];
        const rawPrecip = Array.isArray(h.precipitation) ? h.precipitation : [];
        const rawCloud = Array.isArray(h.cloud_cover) ? h.cloud_cover : [];
        let hourlyPrecipDerived = false;

        const hourly = {
            time: rawTimes.slice(0, horizon),
            temp: rawTemp.slice(0, horizon),
            precipProb: Array.from({ length: horizon }, (_, i) => {
                const p = fin(arr(rawProb, i));
                if (p !== null) return p;
                if (Array.isArray(h.precipitation) || Array.isArray(h.cloud_cover)) {
                    hourlyPrecipDerived = true;
                    return precipProbFrom(arr(rawPrecip, i), arr(rawCloud, i));
                }
                return null;
            }),
            wind: rawWind.slice(0, horizon),
            windDeg: Array.from({ length: horizon }, (_, i) => fin(arr(h.wind_direction_10m, i))),
            code: rawCode.slice(0, horizon),
            isDay: Array.from({ length: horizon }, (_, i) => Boolean(arr(h.is_day, i))),
        };
        if (hourlyPrecipDerived) derived.push('hourly.precipProb');

        // Daily series: trim at the first row missing tmax/tmin BEFORE checking
        // daily.precipProb derivation so dropped tail days beyond a model's
        // horizon never falsely mark daily.precipProb as derived.
        const nDays = Math.min(d.time?.length ?? 0, daysLimit);
        let dailyPrecipDerived = false;
        const trimmedDaily = [];
        for (let i = 0; i < nDays; i++) {
            const tmax = fin(arr(d.temperature_2m_max, i));
            const tmin = fin(arr(d.temperature_2m_min, i));
            if (tmax === null || tmin === null) break;

            const date = String(arr(d.time, i) ?? '').slice(0, 10);
            let sunrise = stampOrNull(arr(d.sunrise, i));
            let sunset = stampOrNull(arr(d.sunset, i));
            let daylightSec = fin(arr(d.daylight_duration, i));
            let sunSource = 'provider';
            const looksPolar = (sunrise && sunset && sunrise === sunset)
                || daylightSec === 0
                || (daylightSec !== null && daylightSec >= 86400);
            if ((!sunrise || !sunset || looksPolar) && isValidZone(tz.iana) && date) {
                const st = sunTimes(latitude, longitude, date, tz.iana);
                sunrise = st.sunrise;
                sunset = st.sunset;
                sunSource = st.sunSource;
                if (st.sunSource === 'polar-day' || st.sunSource === 'polar-night')
                    daylightSec = st.daylightSec;
                else
                    daylightSec = daylightSec ?? st.daylightSec;
            }
            let precipProb = fin(arr(d.precipitation_probability_max, i));
            if (precipProb === null && hourly.time.length && date) {
                let maxP = null;
                for (let j = 0; j < hourly.time.length; j++) {
                    if (hourly.time[j].startsWith(date) && hourly.precipProb[j] !== null)
                        maxP = maxP === null ? hourly.precipProb[j] : Math.max(maxP, hourly.precipProb[j]);
                }
                if (maxP !== null) {
                    precipProb = maxP;
                    dailyPrecipDerived = true;
                }
            }
            trimmedDaily.push({
                date,
                code: intOrNull(arr(d.weather_code, i)),
                tmax,
                tmin,
                feelsMax: fin(arr(d.apparent_temperature_max, i)),
                feelsMin: fin(arr(d.apparent_temperature_min, i)),
                precipProb,
                precipSum: fin(arr(d.precipitation_sum, i)),
                precipHours: fin(arr(d.precipitation_hours, i)),
                sunrise,
                sunset,
                sunSource,
                daylightSec,
                uv: fin(arr(d.uv_index_max, i)),
                windMax: fin(arr(d.wind_speed_10m_max, i)),
                gustMax: fin(arr(d.wind_gusts_10m_max, i)),
                windDir: fin(arr(d.wind_direction_10m_dominant, i)),
            });
        }
        if (dailyPrecipDerived) derived.push('daily.precipProb');

        const observedAtUtcMs = typeof c.time === 'string' && isValidZone(tz.iana)
            ? cityNaiveToInstant(c.time, tz.iana)
            : null;

        return {
            schema: FORECAST_SCHEMA,
            fetchedAtWallMs: nowMs,
            latitude,
            longitude,
            tz,
            meta: {
                requestedProvider: ctx.requestedProvider ?? 'open-meteo',
                requestedOmModel: ctx.requestedOmModel !== undefined ? ctx.requestedOmModel : 'best_match',
                servedProvider: 'open-meteo',
                servedOmModel: ctx.servedOmModel ?? 'best_match',
                providerFallback: Boolean(ctx.providerFallback),
                modelFallback: Boolean(ctx.modelFallback),
                nwsOutOfCoverage: Boolean(ctx.nwsOutOfCoverage),
                attributionId: ctx.attributionId ?? 'open-meteo',
                derived,
            },
            current: {
                temp: fin(c.temperature_2m),
                feels: fin(c.apparent_temperature),
                code: intOrNull(c.weather_code),
                isDay: Boolean(c.is_day),
                humidity: fin(c.relative_humidity_2m),
                precip: fin(c.precipitation),
                cloud: fin(c.cloud_cover),
                dew,
                wind: fin(c.wind_speed_10m),
                windDeg: fin(c.wind_direction_10m),
                gust: fin(c.wind_gusts_10m),
                pressure: fin(c.pressure_msl),
                uv: fin(c.uv_index),
                visibility: fin(c.visibility),
                cape: fin(c.cape),
                observedAtUtcMs,
            },
            daily: trimmedDaily,
            hourly,
            alerts: [],
            alertsCoverage: 'none',
            // Deprecated compatibility snapshot for legacy callers; removed by integration.
            cityClockOffsetMs: tz.utcOffsetSec * 1000,
        };
    },
};

/** Legacy compatibility wrapper used by weather.js and smoke.js. */
export function normalize(raw, receivedWallMs = clock.now()) {
    return openMeteoAdapter.parse(raw, { nowMs: receivedWallMs, legacyNormalize: true });
}
