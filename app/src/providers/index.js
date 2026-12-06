// providers/index.js — Provider orchestration entry point (design-doc.md §4.4, §4.6).
// Dispatches Open-Meteo (8 models + strict model fallback), MET Norway (6-step
// IANA zone chain with one-shot Open-Meteo resolver), and NOAA NWS (strict
// /points InvalidPoint classifier, cached in/out point records, single gridpoint
// 404 re-probe, and Open-Meteo best_match fallback on out-of-coverage only).
// Advisories are fetched in parallel and can never fail the forecast.
// Port source pin: extension/weather.js at commit f7f1e2febacae9beeafc6a9014e8666c93f2aca0
// (blob 1ecc5b529a657e76db7be5fc72e586a5d88e526e).

import { HttpError, TransportError, hostOf, problemType } from '../http.js';
import { clock } from '../clock.js';
import { isValidZone, cityNowIso, isoInstantToCityNaive } from '../timezone.js';
import { fetchAlerts } from '../alerts.js';
import { ProviderError } from './contract.js';
import {
    openMeteoAdapter, FORECAST_DAYS, resolveZoneViaOpenMeteo,
    isOmModel400, isAllNullCore,
} from './open-meteo.js';
import { metNorwayAdapter } from './met-norway.js';
import {
    noaaNwsAdapter, isAllowedNwsUrl, probeNwsPoints, fetchNwsGridpointAndObs,
} from './noaa-nws.js';

export const PROVIDER_IDS = Object.freeze(['open-meteo', 'met-norway', 'noaa-nws']);

export const OM_MODELS = Object.freeze([
    'best_match',
    'ecmwf_ifs',
    'ecmwf_ifs025',
    'icon_seamless',
    'gfs_seamless',
    'gem_global',
    'jma_seamless',
    'ukmo_global_deterministic_10km',
]);

const VALID_TZ_SOURCES = new Set(['config', 'provider', 'geocoder', 'ip', 'resolver']);

/** Coordinate-rounded duplicate/point key matching store.js cityKey(). */
function pointCityKey(latitude, longitude) {
    if (typeof latitude !== 'number' || !Number.isFinite(latitude)
        || typeof longitude !== 'number' || !Number.isFinite(longitude))
        return '';
    const rLat = Math.round(latitude * 1000) || 0;
    const rLon = Math.round(longitude * 1000) || 0;
    return `${rLat},${rLon}`;
}

/** Strict NWS /points failure classifier (design-doc.md §4.6).
 *  Out-of-coverage iff HttpError, status === 404, and JSON problem type ends
 *  with '/problems/InvalidPoint'. Everything else is transient. */
export function classifyNwsPointsFailure(error) {
    if (error instanceof HttpError
        && error.status === 404
        && problemType(error.body).endsWith('/problems/InvalidPoint'))
        return 'out-of-coverage';
    return 'transient';
}

function wrapProviderError(err, provider) {
    if (err instanceof ProviderError) return err;
    if (err instanceof HttpError) {
        const kind = err.status === 429 ? 'rate-limited'
            : err.status === 0 ? 'malformed' : 'transient';
        return new ProviderError(kind, {
            provider,
            host: hostOf(err.url),
            status: err.status,
            cause: err,
        });
    }
    if (err instanceof TransportError) {
        return new ProviderError('transient', {
            provider,
            host: hostOf(err.url),
            status: 0,
            cause: err,
        });
    }
    return new ProviderError('transient', {
        provider,
        host: '',
        status: 0,
        cause: err,
    });
}

function initialCityTz(city) {
    const raw = typeof city?.timezone === 'string' ? city.timezone.trim() : '';
    if (!isValidZone(raw)) return null;
    const src = VALID_TZ_SOURCES.has(city?.timezoneSource) ? city.timezoneSource : 'config';
    return { iana: raw, source: src };
}

async function safeFetchAlerts(city, zone, nowMs) {
    try {
        return await fetchAlerts(city.latitude, city.longitude, zone, {
            countryCode: city.countryCode ?? '',
            placeNames: [city.name, city.admin1].filter(Boolean),
            timezone: zone,
            nowIso: cityNowIso(zone, nowMs),
            utcToLocal: iso => isoInstantToCityNaive(iso, zone),
        });
    } catch {
        return { alerts: [], alertsCoverage: 'failed' };
    }
}

async function fetchOpenMeteo(city, {
    cityTz, nowMs, days, requestedProvider, requestedOmModel,
    providerFallback = false, nwsOutOfCoverage = false, attributionOverride = null,
}) {
    const model = requestedProvider === 'open-meteo'
        ? (OM_MODELS.includes(requestedOmModel) ? requestedOmModel : 'best_match')
        : 'best_match';

    let raw;
    let modelFallback = false;
    let servedOmModel = model;

    if (model !== 'best_match') {
        try {
            raw = await openMeteoAdapter.request({
                latitude: city.latitude,
                longitude: city.longitude,
                tz: cityTz,
                days,
                model,
            });
            if (isAllNullCore(raw)) {
                raw = await openMeteoAdapter.request({
                    latitude: city.latitude,
                    longitude: city.longitude,
                    tz: cityTz,
                    days,
                    model: 'best_match',
                });
                modelFallback = true;
                servedOmModel = 'best_match';
            }
        } catch (err) {
            if (isOmModel400(err)) {
                try {
                    raw = await openMeteoAdapter.request({
                        latitude: city.latitude,
                        longitude: city.longitude,
                        tz: cityTz,
                        days,
                        model: 'best_match',
                    });
                } catch (retryErr) {
                    throw wrapProviderError(retryErr, 'open-meteo');
                }
                modelFallback = true;
                servedOmModel = 'best_match';
            } else {
                throw wrapProviderError(err, 'open-meteo');
            }
        }
    } else {
        try {
            raw = await openMeteoAdapter.request({
                latitude: city.latitude,
                longitude: city.longitude,
                tz: cityTz,
                days,
                model: 'best_match',
            });
        } catch (err) {
            throw wrapProviderError(err, 'open-meteo');
        }
    }

    const attributionId = attributionOverride
        ?? (modelFallback ? 'open-meteo-model-fallback' : 'open-meteo');

    try {
        return openMeteoAdapter.parse(raw, {
            latitude: city.latitude,
            longitude: city.longitude,
            tz: cityTz,
            nowMs,
            days,
            requestedProvider,
            requestedOmModel: requestedProvider === 'open-meteo' ? model : null,
            servedOmModel,
            providerFallback,
            modelFallback,
            nwsOutOfCoverage,
            attributionId,
        });
    } catch (err) {
        throw wrapProviderError(err, 'open-meteo');
    }
}

async function fetchMetNorway(city, { cityTz, nowMs, days }) {
    let resolvedTz = cityTz;
    if (!resolvedTz) {
        // Zone chain step 5 (§4.4): one-shot Open-Meteo resolver for MET only.
        let zone = null;
        let resolverErr = null;
        try {
            zone = await resolveZoneViaOpenMeteo(city.latitude, city.longitude);
        } catch (err) {
            resolverErr = err;
        }
        if (!zone) {
            throw new ProviderError('timezone', {
                provider: 'met-norway',
                host: 'api.open-meteo.com',
                cause: resolverErr ?? undefined,
            });
        }
        resolvedTz = { iana: zone, source: 'resolver' };
    }

    let raw;
    try {
        raw = await metNorwayAdapter.request({
            latitude: city.latitude,
            longitude: city.longitude,
        });
    } catch (err) {
        throw wrapProviderError(err, 'met-norway');
    }

    try {
        return metNorwayAdapter.parse(raw, {
            latitude: city.latitude,
            longitude: city.longitude,
            tz: resolvedTz,
            nowMs,
            days,
            requestedProvider: 'met-norway',
            attributionId: 'met-norway',
        });
    } catch (err) {
        throw wrapProviderError(err, 'met-norway');
    }
}

function usableCachedNwsPoint(nwsPoint, key) {
    if (!nwsPoint || typeof nwsPoint !== 'object') return null;
    if (nwsPoint.verdict !== 'in' && nwsPoint.verdict !== 'out') return null;
    if (nwsPoint.cityKey && key && nwsPoint.cityKey !== key) return null;
    if (nwsPoint.verdict === 'in'
        && (!isAllowedNwsUrl(nwsPoint.forecastUrl) || !isAllowedNwsUrl(nwsPoint.forecastHourlyUrl)))
        return null;
    return nwsPoint;
}

async function fetchNwsFallbackToOpenMeteo(city, { cityTz, nowMs, days, outRecord }) {
    const data = await fetchOpenMeteo(city, {
        cityTz,
        nowMs,
        days,
        requestedProvider: 'noaa-nws',
        requestedOmModel: null,
        providerFallback: true,
        nwsOutOfCoverage: true,
        attributionOverride: 'open-meteo-nws-fallback',
    });
    return { data, nwsPoint: outRecord };
}

async function fetchNoaaNws(city, { cityTz, nwsPoint, nowMs, days }) {
    const key = pointCityKey(city.latitude, city.longitude);
    const cached = usableCachedNwsPoint(nwsPoint, key);

    // Cached `out` record: zero NWS forecast requests, Open-Meteo best_match directly.
    if (cached?.verdict === 'out')
        return fetchNwsFallbackToOpenMeteo(city, { cityTz, nowMs, days, outRecord: cached });

    // Cached `in` record: skip /points; if gridpoint returns 404, drop record and re-probe once.
    let dropCachedPoint = false;
    if (cached?.verdict === 'in') {
        try {
            const raw = await fetchNwsGridpointAndObs(cached);
            const data = noaaNwsAdapter.parse(raw, {
                latitude: city.latitude,
                longitude: city.longitude,
                tz: cityTz,
                nowMs,
                days,
                requestedProvider: 'noaa-nws',
                attributionId: 'noaa-nws',
            });
            return { data, nwsPoint: raw.pointRecord };
        } catch (err) {
            if (!(err instanceof HttpError && err.status === 404))
                throw wrapProviderError(err, 'noaa-nws');
            // Gridpoint 404: mark cached record invalid and fall through to single /points re-probe.
            dropCachedPoint = true;
        }
    }

    const fail = err => {
        const wrapped = wrapProviderError(err, 'noaa-nws');
        if (dropCachedPoint)
            wrapped.invalidateNwsPoint = true;
        return wrapped;
    };

    // Fresh /points probe (or single re-probe after gridpoint 404).
    let pointRecord;
    try {
        pointRecord = await probeNwsPoints(city.latitude, city.longitude, { nowMs, cityKey: key });
    } catch (err) {
        if (classifyNwsPointsFailure(err) === 'out-of-coverage') {
            const outRecord = {
                cityKey: key,
                verdict: 'out',
                forecastUrl: null,
                forecastHourlyUrl: null,
                stationsUrl: null,
                stationId: null,
                timeZone: '',
                checkedAtWallMs: nowMs,
            };
            try {
                return await fetchNwsFallbackToOpenMeteo(city, { cityTz, nowMs, days, outRecord });
            } catch (fbErr) {
                throw fail(fbErr);
            }
        }
        throw fail(err);
    }

    let raw;
    try {
        raw = await fetchNwsGridpointAndObs(pointRecord);
    } catch (err) {
        throw fail(err);
    }

    try {
        const data = noaaNwsAdapter.parse(raw, {
            latitude: city.latitude,
            longitude: city.longitude,
            tz: cityTz,
            nowMs,
            days,
            requestedProvider: 'noaa-nws',
            attributionId: 'noaa-nws',
        });
        return { data, nwsPoint: raw.pointRecord };
    } catch (err) {
        throw fail(err);
    }
}

/** Fetch and normalize a city forecast into CanonicalForecast schema 2.
 *  Returns `{ data, nwsPoint, timezone }`; throws ProviderError on failure. */
export async function fetchCityForecast(city, {
    provider = 'open-meteo',
    omModel = 'best_match',
    nwsPoint = null,
    days = FORECAST_DAYS,
} = {}) {
    const nowMs = clock.now();
    const resolvedProvider = PROVIDER_IDS.includes(provider) ? provider : 'open-meteo';
    const cityTz = initialCityTz(city);

    // When the city's IANA zone is already known, fetch advisories in parallel
    // with the forecast; otherwise fetch advisories once the forecast resolves tz.
    let parallelAlerts = null;
    if (cityTz)
        parallelAlerts = safeFetchAlerts(city, cityTz.iana, nowMs);

    const runForecast = async () => {
        if (resolvedProvider === 'met-norway') {
            const data = await fetchMetNorway(city, { cityTz, nowMs, days });
            return { data, nwsPoint: nwsPoint ?? null };
        }
        if (resolvedProvider === 'noaa-nws')
            return fetchNoaaNws(city, { cityTz, nwsPoint, nowMs, days });
        const data = await fetchOpenMeteo(city, {
            cityTz,
            nowMs,
            days,
            requestedProvider: 'open-meteo',
            requestedOmModel: omModel || 'best_match',
        });
        return { data, nwsPoint: nwsPoint ?? null };
    };

    let result;
    try {
        result = await runForecast();
    } catch (err) {
        if (parallelAlerts) await parallelAlerts.catch(() => null);
        throw err;
    }

    const alertData = parallelAlerts
        ? await parallelAlerts
        : await safeFetchAlerts(city, result.data.tz.iana, nowMs);

    return {
        data: { ...result.data, ...alertData },
        nwsPoint: result.nwsPoint ?? null,
        timezone: result.data.tz.iana,
    };
}
