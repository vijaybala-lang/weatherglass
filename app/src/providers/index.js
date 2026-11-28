// providers/index.js — Provider orchestration entry point.
// Foundation implements Open-Meteo best_match + strict NWS classifier contract;
// the providers workstream adds all 8 Open-Meteo models, MET Norway, and NOAA NWS.

import { HttpError, TransportError, hostOf, problemType } from '../http.js';
import { clock } from '../clock.js';
import { isValidZone, cityNowIso, isoInstantToCityNaive } from '../timezone.js';
import { fetchAlerts } from '../alerts.js';
import { ProviderError } from './contract.js';
import { openMeteoAdapter, FORECAST_DAYS } from './open-meteo.js';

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

/** Fetch and normalize a city forecast into CanonicalForecast schema 2.
 *  Returns `{ data, nwsPoint, timezone }`; throws ProviderError on failure. */
export async function fetchCityForecast(city, {
    provider = 'open-meteo',
    omModel = 'best_match',
    nwsPoint = null,
    days = FORECAST_DAYS,
} = {}) {
    const nowMs = clock.now();
    const cityTz = city?.timezone && isValidZone(city.timezone)
        ? { iana: city.timezone, source: 'config' }
        : null;

    let raw;
    try {
        raw = await openMeteoAdapter.request({
            latitude: city.latitude,
            longitude: city.longitude,
            tz: cityTz,
            days,
        });
    } catch (err) {
        throw wrapProviderError(err, provider);
    }

    let data;
    try {
        data = openMeteoAdapter.parse(raw, {
            latitude: city.latitude,
            longitude: city.longitude,
            tz: cityTz,
            nowMs,
            days,
            requestedProvider: provider,
            requestedOmModel: provider === 'open-meteo' ? (omModel || 'best_match') : null,
            servedOmModel: 'best_match',
            providerFallback: false,
            modelFallback: false,
            nwsOutOfCoverage: false,
            attributionId: 'open-meteo',
        });
    } catch (err) {
        throw wrapProviderError(err, provider);
    }

    // Advisories ride alongside the forecast and never fail it.
    const alertData = await fetchAlerts(
        city.latitude,
        city.longitude,
        data.tz.utcOffsetSec * 1000,
        {
            countryCode: city.countryCode ?? '',
            placeNames: [city.name, city.admin1].filter(Boolean),
            nowIso: cityNowIso(data.tz, nowMs),
            utcToLocal: iso => isoInstantToCityNaive(iso, data.tz.iana),
        });

    return {
        data: { ...data, ...alertData },
        nwsPoint: nwsPoint ?? null,
        timezone: data.tz.iana,
    };
}
