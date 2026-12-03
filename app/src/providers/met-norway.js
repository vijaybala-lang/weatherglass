// providers/met-norway.js — MET Norway Locationforecast 2.0 (complete) adapter
// emitting CanonicalForecast schema 2 (design-doc.md §4.2–4.5).
// Uses 4-decimal coordinates, converts every UTC stamp via isoInstantToCityNaive
// preserving minutes (+05:30 / +05:45), buckets daily rows by city-local date,
// and computes sunrise/sunset/polar states from almanac.sunTimes.
// Port source pin: extension/weather.js at commit f7f1e2febacae9beeafc6a9014e8666c93f2aca0
// (blob 1ecc5b529a657e76db7be5fc72e586a5d88e526e).

import { httpGetJson } from '../http.js';
import { clock } from '../clock.js';
import { isValidZone, zoneOffsetSec, isoInstantToCityNaive } from '../timezone.js';
import { sunTimes, isDayAt } from '../almanac.js';
import {
    FORECAST_SCHEMA, ProviderError, apparentTemp, precipProbFrom, agnosToWmo,
} from './contract.js';

export const MET_NORWAY_API = 'https://api.met.no/weatherapi/locationforecast/2.0/complete';
const DEFAULT_DAYS = 8;

export function metNorwayUrl(latitude, longitude) {
    return `${MET_NORWAY_API}?lat=${Number(latitude).toFixed(4)}`
        + `&lon=${Number(longitude).toFixed(4)}`;
}

function fin(v) {
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function isDayForEntry(symbol, latitude, longitude, utcMs) {
    if (typeof symbol === 'string') {
        if (/_day$/i.test(symbol)) return true;
        if (/_night$/i.test(symbol)) return false;
    }
    return isDayAt(latitude, longitude, utcMs);
}

export const metNorwayAdapter = {
    id: 'met-norway',

    async request({ latitude, longitude }) {
        return httpGetJson(metNorwayUrl(latitude, longitude));
    },

    parse(raw, ctx = {}) {
        const nowMs = ctx.nowMs ?? clock.now();
        const daysLimit = ctx.days ?? DEFAULT_DAYS;
        const timeseries = raw?.properties?.timeseries;
        if (!Array.isArray(timeseries) || timeseries.length === 0) {
            throw new ProviderError('malformed', {
                provider: 'met-norway',
                host: 'api.met.no',
            });
        }

        const zone = typeof ctx.tz?.iana === 'string' ? ctx.tz.iana.trim() : '';
        if (!isValidZone(zone)) {
            throw new ProviderError('timezone', {
                provider: 'met-norway',
                host: 'api.met.no',
            });
        }

        const tz = {
            iana: zone,
            utcOffsetSec: zoneOffsetSec(zone, nowMs),
            source: ctx.tz?.source ?? 'config',
        };

        const coords = Array.isArray(raw?.geometry?.coordinates) ? raw.geometry.coordinates : [];
        const latitude = fin(ctx.latitude) ?? fin(coords[1]) ?? 0;
        const longitude = fin(ctx.longitude) ?? fin(coords[0]) ?? 0;

        const derived = new Set([
            'current.code', 'current.isDay',
            'daily.date', 'daily.code', 'daily.tmax', 'daily.tmin',
            'daily.feelsMax', 'daily.feelsMin', 'daily.precipProb', 'daily.precipSum',
            'daily.sunrise', 'daily.sunset', 'daily.daylightSec',
            'daily.windMax', 'daily.windDir',
            'hourly.time', 'hourly.code', 'hourly.isDay',
        ]);

        const hourly = {
            time: [],
            temp: [],
            precipProb: [],
            wind: [],
            windDeg: [],
            code: [],
            isDay: [],
        };
        const byDate = new Map();

        for (const entry of timeseries) {
            const next1 = entry?.data?.next_1_hours ?? null;
            const next6 = entry?.data?.next_6_hours ?? null;
            const next12 = entry?.data?.next_12_hours ?? null;
            // Skip closing horizon boundary point that carries no forward interval.
            if (!next1 && !next6 && !next12) continue;

            const iso = isoInstantToCityNaive(entry?.time, zone);
            const utcMs = Date.parse(entry?.time ?? '');
            if (!iso || !Number.isFinite(utcMs)) continue;

            const inst = entry?.data?.instant?.details ?? {};
            const sym = next1?.summary?.symbol_code
                ?? next6?.summary?.symbol_code
                ?? next12?.summary?.symbol_code ?? '';

            const temp = fin(inst.air_temperature);
            const humidity = fin(inst.relative_humidity);
            const windRaw = fin(inst.wind_speed);
            const wind = windRaw !== null ? windRaw * 3.6 : null;
            const windDeg = fin(inst.wind_from_direction);
            const gustRaw = fin(inst.wind_speed_of_gust);
            const gust = gustRaw !== null ? gustRaw * 3.6 : null;
            const cloud = fin(inst.cloud_area_fraction);
            const feelsReported = fin(inst.apparent_air_temperature);
            const feels = feelsReported ?? apparentTemp(temp, humidity, wind);
            const uv = fin(inst.ultraviolet_index_clear_sky);
            const code = agnosToWmo(sym);
            const isDay = isDayForEntry(sym, latitude, longitude, utcMs);

            const reportedProb = fin(next1?.details?.probability_of_precipitation)
                ?? (!next1
                    ? (fin(next6?.details?.probability_of_precipitation)
                        ?? fin(next12?.details?.probability_of_precipitation))
                    : null);
            let prob;
            if (reportedProb !== null) {
                prob = reportedProb;
            } else {
                const n1Amt = fin(next1?.details?.precipitation_amount);
                const n6Amt = fin(next6?.details?.precipitation_amount);
                const rateAmt = n1Amt !== null ? n1Amt : (n6Amt !== null ? n6Amt / 6 : null);
                prob = precipProbFrom(rateAmt, cloud);
                derived.add('hourly.precipProb');
            }

            hourly.time.push(iso);
            hourly.temp.push(temp);
            hourly.precipProb.push(prob);
            hourly.wind.push(wind);
            hourly.windDeg.push(windDeg);
            hourly.code.push(code);
            hourly.isDay.push(isDay);

            const date = iso.slice(0, 10);
            let bucket = byDate.get(date);
            if (!bucket) {
                bucket = {
                    date,
                    temps: [],
                    feels: [],
                    probMax: null,
                    precipSum: 0,
                    hasPrecip: false,
                    allOneHour: true,
                    oneHourCount: 0,
                    precipHourHits: 0,
                    uvMax: null,
                    windMax: null,
                    windDir: null,
                    gustMax: null,
                    syms: [],
                };
                byDate.set(date, bucket);
            }

            if (temp !== null) bucket.temps.push(temp);
            // Only fold next_6_hours extrema on coarse rows lacking next_1_hours;
            // on 1-hourly rows (especially late evening), next_6_hours spans into
            // the following calendar day and would skew today's high/low.
            if (!next1) {
                const n6Tmax = fin(next6?.details?.air_temperature_max);
                const n6Tmin = fin(next6?.details?.air_temperature_min);
                if (n6Tmax !== null) bucket.temps.push(n6Tmax);
                if (n6Tmin !== null) bucket.temps.push(n6Tmin);
            }

            if (feels !== null) bucket.feels.push(feels);
            if (prob !== null)
                bucket.probMax = bucket.probMax === null ? prob : Math.max(bucket.probMax, prob);

            if (next1) {
                bucket.oneHourCount++;
                const amt1 = fin(next1.details?.precipitation_amount);
                if (amt1 !== null) {
                    bucket.precipSum += amt1;
                    bucket.hasPrecip = true;
                    if (amt1 > 0) bucket.precipHourHits++;
                }
            } else {
                bucket.allOneHour = false;
                const amt6 = fin(next6?.details?.precipitation_amount);
                if (amt6 !== null) {
                    bucket.precipSum += amt6;
                    bucket.hasPrecip = true;
                }
            }

            if (uv !== null)
                bucket.uvMax = bucket.uvMax === null ? uv : Math.max(bucket.uvMax, uv);

            if (wind !== null && (bucket.windMax === null || wind > bucket.windMax)) {
                bucket.windMax = wind;
                bucket.windDir = windDeg;
            }
            if (gust !== null)
                bucket.gustMax = bucket.gustMax === null ? gust : Math.max(bucket.gustMax, gust);

            const hourFrac = Number(iso.slice(11, 13)) + Number(iso.slice(14, 16)) / 60;
            if (sym) bucket.syms.push({ hour: hourFrac, sym });
        }

        if (hourly.time.length === 0) {
            throw new ProviderError('malformed', {
                provider: 'met-norway',
                host: 'api.met.no',
            });
        }

        const daily = [...byDate.values()].slice(0, daysLimit).map(bucket => {
            let best = null;
            for (const s of bucket.syms) {
                const near = Math.abs(s.hour - 13);
                if (!best || near < best.near)
                    best = { near, sym: s.sym };
            }
            const sun = sunTimes(latitude, longitude, bucket.date, zone);
            // Only dates fully covered by 1-hourly data report precipHours
            // (23+ handles 23 h spring-forward DST days alongside normal 24 h days).
            const fullHourly = bucket.allOneHour && bucket.oneHourCount >= 23;
            const precipHours = fullHourly ? bucket.precipHourHits : null;
            if (precipHours !== null) derived.add('daily.precipHours');
            if (bucket.uvMax !== null) derived.add('daily.uv');

            return {
                date: bucket.date,
                code: agnosToWmo(best?.sym ?? ''),
                tmax: bucket.temps.length ? Math.max(...bucket.temps) : null,
                tmin: bucket.temps.length ? Math.min(...bucket.temps) : null,
                feelsMax: bucket.feels.length ? Math.max(...bucket.feels) : null,
                feelsMin: bucket.feels.length ? Math.min(...bucket.feels) : null,
                precipProb: bucket.probMax,
                precipSum: bucket.hasPrecip ? Math.round(bucket.precipSum * 100) / 100 : null,
                precipHours,
                sunrise: sun.sunrise,
                sunset: sun.sunset,
                sunSource: sun.sunSource,
                daylightSec: sun.daylightSec,
                uv: bucket.uvMax,
                windMax: bucket.windMax,
                gustMax: bucket.gustMax,
                windDir: bucket.windDir,
            };
        });

        const firstEntry = timeseries[0];
        const firstDetails = firstEntry?.data?.instant?.details ?? {};
        const firstNext1 = firstEntry?.data?.next_1_hours ?? null;
        const firstSym = firstNext1?.summary?.symbol_code
            ?? firstEntry?.data?.next_6_hours?.summary?.symbol_code
            ?? firstEntry?.data?.next_12_hours?.summary?.symbol_code ?? '';
        const firstUtcMs = Date.parse(firstEntry?.time ?? '');

        const cTemp = fin(firstDetails.air_temperature);
        const cHumidity = fin(firstDetails.relative_humidity);
        const cWindRaw = fin(firstDetails.wind_speed);
        const cWind = cWindRaw !== null ? cWindRaw * 3.6 : null;
        const cFeelsReported = fin(firstDetails.apparent_air_temperature);
        let cFeels = cFeelsReported;
        if (cFeels === null) {
            cFeels = apparentTemp(cTemp, cHumidity, cWind);
            if (cFeels !== null) derived.add('current.feels');
        }
        const cGustRaw = fin(firstDetails.wind_speed_of_gust);

        return {
            schema: FORECAST_SCHEMA,
            fetchedAtWallMs: nowMs,
            latitude,
            longitude,
            tz,
            meta: {
                requestedProvider: ctx.requestedProvider ?? 'met-norway',
                requestedOmModel: null,
                servedProvider: 'met-norway',
                servedOmModel: null,
                providerFallback: false,
                modelFallback: false,
                nwsOutOfCoverage: false,
                attributionId: ctx.attributionId ?? 'met-norway',
                derived: [...derived],
            },
            current: {
                temp: cTemp,
                feels: cFeels,
                code: agnosToWmo(firstSym),
                isDay: isDayForEntry(firstSym, latitude, longitude, Number.isFinite(firstUtcMs) ? firstUtcMs : nowMs),
                humidity: cHumidity,
                precip: fin(firstNext1?.details?.precipitation_amount),
                cloud: fin(firstDetails.cloud_area_fraction),
                dew: fin(firstDetails.dew_point_temperature),
                wind: cWind,
                windDeg: fin(firstDetails.wind_from_direction),
                gust: cGustRaw !== null ? cGustRaw * 3.6 : null,
                pressure: fin(firstDetails.air_pressure_at_sea_level),
                uv: fin(firstDetails.ultraviolet_index_clear_sky),
                visibility: null,
                cape: null,
                observedAtUtcMs: Number.isFinite(firstUtcMs) ? firstUtcMs : null,
            },
            daily,
            hourly,
            alerts: [],
            alertsCoverage: 'none',
        };
    },
};
