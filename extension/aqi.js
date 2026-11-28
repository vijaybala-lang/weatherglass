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
