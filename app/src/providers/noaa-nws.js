// providers/noaa-nws.js — NOAA National Weather Service adapter emitting
// CanonicalForecast schema 2 (design-doc.md §4.2–4.6).
// Follows ONLY URLs starting with https://api.weather.gov/, ignores station
// observations older than 3 hours, converts seaLevelPressure Pa -> hPa without
// ever substituting barometricPressure (station pressure), and computes
// sunrise/sunset from almanac.sunTimes.
// Port source pin: extension/weather.js at commit f7f1e2febacae9beeafc6a9014e8666c93f2aca0
// (blob 1ecc5b529a657e76db7be5fc72e586a5d88e526e).

import { httpGetJson } from '../http.js';
import { clock } from '../clock.js';
import { isValidZone, zoneOffsetSec, isoInstantToCityNaive } from '../timezone.js';
import { sunTimes } from '../almanac.js';
import {
    FORECAST_SCHEMA, ProviderError, apparentTemp,
    nwsTextToWmo, nwsNum, nwsWindKmh, nwsCompassToDeg, nwsTempC,
} from './contract.js';

export const NOAA_NWS_API = 'https://api.weather.gov';
export const MAX_OBS_AGE_MS = 3 * 3600 * 1000;
const DEFAULT_DAYS = 8;

const STATION_ID_RE = /^[A-Za-z0-9_-]{2,20}$/;

/** Security gate (design-doc.md §6.3): only follow NWS API URLs on api.weather.gov. */
export function isAllowedNwsUrl(url) {
    return typeof url === 'string' && url.startsWith(`${NOAA_NWS_API}/`);
}

export function nwsPointsUrl(latitude, longitude) {
    return `${NOAA_NWS_API}/points/${Number(latitude).toFixed(4)},${Number(longitude).toFixed(4)}`;
}

function fin(v) {
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function unitQuantity(q) {
    if (!q || typeof q !== 'object') return { value: null, unit: '' };
    return {
        value: fin(q.value),
        unit: typeof q.unitCode === 'string' ? q.unitCode : '',
    };
}

function obsTempC(q) {
    const { value, unit } = unitQuantity(q);
    if (value === null) return null;
    if (/degF$/i.test(unit)) return ((value - 32) * 5) / 9;
    return value;
}

function obsSpeedKmh(q) {
    const { value, unit } = unitQuantity(q);
    if (value === null) return null;
    if (/m_s-1$/i.test(unit)) return value * 3.6;
    if (/kt$|knot/i.test(unit)) return value * 1.852;
    if (/mi_h-1$|mph$/i.test(unit)) return value * 1.60934;
    return value; // wmoUnit:km_h-1
}

function obsSeaLevelPressureHpa(obsProps) {
    // Contract (§4.3): seaLevelPressure Pa -> hPa; barometricPressure (station
    // pressure) is NEVER substituted.
    const { value, unit } = unitQuantity(obsProps?.seaLevelPressure);
    if (value === null) return null;
    if (/:hPa$/i.test(unit)) return value;
    return value / 100; // wmoUnit:Pa -> hPa
}

function obsVisibilityM(q) {
    const { value, unit } = unitQuantity(q);
    if (value === null) return null;
    if (/:km$/i.test(unit)) return value * 1000;
    return value; // wmoUnit:m
}

function obsPrecipMm(q) {
    const { value, unit } = unitQuantity(q);
    if (value === null) return null;
    if (/:m$/i.test(unit)) return value * 1000;
    return value; // wmoUnit:mm
}

/** Probe /points for a coordinate pair and return an `in` NWS_POINT record.
 *  Throws ProviderError('unsupported-point') when HTTP 200 omits valid
 *  api.weather.gov forecast / forecastHourly URLs. HTTP/Transport errors
 *  propagate raw so providers/index.js can run classifyNwsPointsFailure(). */
export async function probeNwsPoints(latitude, longitude, { nowMs = clock.now(), cityKey = '' } = {}) {
    const pointsData = await httpGetJson(nwsPointsUrl(latitude, longitude));
    const props = pointsData?.properties ?? {};
    if (!isAllowedNwsUrl(props.forecast) || !isAllowedNwsUrl(props.forecastHourly)) {
        throw new ProviderError('unsupported-point', {
            provider: 'noaa-nws',
            host: 'api.weather.gov',
            status: 200,
        });
    }
    return {
        cityKey,
        verdict: 'in',
        forecastUrl: props.forecast,
        forecastHourlyUrl: props.forecastHourly,
        stationsUrl: isAllowedNwsUrl(props.observationStations) ? props.observationStations : null,
        stationId: null,
        timeZone: typeof props.timeZone === 'string' ? props.timeZone.trim() : '',
        checkedAtWallMs: nowMs,
    };
}

/** Fetch hourly, daily, and nearest station observation from an `in` point record.
 *  Observation errors are non-fatal; gridpoint errors propagate to caller. */
export async function fetchNwsGridpointAndObs(pointRecord) {
    if (!isAllowedNwsUrl(pointRecord?.forecastUrl) || !isAllowedNwsUrl(pointRecord?.forecastHourlyUrl)) {
        throw new ProviderError('unsupported-point', {
            provider: 'noaa-nws',
            host: 'api.weather.gov',
        });
    }

    const [hourly, daily] = await Promise.all([
        httpGetJson(pointRecord.forecastHourlyUrl),
        httpGetJson(pointRecord.forecastUrl),
    ]);

    let obs = null;
    let stationId = typeof pointRecord.stationId === 'string' && STATION_ID_RE.test(pointRecord.stationId)
        ? pointRecord.stationId
        : null;

    try {
        if (stationId) {
            const obsUrl = `${NOAA_NWS_API}/stations/${stationId}/observations/latest`;
            if (isAllowedNwsUrl(obsUrl))
                obs = await httpGetJson(obsUrl);
        }
        if (!obs && isAllowedNwsUrl(pointRecord.stationsUrl)) {
            const stationsData = await httpGetJson(pointRecord.stationsUrl);
            const candidates = (stationsData?.features ?? [])
                .map(f => ({
                    id: f?.properties?.stationIdentifier ?? f?.properties?.stationId ?? '',
                    distance: fin(f?.properties?.distance?.value) ?? Infinity,
                }))
                .filter(s => STATION_ID_RE.test(s.id));
            if (candidates.length) {
                const nearest = candidates.reduce((best, cur) => (cur.distance < best.distance ? cur : best));
                stationId = nearest.id;
                const obsUrl = `${NOAA_NWS_API}/stations/${stationId}/observations/latest`;
                if (isAllowedNwsUrl(obsUrl))
                    obs = await httpGetJson(obsUrl);
            }
        }
    } catch {
        obs = null;
    }

    return {
        hourly,
        daily,
        obs,
        timeZone: pointRecord.timeZone ?? '',
        pointRecord: stationId !== pointRecord.stationId
            ? { ...pointRecord, stationId }
            : pointRecord,
    };
}

export const noaaNwsAdapter = {
    id: 'noaa-nws',

    async request({ latitude, longitude, nwsPoint = null, nowMs = clock.now(), cityKey = '' }) {
        const pointRecord = nwsPoint?.verdict === 'in'
            ? nwsPoint
            : await probeNwsPoints(latitude, longitude, { nowMs, cityKey });
        return fetchNwsGridpointAndObs(pointRecord);
    },

    parse(raw, ctx = {}) {
        const nowMs = ctx.nowMs ?? clock.now();
        const daysLimit = ctx.days ?? DEFAULT_DAYS;
        const hourlyPeriods = raw?.hourly?.properties?.periods;
        const dailyPeriods = raw?.daily?.properties?.periods;
        if (!Array.isArray(hourlyPeriods) || hourlyPeriods.length === 0
            || !Array.isArray(dailyPeriods) || dailyPeriods.length === 0) {
            throw new ProviderError('malformed', {
                provider: 'noaa-nws',
                host: 'api.weather.gov',
            });
        }

        // Zone chain (§4.4): valid caller zone first (config/geocoder/ip),
        // then /points timeZone ('provider'), else ProviderError('timezone').
        const rawZone = typeof raw?.timeZone === 'string' ? raw.timeZone.trim() : '';
        let tz = null;
        if (ctx.tz?.iana && isValidZone(ctx.tz.iana)) {
            tz = {
                iana: ctx.tz.iana,
                utcOffsetSec: zoneOffsetSec(ctx.tz.iana, nowMs),
                source: ctx.tz.source ?? 'config',
            };
        } else if (isValidZone(rawZone)) {
            tz = {
                iana: rawZone,
                utcOffsetSec: zoneOffsetSec(rawZone, nowMs),
                source: 'provider',
            };
        } else {
            throw new ProviderError('timezone', {
                provider: 'noaa-nws',
                host: 'api.weather.gov',
            });
        }

        const latitude = fin(ctx.latitude) ?? 0;
        const longitude = fin(ctx.longitude) ?? 0;

        const derived = new Set([
            'current.feels', 'current.code', 'current.isDay',
            'daily.date', 'daily.code', 'daily.sunrise', 'daily.sunset',
            'daily.daylightSec', 'daily.windMax', 'daily.windDir',
            'hourly.time', 'hourly.wind', 'hourly.windDeg', 'hourly.code',
        ]);

        // Hourly series
        const hourly = {
            time: [],
            temp: [],
            precipProb: [],
            wind: [],
            windDeg: [],
            code: [],
            isDay: [],
        };

        for (const period of hourlyPeriods) {
            const iso = isoInstantToCityNaive(period?.startTime ?? period?.time, tz.iana);
            if (!iso) continue;
            hourly.time.push(iso);
            hourly.temp.push(nwsTempC(nwsNum(period.temperature), period.temperatureUnit));
            hourly.precipProb.push(fin(period.probabilityOfPrecipitation?.value) ?? 0);
            hourly.wind.push(nwsWindKmh(period.windSpeed));
            hourly.windDeg.push(nwsCompassToDeg(period.windDirection));
            hourly.code.push(nwsTextToWmo(period.shortForecast));
            hourly.isDay.push(Boolean(period.isDaytime ?? period.isDayTime));
        }

        if (hourly.time.length === 0) {
            throw new ProviderError('malformed', {
                provider: 'noaa-nws',
                host: 'api.weather.gov',
            });
        }

        // Daily rows keyed by period start date in city-local zone
        const byDate = new Map();
        for (const period of dailyPeriods) {
            const iso = isoInstantToCityNaive(period?.startTime ?? period?.time, tz.iana);
            if (!iso) continue;
            const date = iso.slice(0, 10);
            let row = byDate.get(date);
            if (!row) {
                row = {
                    date,
                    hasDay: false,
                    code: null,
                    tmax: null,
                    tmin: null,
                    precipProb: 0,
                    windMax: null,
                    windDir: null,
                    _nightCode: null,
                    _nightWind: null,
                    _nightDir: null,
                };
                byDate.set(date, row);
            }
            const temp = nwsTempC(nwsNum(period.temperature), period.temperatureUnit);
            const pop = fin(period.probabilityOfPrecipitation?.value) ?? 0;
            const w = nwsWindKmh(period.windSpeed);
            const wDir = nwsCompassToDeg(period.windDirection);
            const code = nwsTextToWmo(period.shortForecast);
            row.precipProb = Math.max(row.precipProb, pop);

            if (period.isDaytime ?? period.isDayTime) {
                row.hasDay = true;
                if (temp !== null) row.tmax = temp;
                if (code !== null) row.code = code;
                if (w !== null) row.windMax = row.windMax === null ? w : Math.max(row.windMax, w);
                if (wDir !== null) row.windDir = wDir;
            } else {
                if (temp !== null) row.tmin = temp;
                if (row._nightCode === null && code !== null) row._nightCode = code;
                if (w !== null) row._nightWind = row._nightWind === null ? w : Math.max(row._nightWind, w);
                if (row._nightDir === null && wDir !== null) row._nightDir = wDir;
            }
        }

        const daily = [...byDate.values()].slice(0, daysLimit).map(row => {
            const sun = sunTimes(latitude, longitude, row.date, tz.iana);
            return {
                date: row.date,
                code: row.hasDay ? row.code : row._nightCode,
                tmax: row.tmax,
                tmin: row.tmin,
                feelsMax: null,
                feelsMin: null,
                precipProb: row.precipProb,
                precipSum: null,
                precipHours: null,
                sunrise: sun.sunrise,
                sunset: sun.sunset,
                sunSource: sun.sunSource,
                daylightSec: sun.daylightSec,
                uv: null,
                windMax: row.hasDay ? row.windMax : row._nightWind,
                gustMax: null,
                windDir: row.hasDay ? row.windDir : row._nightDir,
            };
        });

        // Current conditions: use latest station observation when <= 3 h old,
        // falling back per field to hourly period 0 per design-doc.md §4.3.
        const obsProps = raw?.obs?.properties ?? null;
        const obsTsMs = obsProps?.timestamp ? Date.parse(obsProps.timestamp) : NaN;
        const obsFresh = Boolean(obsProps)
            && Number.isFinite(obsTsMs)
            && (nowMs - obsTsMs) <= MAX_OBS_AGE_MS;

        const p0 = hourlyPeriods[0] ?? {};
        const h0Temp = hourly.temp[0] ?? null;
        const h0Humidity = fin(p0.relativeHumidity?.value);
        const h0Dew = obsTempC(p0.dewpoint);
        const h0Wind = hourly.wind[0] ?? null;
        const h0WindDeg = hourly.windDeg[0] ?? null;
        const h0Code = hourly.code[0] ?? null;
        const h0IsDay = Boolean(hourly.isDay[0]);

        let cTemp = null;
        let cHumidity = null;
        let cDew = null;
        let cWind = null;
        let cWindDeg = null;
        let cGust = null;
        let cPressure = null;
        let cVisibility = null;
        let cPrecip = null;
        let cCode = null;
        let cFeels = null;
        let observedAtUtcMs = null;

        if (obsFresh) {
            observedAtUtcMs = obsTsMs;
            const oTemp = obsTempC(obsProps.temperature);
            const oHum = fin(obsProps.relativeHumidity?.value);
            const oDew = obsTempC(obsProps.dewpoint);
            const oWind = obsSpeedKmh(obsProps.windSpeed);
            const oWindDeg = fin(obsProps.windDirection?.value);

            cTemp = oTemp !== null ? oTemp : h0Temp;
            if (oTemp === null && cTemp !== null) derived.add('current.temp');

            cHumidity = oHum !== null ? oHum : h0Humidity;
            if (oHum === null && cHumidity !== null) derived.add('current.humidity');

            cDew = oDew !== null ? oDew : h0Dew;
            if (oDew === null && cDew !== null) derived.add('current.dew');

            cWind = oWind !== null ? oWind : h0Wind;
            if (oWind === null && cWind !== null) derived.add('current.wind');

            cWindDeg = oWindDeg !== null ? oWindDeg : h0WindDeg;
            if (oWindDeg === null && cWindDeg !== null) derived.add('current.windDeg');

            cGust = obsSpeedKmh(obsProps.windGust);
            cPressure = obsSeaLevelPressureHpa(obsProps);
            cVisibility = obsVisibilityM(obsProps.visibility);
            cPrecip = obsPrecipMm(obsProps.precipitationLastHour);
            cCode = nwsTextToWmo(obsProps.textDescription) ?? h0Code;

            const oChill = obsTempC(obsProps.windChill);
            const oHeat = obsTempC(obsProps.heatIndex);
            cFeels = oChill ?? oHeat ?? apparentTemp(cTemp, cHumidity, cWind);
        } else {
            cTemp = h0Temp;
            if (cTemp !== null) derived.add('current.temp');
            cHumidity = h0Humidity;
            if (cHumidity !== null) derived.add('current.humidity');
            cDew = h0Dew;
            if (cDew !== null) derived.add('current.dew');
            cWind = h0Wind;
            if (cWind !== null) derived.add('current.wind');
            cWindDeg = h0WindDeg;
            if (cWindDeg !== null) derived.add('current.windDeg');
            cCode = h0Code;
            cFeels = apparentTemp(cTemp, cHumidity, cWind);
        }

        return {
            schema: FORECAST_SCHEMA,
            fetchedAtWallMs: nowMs,
            latitude,
            longitude,
            tz,
            meta: {
                requestedProvider: ctx.requestedProvider ?? 'noaa-nws',
                requestedOmModel: null,
                servedProvider: 'noaa-nws',
                servedOmModel: null,
                providerFallback: false,
                modelFallback: false,
                nwsOutOfCoverage: false,
                attributionId: ctx.attributionId ?? 'noaa-nws',
                derived: [...derived],
            },
            current: {
                temp: cTemp,
                feels: cFeels,
                code: cCode,
                isDay: h0IsDay,
                humidity: cHumidity,
                precip: cPrecip,
                cloud: null,
                dew: cDew,
                wind: cWind,
                windDeg: cWindDeg,
                gust: cGust,
                pressure: cPressure,
                uv: null,
                visibility: cVisibility,
                cape: null,
                observedAtUtcMs,
            },
            daily,
            hourly,
            alerts: [],
            alertsCoverage: 'none',
            // Deprecated compatibility snapshot for legacy callers; removed by integration.
            cityClockOffsetMs: tz.utcOffsetSec * 1000,
        };
    },
};
