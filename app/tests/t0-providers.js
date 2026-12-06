// t0-providers.js — T0 verification for all three forecast providers
// (Open-Meteo 8 models + fallback, MET Norway Nordic & global + zone resolver,
// NOAA NWS observation/fallback/staleness/security), CAPABILITIES matrix oracle,
// geocoder timezone, attribution IDs, and missing weather_code regression lock.

import GLib from 'gi://GLib?version=2.0';
import { section, check, finish } from './lib/harness.js';
import { FixtureTransport } from './lib/fixture-transport.js';
import { TestClock } from './lib/fake-clock.js';
import { setTransport, resetTransport } from '../src/http.js';
import { setClock, resetClock } from '../src/clock.js';
import { isoInstantToCityNaive } from '../src/timezone.js';
import { sceneFor } from '../src/wmo.js';
import { geocode } from '../src/geocode.js';
import {
    FORECAST_SCHEMA, ATTRIBUTION, ATTRIBUTION_IDS, formatAttribution,
    CAPABILITIES, ProviderError, validateForecast,
    apparentTemp, precipProbFrom, agnosToWmo, nwsTextToWmo, nwsNum,
    nwsWindKmh, nwsCompassToDeg, nwsTempC,
} from '../src/providers/contract.js';
import {
    PROVIDER_IDS, OM_MODELS, fetchCityForecast,
} from '../src/providers/index.js';
import { openMeteoAdapter, forecastUrl } from '../src/providers/open-meteo.js';
import { metNorwayAdapter, metNorwayUrl } from '../src/providers/met-norway.js';
import { noaaNwsAdapter, isAllowedNwsUrl } from '../src/providers/noaa-nws.js';

const HERE = GLib.filename_from_uri(import.meta.url)[0].replace(/[^/]+$/, '');
const FIX_DIR = `${HERE}fixtures/providers`;
const DEFAULT_DIR = `${HERE}fixtures/default`;

function readJson(relPath) {
    const [ok, bytes] = GLib.file_get_contents(`${FIX_DIR}/${relPath}`);
    if (!ok) throw new Error(`Unable to read fixture: ${relPath}`);
    return JSON.parse(new TextDecoder().decode(bytes));
}

const MANIFEST = readJson('MANIFEST.json');
const PINNED_MS = MANIFEST.pinnedNowMs;

const STAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function emptyAlertRoutes() {
    return [
        { match: 'api.weather.gov/alerts/active', file: `${DEFAULT_DIR}/alerts-nws-empty.json` },
        { match: 'api.met.no/weatherapi/metalerts', file: `${DEFAULT_DIR}/alerts-met-empty.json` },
        { match: 'geo.weather.gc.ca/geomet', file: `${DEFAULT_DIR}/alerts-eccc-empty.json` },
        { match: 'feeds.meteoalarm.org/feeds/meteoalarm-legacy-atom-', file: `${DEFAULT_DIR}/alerts-meteoalarm-empty.xml` },
    ];
}

function isPopulatedValue(sectionName, fieldName, val, row = null) {
    if ((sectionName === 'current' || sectionName === 'hourly') && fieldName === 'isDay')
        return typeof val === 'boolean';
    if (sectionName === 'daily' && fieldName === 'date')
        return typeof val === 'string' && DATE_RE.test(val);
    if (sectionName === 'hourly' && fieldName === 'time')
        return typeof val === 'string' && STAMP_RE.test(val);
    if (sectionName === 'daily' && (fieldName === 'sunrise' || fieldName === 'sunset')) {
        if (row?.sunSource === 'polar-day' || row?.sunSource === 'polar-night')
            return val === null;
        return typeof val === 'string' && STAMP_RE.test(val);
    }
    return typeof val === 'number' && Number.isFinite(val);
}

/** Iterate CAPABILITIES[providerId] against every field of a CanonicalForecast.
 *  truthFn(fieldPath, idx) returns:
 *    - boolean for V? and D|N cells (whether the raw fixture has data at idx)
 *    - boolean for V|D / V?|D cells (whether the raw fixture reported it at idx;
 *      false means derived). */
function verifyCapabilities(label, providerId, data, truthFn) {
    const schemaErrs = validateForecast(data);
    check(`${label}: validateForecast clean`, schemaErrs.length === 0, schemaErrs.slice(0, 4).join('; '));

    const matrix = CAPABILITIES[providerId];
    const derivedSet = new Set(data.meta?.derived ?? []);
    const failures = [];

    for (const [fieldPath, rule] of Object.entries(matrix)) {
        const [sec, key] = fieldPath.split('.');
        const samples = sec === 'current'
            ? [{ val: data.current[key], idx: 0, row: data.current }]
            : sec === 'daily'
                ? data.daily.map((row, idx) => ({ val: row[key], idx, row }))
                : data.hourly[key].map((val, idx) => ({ val, idx, row: null }));

        if (rule === 'V') {
            for (const s of samples) {
                if (!isPopulatedValue(sec, key, s.val, s.row))
                    failures.push(`${fieldPath}[${s.idx}]: expected V value, got ${JSON.stringify(s.val)}`);
            }
        } else if (rule === 'N') {
            for (const s of samples) {
                if (s.val !== null)
                    failures.push(`${fieldPath}[${s.idx}]: expected N (null), got ${JSON.stringify(s.val)}`);
            }
        } else if (rule === 'D') {
            if (!derivedSet.has(fieldPath))
                failures.push(`${fieldPath}: expected in meta.derived`);
            for (const s of samples) {
                if (!isPopulatedValue(sec, key, s.val, s.row))
                    failures.push(`${fieldPath}[${s.idx}]: expected D value, got ${JSON.stringify(s.val)}`);
            }
        } else if (rule === 'V?') {
            for (const s of samples) {
                const expectedPresent = truthFn(fieldPath, s.idx, s.row);
                if (expectedPresent && !isPopulatedValue(sec, key, s.val, s.row))
                    failures.push(`${fieldPath}[${s.idx}]: fixture has value, got ${JSON.stringify(s.val)}`);
                if (!expectedPresent && s.val !== null)
                    failures.push(`${fieldPath}[${s.idx}]: fixture lacks value, expected null, got ${JSON.stringify(s.val)}`);
            }
        } else if (rule === 'V|D' || rule === 'V?|D') {
            let anyDerived = false;
            for (const s of samples) {
                const reported = truthFn(fieldPath, s.idx, s.row);
                if (!reported) anyDerived = true;
                if (!isPopulatedValue(sec, key, s.val, s.row))
                    failures.push(`${fieldPath}[${s.idx}]: expected ${rule} value, got ${JSON.stringify(s.val)}`);
            }
            if (anyDerived && !derivedSet.has(fieldPath))
                failures.push(`${fieldPath}: derived from fixture fallback but missing from meta.derived`);
            if (!anyDerived && derivedSet.has(fieldPath))
                failures.push(`${fieldPath}: fully reported in fixture but falsely listed in meta.derived`);
        } else if (rule === 'D|N') {
            let anyDerived = false;
            for (const s of samples) {
                const covered = truthFn(fieldPath, s.idx, s.row);
                if (covered) {
                    anyDerived = true;
                    if (!isPopulatedValue(sec, key, s.val, s.row))
                        failures.push(`${fieldPath}[${s.idx}]: expected D value, got ${JSON.stringify(s.val)}`);
                } else if (s.val !== null) {
                    failures.push(`${fieldPath}[${s.idx}]: expected N (null), got ${JSON.stringify(s.val)}`);
                }
            }
            if (anyDerived && !derivedSet.has(fieldPath))
                failures.push(`${fieldPath}: derived on covered rows but missing from meta.derived`);
        }
    }

    check(`${label}: CAPABILITIES[${providerId}] matrix (${Object.keys(matrix).length} fields)`,
        failures.length === 0, failures.slice(0, 5).join(' | '));
}

function omTruth(raw) {
    const fin = v => typeof v === 'number' && Number.isFinite(v);
    return (fieldPath, idx) => {
        switch (fieldPath) {
        case 'current.code': return fin(raw.current?.weather_code);
        case 'current.gust': return fin(raw.current?.wind_gusts_10m);
        case 'current.uv': return fin(raw.current?.uv_index);
        case 'current.visibility': return fin(raw.current?.visibility);
        case 'current.cape': return fin(raw.current?.cape);
        case 'daily.precipProb': return fin(raw.daily?.precipitation_probability_max?.[idx]);
        case 'daily.uv': return fin(raw.daily?.uv_index_max?.[idx]);
        case 'daily.gustMax': return fin(raw.daily?.wind_gusts_10m_max?.[idx]);
        case 'hourly.precipProb': return fin(raw.hourly?.precipitation_probability?.[idx]);
        default: return true;
        }
    };
}

function metTruth(raw, zone) {
    const fin = v => typeof v === 'number' && Number.isFinite(v);
    const ts = raw.properties.timeseries.filter(e =>
        e?.data?.next_1_hours || e?.data?.next_6_hours || e?.data?.next_12_hours);
    const byDate = new Map();
    for (const e of ts) {
        const iso = isoInstantToCityNaive(e.time, zone);
        const date = iso.slice(0, 10);
        let b = byDate.get(date);
        if (!b) byDate.set(date, b = { n1: 0, all1: true, hasUv: false, hasGust: false });
        if (e.data.next_1_hours) b.n1++;
        else b.all1 = false;
        if (fin(e.data.instant?.details?.ultraviolet_index_clear_sky)) b.hasUv = true;
        if (fin(e.data.instant?.details?.wind_speed_of_gust)) b.hasGust = true;
    }
    const dayBuckets = [...byDate.values()];
    return (fieldPath, idx) => {
        const d0 = raw.properties.timeseries[0]?.data?.instant?.details ?? {};
        switch (fieldPath) {
        case 'current.feels': return fin(d0.apparent_air_temperature);
        case 'current.gust': return fin(d0.wind_speed_of_gust);
        case 'daily.precipHours': return Boolean(dayBuckets[idx]?.all1 && dayBuckets[idx]?.n1 >= 23);
        case 'daily.uv': return Boolean(dayBuckets[idx]?.hasUv);
        case 'daily.gustMax': return Boolean(dayBuckets[idx]?.hasGust);
        case 'hourly.precipProb': {
            const e = ts[idx];
            if (!e) return false;
            if (fin(e.data.next_1_hours?.details?.probability_of_precipitation)) return true;
            if (!e.data.next_1_hours && (
                fin(e.data.next_6_hours?.details?.probability_of_precipitation)
                || fin(e.data.next_12_hours?.details?.probability_of_precipitation)))
                return true;
            return false;
        }
        default: return true;
        }
    };
}

function nwsTruth(raw, zone, nowMs) {
    const fin = v => typeof v === 'number' && Number.isFinite(v);
    const obsP = raw.obs?.properties ?? null;
    const obsTs = obsP?.timestamp ? Date.parse(obsP.timestamp) : NaN;
    const fresh = Boolean(obsP) && Number.isFinite(obsTs) && (nowMs - obsTs) <= 3 * 3600e3;
    const byDate = new Map();
    for (const p of raw.daily.properties.periods) {
        const date = isoInstantToCityNaive(p.startTime, zone).slice(0, 10);
        let b = byDate.get(date);
        if (!b) byDate.set(date, b = { hasDay: false, hasNight: false });
        if (p.isDaytime) b.hasDay = true;
        else b.hasNight = true;
    }
    const dayBuckets = [...byDate.values()];
    return (fieldPath, idx) => {
        switch (fieldPath) {
        case 'current.temp': return fresh && fin(obsP.temperature?.value);
        case 'current.humidity': return fresh && fin(obsP.relativeHumidity?.value);
        case 'current.dew': return fresh && fin(obsP.dewpoint?.value);
        case 'current.wind': return fresh && fin(obsP.windSpeed?.value);
        case 'current.windDeg': return fresh && fin(obsP.windDirection?.value);
        case 'current.gust': return fresh && fin(obsP.windGust?.value);
        case 'current.pressure': return fresh && fin(obsP.seaLevelPressure?.value);
        case 'current.visibility': return fresh && fin(obsP.visibility?.value);
        case 'current.precip': return fresh && fin(obsP.precipitationLastHour?.value);
        case 'daily.tmax': return Boolean(dayBuckets[idx]?.hasDay);
        case 'daily.tmin': return Boolean(dayBuckets[idx]?.hasNight);
        default: return true;
        }
    };
}

// ---------------------------------------------------------------------------
section('Pure derivation rules (contract.js)');

check('apparentTemp computes BoM formula and returns null on missing inputs',
    apparentTemp(null, 50, 10) === null
    && apparentTemp(20, null, 10) === null
    && apparentTemp(20, 50, NaN) === null
    && Math.abs(apparentTemp(25, 60, 10) - 25.31) < 0.05);

check('precipProbFrom matches pinned extension formula',
    precipProbFrom(0, 0) === 0
    && precipProbFrom(0, 50) === 20
    && precipProbFrom(0, 100) === 40
    && precipProbFrom(1.0, 0) === 78
    && precipProbFrom(10, 0) === 100);

check('agnosToWmo maps AGNOS symbols and returns null on unknown/empty',
    agnosToWmo('clearsky_day') === 0
    && agnosToWmo('fair_night') === 1
    && agnosToWmo('partlycloudy_polartwilight') === 2
    && agnosToWmo('cloudy') === 3
    && agnosToWmo('fog') === 45
    && agnosToWmo('lightrain') === 61
    && agnosToWmo('heavyrainshowers_day') === 82
    && agnosToWmo('sleet') === 67
    && agnosToWmo('heavysnow') === 75
    && agnosToWmo('rainandthunder') === 95
    && agnosToWmo('heavyhail') === 99
    && agnosToWmo('unrecognized_symbol') === null
    && agnosToWmo('') === null
    && agnosToWmo(null) === null);

check('nwsTextToWmo maps NWS phrases and returns null on unknown/empty',
    nwsTextToWmo('Sunny') === 0
    && nwsTextToWmo('Mostly Clear') === 2
    && nwsTextToWmo('Partly Sunny') === 2
    && nwsTextToWmo('Mostly Cloudy') === 3
    && nwsTextToWmo('Overcast') === 3
    && nwsTextToWmo('Patchy Fog') === 45
    && nwsTextToWmo('Light Rain Likely') === 61
    && nwsTextToWmo('Heavy Rain Showers') === 82
    && nwsTextToWmo('Snow Showers') === 85
    && nwsTextToWmo('Chance Thunderstorms') === 95
    && nwsTextToWmo('Wintry Mix') === 67
    && nwsTextToWmo('xyzzy gibberish') === null
    && nwsTextToWmo('') === null);

check('nwsWindKmh, nwsNum, nwsCompassToDeg, nwsTempC handle units and unknowns',
    nwsNum('5 to 15 mph') === 15
    && nwsWindKmh('Calm') === 0
    && Math.abs(nwsWindKmh('10 to 15 mph') - 15 * 1.60934) < 0.01
    && Math.abs(nwsWindKmh('10 kt') - 18.52) < 0.01
    && nwsWindKmh('20 km/h') === 20
    && nwsWindKmh('5 m/s') === 18
    && nwsWindKmh('') === null
    && nwsWindKmh('variable') === null
    && nwsCompassToDeg('N') === 0
    && nwsCompassToDeg('NE') === 45
    && nwsCompassToDeg('SSW') === 202.5
    && nwsCompassToDeg('VRB') === null
    && Math.abs(nwsTempC(68, 'F') - 20) < 1e-6
    && nwsTempC(15, 'C') === 15
    && nwsTempC(null, 'F') === null);

// ---------------------------------------------------------------------------
section('Open-Meteo: all 8 models (San Francisco) & 5 global/polar cities');

{
    const tc = new TestClock(PINNED_MS);
    setClock(tc);

    const sfCity = {
        id: 'sf', name: 'San Francisco', admin1: 'California', countryCode: 'US',
        latitude: 37.7749, longitude: -122.4194, timezone: 'America/Los_Angeles',
    };

    for (const model of OM_MODELS) {
        const raw = readJson(`open-meteo/${model}-san-francisco.json`);
        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'api.open-meteo.com/v1/forecast', json: raw },
                ...emptyAlertRoutes(),
            ],
        });
        setTransport(ft);

        const res = await fetchCityForecast(sfCity, { provider: 'open-meteo', omModel: model });
        const omReqs = ft.requestsTo('api.open-meteo.com/v1/forecast');
        check(`open-meteo(${model}): single request with expected models param`,
            omReqs.length === 1
            && (model === 'best_match'
                ? !omReqs[0].url.includes('models=')
                : omReqs[0].url.includes(`models=${encodeURIComponent(model)}`))
            && omReqs[0].url.includes('timezone=America%2FLos_Angeles'),
            omReqs[0]?.url ?? 'no request');
        check(`open-meteo(${model}): meta & attributionId`,
            res.data.meta.requestedProvider === 'open-meteo'
            && res.data.meta.servedProvider === 'open-meteo'
            && res.data.meta.requestedOmModel === model
            && res.data.meta.servedOmModel === model
            && res.data.meta.modelFallback === false
            && res.data.meta.attributionId === 'open-meteo');
        verifyCapabilities(`open-meteo/${model}-sf`, 'open-meteo', res.data, omTruth(raw));

        if (model === 'jma_seamless') {
            check('open-meteo(jma_seamless): derives hourly & daily precipProb',
                res.data.meta.derived.includes('hourly.precipProb')
                && res.data.meta.derived.includes('daily.precipProb'));
        }
        if (model === 'icon_seamless') {
            check('open-meteo(icon_seamless): horizon trimmed cleanly without tail nulls',
                res.data.hourly.time.length === 173 && res.data.daily.length === 7,
                `h=${res.data.hourly.time.length} d=${res.data.daily.length}`);
        }
        if (model === 'ukmo_global_deterministic_10km') {
            check('open-meteo(ukmo): horizon trimmed cleanly without tail nulls',
                res.data.hourly.time.length === 149 && res.data.daily.length === 6,
                `h=${res.data.hourly.time.length} d=${res.data.daily.length}`);
        }
    }

    const cities = [
        { slug: 'kathmandu', name: 'Kathmandu', cc: 'NP', lat: 27.7172, lon: 85.3240, tz: 'Asia/Kathmandu' },
        { slug: 'bengaluru', name: 'Bengaluru', cc: 'IN', lat: 12.9716, lon: 77.5946, tz: 'Asia/Kolkata' },
        { slug: 'tokyo', name: 'Tokyo', cc: 'JP', lat: 35.6895, lon: 139.6917, tz: 'Asia/Tokyo' },
        { slug: 'london', name: 'London', cc: 'GB', lat: 51.5072, lon: -0.1276, tz: 'Europe/London' },
        { slug: 'tromso', name: 'Tromsø', cc: 'NO', lat: 69.6492, lon: 18.9553, tz: 'Europe/Oslo' },
    ];
    for (const c of cities) {
        const raw = readJson(`open-meteo/best_match-${c.slug}.json`);
        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'api.open-meteo.com/v1/forecast', json: raw },
                ...emptyAlertRoutes(),
            ],
        });
        setTransport(ft);
        const res = await fetchCityForecast(
            { id: c.slug, name: c.name, countryCode: c.cc, latitude: c.lat, longitude: c.lon, timezone: c.tz },
            { provider: 'open-meteo', omModel: 'best_match' });
        verifyCapabilities(`open-meteo/best_match-${c.slug}`, 'open-meteo', res.data, omTruth(raw));
        if (c.slug === 'tromso') {
            check('open-meteo(tromso): polar night sunSource with null sunrise/sunset and 0 daylightSec',
                res.data.daily.every(d => d.sunSource === 'polar-night'
                    && d.sunrise === null && d.sunset === null && d.daylightSec === 0));
        }
    }

    // Open-Meteo model fallback: HTTP 400 with error:true -> retries once with best_match
    {
        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                { match: url => url.includes('models=jma_seamless'), status: 400, file: `${FIX_DIR}/open-meteo/model-400.json` },
                { match: url => url.includes('api.open-meteo.com/v1/forecast') && !url.includes('models='), file: `${FIX_DIR}/open-meteo/best_match-san-francisco.json` },
                ...emptyAlertRoutes(),
            ],
        });
        setTransport(ft);
        const res = await fetchCityForecast(sfCity, { provider: 'open-meteo', omModel: 'jma_seamless' });
        check('open-meteo model fallback on HTTP 400 error:true',
            res.data.meta.modelFallback === true
            && res.data.meta.requestedOmModel === 'jma_seamless'
            && res.data.meta.servedOmModel === 'best_match'
            && res.data.meta.attributionId === 'open-meteo-model-fallback'
            && ft.requestsTo('api.open-meteo.com/v1/forecast').length === 2);
    }

    // Open-Meteo model fallback: HTTP 200 all-null core -> retries once with best_match
    {
        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                { match: url => url.includes('models=ecmwf_ifs'), status: 200, file: `${FIX_DIR}/open-meteo/model-null-core.json` },
                { match: url => url.includes('api.open-meteo.com/v1/forecast') && !url.includes('models='), file: `${FIX_DIR}/open-meteo/best_match-san-francisco.json` },
                ...emptyAlertRoutes(),
            ],
        });
        setTransport(ft);
        const res = await fetchCityForecast(sfCity, { provider: 'open-meteo', omModel: 'ecmwf_ifs' });
        check('open-meteo model fallback on HTTP 200 all-null core data',
            res.data.meta.modelFallback === true
            && res.data.meta.requestedOmModel === 'ecmwf_ifs'
            && res.data.meta.servedOmModel === 'best_match'
            && res.data.meta.attributionId === 'open-meteo-model-fallback'
            && ft.requestsTo('api.open-meteo.com/v1/forecast').length === 2);
    }

    // NEVER fallback on transport error, 429, 5xx, or 400 without error:true
    for (const [label, routeSpec, expectedKind] of [
        ['transport timeout', { error: 'timeout' }, 'transient'],
        ['HTTP 429', { status: 429, json: { reason: 'rate limit' } }, 'rate-limited'],
        ['HTTP 500', { status: 500, body: 'server error' }, 'transient'],
        ['HTTP 400 without error:true', { status: 400, json: { error: false } }, 'transient'],
    ]) {
        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'api.open-meteo.com/v1/forecast', ...routeSpec },
                ...emptyAlertRoutes(),
            ],
        });
        setTransport(ft);
        let caught = null;
        try {
            await fetchCityForecast(sfCity, { provider: 'open-meteo', omModel: 'ecmwf_ifs' });
        } catch (e) {
            caught = e;
        }
        check(`open-meteo NO model fallback on ${label}`,
            caught instanceof ProviderError
            && caught.kind === expectedKind
            && ft.requestsTo('api.open-meteo.com/v1/forecast').length === 1,
            `err=${caught?.kind} reqs=${ft.requestsTo('api.open-meteo.com/v1/forecast').length}`);
    }

    resetTransport();
    resetClock();
}

// ---------------------------------------------------------------------------
section('MET Norway: Nordic & non-Nordic fixtures, polar, and zone chain');

{
    const tc = new TestClock(PINNED_MS);
    setClock(tc);

    check('metNorwayUrl formats 4-decimal coordinates',
        metNorwayUrl(59.9138688, 10.7522454)
            === 'https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=59.9139&lon=10.7522');

    const metCities = [
        { slug: 'oslo', name: 'Oslo', cc: 'NO', lat: 59.9139, lon: 10.7522, tz: 'Europe/Oslo', nordic: true },
        { slug: 'kathmandu', name: 'Kathmandu', cc: 'NP', lat: 27.7172, lon: 85.3240, tz: 'Asia/Kathmandu', nordic: false },
        { slug: 'tokyo', name: 'Tokyo', cc: 'JP', lat: 35.6895, lon: 139.6917, tz: 'Asia/Tokyo', nordic: false },
        { slug: 'tromso', name: 'Tromsø', cc: 'NO', lat: 69.6492, lon: 18.9553, tz: 'Europe/Oslo', nordic: true },
    ];

    for (const c of metCities) {
        const raw = readJson(`met-norway/${c.slug}.json`);
        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'api.met.no/weatherapi/locationforecast/2.0/complete', json: raw },
                ...emptyAlertRoutes(),
            ],
        });
        setTransport(ft);
        const res = await fetchCityForecast(
            { id: c.slug, name: c.name, countryCode: c.cc, latitude: c.lat, longitude: c.lon, timezone: c.tz },
            { provider: 'met-norway' });

        check(`met-norway(${c.slug}): 4-decimal URL & attributionId`,
            ft.requestsTo('api.met.no/weatherapi/locationforecast/2.0/complete')[0].url
                === metNorwayUrl(c.lat, c.lon)
            && res.data.meta.servedProvider === 'met-norway'
            && res.data.meta.attributionId === 'met-norway'
            && ft.requestsTo('api.open-meteo.com').length === 0);

        verifyCapabilities(`met-norway/${c.slug}`, 'met-norway', res.data, metTruth(raw, c.tz));

        if (c.nordic) {
            check(`met-norway(${c.slug}): Nordic gust present & hourly.precipProb reported`,
                res.data.current.gust !== null
                && res.data.daily[0].gustMax !== null
                && !res.data.meta.derived.includes('hourly.precipProb'));
        } else {
            check(`met-norway(${c.slug}): non-Nordic gust null & hourly.precipProb derived`,
                res.data.current.gust === null
                && res.data.daily.every(d => d.gustMax === null)
                && res.data.meta.derived.includes('hourly.precipProb'));
        }
        if (c.slug === 'kathmandu') {
            check('met-norway(kathmandu): +05:45 stamps preserve :45 minutes',
                res.data.hourly.time.every(t => t.endsWith(':45')),
                res.data.hourly.time[0]);
        }
        if (c.slug === 'tromso') {
            check('met-norway(tromso): polar night from almanac',
                res.data.daily.every(d => d.sunSource === 'polar-night'
                    && d.sunrise === null && d.sunset === null && d.daylightSec === 0));
        }
        if (c.slug === 'oslo') {
            // Day 0 is partial (15h), day 1 is full 24h 1-hourly, days 3+ are 6-hourly
            check('met-norway(oslo): precipHours populated only for full 1-hourly dates',
                res.data.daily[0].precipHours === null
                && typeof res.data.daily[1].precipHours === 'number'
                && res.data.daily[4].precipHours === null,
                JSON.stringify(res.data.daily.map(d => [d.date, d.precipHours])));
        }
    }

    // Zone chain step 5: city without timezone resolves once via minimal Open-Meteo call
    {
        const rawOslo = readJson('met-norway/oslo.json');
        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                {
                    match: url => url.includes('api.open-meteo.com/v1/forecast') && url.includes('current=is_day'),
                    json: { timezone: 'Europe/Oslo', utc_offset_seconds: 3600 },
                },
                { match: 'api.met.no/weatherapi/locationforecast/2.0/complete', json: rawOslo },
                ...emptyAlertRoutes(),
            ],
        });
        setTransport(ft);
        const res = await fetchCityForecast(
            { id: 'manual-oslo', name: 'Oslo', countryCode: 'NO', latitude: 59.9139, longitude: 10.7522, timezone: '' },
            { provider: 'met-norway' });
        check('met-norway zone chain step 5: one-shot Open-Meteo resolver populates tz.source=resolver',
            res.timezone === 'Europe/Oslo'
            && res.data.tz.source === 'resolver'
            && ft.requestsTo('api.open-meteo.com/v1/forecast').length === 1);
    }

    // Zone chain step 6: unresolvable zone -> ProviderError('timezone'), never guessed
    {
        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'api.open-meteo.com/v1/forecast', error: 'network' },
                { match: 'api.met.no/weatherapi/locationforecast/2.0/complete', file: `${FIX_DIR}/met-norway/oslo.json` },
                ...emptyAlertRoutes(),
            ],
        });
        setTransport(ft);
        let tzErr = null;
        try {
            await fetchCityForecast(
                { id: 'no-tz', name: 'Nowhere', latitude: 0, longitude: 0, timezone: '' },
                { provider: 'met-norway' });
        } catch (e) {
            tzErr = e;
        }
        check('met-norway zone chain step 6: throws ProviderError(timezone) without guessing',
            tzErr instanceof ProviderError && tzErr.kind === 'timezone'
            && ft.requestsTo('api.met.no/weatherapi/locationforecast').length === 0);
    }

    // N4: late-evening 1-hourly rows must NOT fold next_6_hours min/max into today's
    // daily extremes, while coarse 6-hourly rows (!next_1_hours) MUST fold them.
    {
        const syntheticMet = {
            properties: {
                timeseries: [
                    // Day 1 (2026-11-28 UTC): 1-hourly rows with temps 10..15 °C;
                    // late-evening next_6_hours carries extreme next-day temps (-5 / 25).
                    {
                        time: '2026-11-28T12:00:00Z',
                        data: {
                            instant: { details: { air_temperature: 15, relative_humidity: 60, wind_speed: 3, wind_from_direction: 180, cloud_area_fraction: 20, air_pressure_at_sea_level: 1015 } },
                            next_1_hours: { summary: { symbol_code: 'clearsky_day' }, details: { precipitation_amount: 0 } },
                            next_6_hours: { summary: { symbol_code: 'clearsky_day' }, details: { air_temperature_max: 24, air_temperature_min: -4, precipitation_amount: 0 } },
                        },
                    },
                    {
                        time: '2026-11-28T22:00:00Z',
                        data: {
                            instant: { details: { air_temperature: 11, relative_humidity: 70, wind_speed: 3, wind_from_direction: 180, cloud_area_fraction: 20, air_pressure_at_sea_level: 1015 } },
                            next_1_hours: { summary: { symbol_code: 'clearsky_night' }, details: { precipitation_amount: 0 } },
                            next_6_hours: { summary: { symbol_code: 'clearsky_night' }, details: { air_temperature_max: 25, air_temperature_min: -5, precipitation_amount: 0 } },
                        },
                    },
                    {
                        time: '2026-11-28T23:00:00Z',
                        data: {
                            instant: { details: { air_temperature: 10, relative_humidity: 72, wind_speed: 3, wind_from_direction: 180, cloud_area_fraction: 20, air_pressure_at_sea_level: 1015 } },
                            next_1_hours: { summary: { symbol_code: 'clearsky_night' }, details: { precipitation_amount: 0 } },
                            next_6_hours: { summary: { symbol_code: 'clearsky_night' }, details: { air_temperature_max: 26, air_temperature_min: -6, precipitation_amount: 0 } },
                        },
                    },
                    // Day 2 (2026-11-29 UTC): coarse 6-hourly rows (!next_1_hours) with instant 8..12
                    // and next_6_hours extrema 2..18 that MUST be folded into Day 2 tmax/tmin.
                    {
                        time: '2026-11-29T06:00:00Z',
                        data: {
                            instant: { details: { air_temperature: 8, relative_humidity: 65, wind_speed: 4, wind_from_direction: 200, cloud_area_fraction: 30, air_pressure_at_sea_level: 1014 } },
                            next_6_hours: { summary: { symbol_code: 'partlycloudy_day' }, details: { air_temperature_max: 14, air_temperature_min: 2, precipitation_amount: 0 } },
                        },
                    },
                    {
                        time: '2026-11-29T12:00:00Z',
                        data: {
                            instant: { details: { air_temperature: 12, relative_humidity: 55, wind_speed: 4, wind_from_direction: 200, cloud_area_fraction: 30, air_pressure_at_sea_level: 1014 } },
                            next_6_hours: { summary: { symbol_code: 'partlycloudy_day' }, details: { air_temperature_max: 18, air_temperature_min: 9, precipitation_amount: 0 } },
                        },
                    },
                ],
            },
        };
        const parsed = metNorwayAdapter.parse(syntheticMet, {
            latitude: 51.5072, longitude: -0.1276,
            tz: { iana: 'UTC', source: 'config' }, nowMs: PINNED_MS,
        });
        check('met-norway(N4): 1-hourly rows ignore next_6_hours min/max while 6-hourly rows fold them',
            parsed.daily.length === 2
            && parsed.daily[0].tmin === 10 && parsed.daily[0].tmax === 15
            && parsed.daily[1].tmin === 2 && parsed.daily[1].tmax === 18,
            JSON.stringify(parsed.daily.map(d => ({ date: d.date, tmin: d.tmin, tmax: d.tmax }))));
    }

    resetTransport();
    resetClock();
}

// ---------------------------------------------------------------------------
section('NOAA NWS: live San Francisco fixture, obs fallbacks, staleness, security');

{
    const tc = new TestClock(PINNED_MS);
    setClock(tc);

    const sfCity = {
        id: 'sf', name: 'San Francisco', admin1: 'California', countryCode: 'US',
        latitude: 37.7749, longitude: -122.4194, timezone: 'America/Los_Angeles',
    };
    const pts = readJson('noaa-nws/san-francisco/points.json');
    const hourly = readJson('noaa-nws/san-francisco/hourly.json');
    const daily = readJson('noaa-nws/san-francisco/daily.json');
    const stations = readJson('noaa-nws/san-francisco/stations.json');
    const obs = readJson('noaa-nws/san-francisco/obs.json');
    const obsNull = readJson('noaa-nws/san-francisco/obs-null.json');

    // Live San Francisco fixture through fetchCityForecast
    {
        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'api.weather.gov/points/37.7749,-122.4194', json: pts },
                { match: pts.properties.forecastHourly, json: hourly },
                { match: pts.properties.forecast, json: daily },
                { match: pts.properties.observationStations, json: stations },
                { match: 'api.weather.gov/stations/SFOC1/observations/latest', json: obs },
                ...emptyAlertRoutes(),
            ],
        });
        setTransport(ft);
        const res = await fetchCityForecast(sfCity, { provider: 'noaa-nws' });
        check('noaa-nws(sf): attributionId and nwsPoint returned',
            res.data.meta.servedProvider === 'noaa-nws'
            && res.data.meta.attributionId === 'noaa-nws'
            && res.nwsPoint?.verdict === 'in'
            && res.nwsPoint?.stationId === 'SFOC1');
        verifyCapabilities('noaa-nws/sf-live', 'noaa-nws', res.data,
            nwsTruth({ hourly, daily, obs }, 'America/Los_Angeles', PINNED_MS));
    }

    // Null observation falls back cleanly to hourly period 0
    {
        const parsedNull = noaaNwsAdapter.parse(
            { hourly, daily, obs: obsNull, timeZone: 'America/Los_Angeles' },
            { latitude: 37.7749, longitude: -122.4194, nowMs: PINNED_MS });
        verifyCapabilities('noaa-nws/sf-obs-null', 'noaa-nws', parsedNull,
            nwsTruth({ hourly, daily, obs: obsNull }, 'America/Los_Angeles', PINNED_MS));
        check('noaa-nws(obs-null): current.temp/wind/code fall back to hourly[0], pressure/gust/vis stay null',
            parsedNull.current.temp === parsedNull.hourly.temp[0]
            && parsedNull.current.wind === parsedNull.hourly.wind[0]
            && parsedNull.current.code === parsedNull.hourly.code[0]
            && parsedNull.current.pressure === null
            && parsedNull.current.gust === null
            && parsedNull.current.visibility === null
            && parsedNull.current.precip === null);
    }

    // Rich observation: seaLevelPressure Pa -> hPa; station pressure NEVER substituted
    {
        const richObs = {
            properties: {
                timestamp: new Date(PINNED_MS - 30 * 60e3).toISOString(),
                textDescription: 'Light Rain',
                temperature: { unitCode: 'wmoUnit:degC', value: 10 },
                dewpoint: { unitCode: 'wmoUnit:degC', value: 8 },
                relativeHumidity: { unitCode: 'wmoUnit:percent', value: 88 },
                windSpeed: { unitCode: 'wmoUnit:km_h-1', value: 18 },
                windDirection: { unitCode: 'wmoUnit:degree_(angle)', value: 270 },
                windGust: { unitCode: 'wmoUnit:km_h-1', value: 30 },
                seaLevelPressure: { unitCode: 'wmoUnit:Pa', value: 101325 },
                barometricPressure: { unitCode: 'wmoUnit:Pa', value: 99000 },
                visibility: { unitCode: 'wmoUnit:m', value: 8000 },
                windChill: { unitCode: 'wmoUnit:degC', value: 7.2 },
                heatIndex: { unitCode: 'wmoUnit:degC', value: null },
                precipitationLastHour: { unitCode: 'wmoUnit:mm', value: 1.4 },
            },
        };
        const parsedRich = noaaNwsAdapter.parse(
            { hourly, daily, obs: richObs, timeZone: 'America/Los_Angeles' },
            { latitude: 37.7749, longitude: -122.4194, nowMs: PINNED_MS });
        verifyCapabilities('noaa-nws/sf-obs-rich', 'noaa-nws', parsedRich,
            nwsTruth({ hourly, daily, obs: richObs }, 'America/Los_Angeles', PINNED_MS));
        check('noaa-nws(obs-rich): seaLevelPressure Pa -> hPa, windChill -> feels, gust/vis/precip mapped',
            Math.abs(parsedRich.current.pressure - 1013.25) < 0.01
            && parsedRich.current.feels === 7.2
            && parsedRich.current.gust === 30
            && parsedRich.current.visibility === 8000
            && parsedRich.current.precip === 1.4
            && parsedRich.current.code === 61);

        // Station pressure only (seaLevelPressure null, barometricPressure non-null) -> pressure MUST be null
        const stationOnlyObs = JSON.parse(JSON.stringify(richObs));
        stationOnlyObs.properties.seaLevelPressure.value = null;
        const parsedStation = noaaNwsAdapter.parse(
            { hourly, daily, obs: stationOnlyObs, timeZone: 'America/Los_Angeles' },
            { latitude: 37.7749, longitude: -122.4194, nowMs: PINNED_MS });
        check('noaa-nws: barometricPressure (station pressure) is NEVER substituted for seaLevelPressure',
            parsedStation.current.pressure === null);

        // Observation older than 3 hours is completely ignored
        const staleObs = JSON.parse(JSON.stringify(richObs));
        staleObs.properties.timestamp = new Date(PINNED_MS - (3 * 3600e3 + 60e3)).toISOString();
        const parsedStale = noaaNwsAdapter.parse(
            { hourly, daily, obs: staleObs, timeZone: 'America/Los_Angeles' },
            { latitude: 37.7749, longitude: -122.4194, nowMs: PINNED_MS });
        check('noaa-nws: observation older than 3 h is ignored',
            parsedStale.current.observedAtUtcMs === null
            && parsedStale.current.temp === parsedStale.hourly.temp[0]
            && parsedStale.current.pressure === null
            && parsedStale.current.gust === null);
    }

    // Security: only URLs starting with https://api.weather.gov/ are followed
    {
        check('isAllowedNwsUrl allows api.weather.gov and blocks foreign hosts/schemes',
            isAllowedNwsUrl('https://api.weather.gov/gridpoints/MTR/85,105/forecast')
            && !isAllowedNwsUrl('http://api.weather.gov/gridpoints/MTR/85,105/forecast')
            && !isAllowedNwsUrl('https://api.weather.gov.evil.example/forecast')
            && !isAllowedNwsUrl('https://evil.example/forecast'));

        const evilPts = JSON.parse(JSON.stringify(pts));
        evilPts.properties.forecast = 'https://evil.example/forecast';
        evilPts.properties.forecastHourly = 'https://evil.example/forecast/hourly';
        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'api.weather.gov/points/', json: evilPts },
                { match: 'evil.example', json: hourly },
                ...emptyAlertRoutes(),
            ],
        });
        setTransport(ft);
        let err = null;
        try {
            await fetchCityForecast(sfCity, { provider: 'noaa-nws' });
        } catch (e) {
            err = e;
        }
        check('noaa-nws rejects non-api.weather.gov /points URLs without contacting them',
            err instanceof ProviderError && err.kind === 'unsupported-point'
            && ft.requestsTo('evil.example').length === 0);
    }

    // N6: cached 'in' gridpoint 404 followed by /points 503 or timeout must set invalidateNwsPoint=true
    // so callers drop the stale gridpoint; direct gridpoint 500 keeps invalidateNwsPoint=false.
    {
        const stalePoint = {
            cityKey: '37775,-122419',
            verdict: 'in',
            forecastUrl: 'https://api.weather.gov/gridpoints/OLD/1,1/forecast',
            forecastHourlyUrl: 'https://api.weather.gov/gridpoints/OLD/1,1/forecast/hourly',
            stationsUrl: 'https://api.weather.gov/gridpoints/OLD/1,1/stations',
            stationId: 'SFOC1',
            timeZone: 'America/Los_Angeles',
            checkedAtWallMs: PINNED_MS,
        };

        // Case A: gridpoint 404 -> /points 503
        const ft503 = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'gridpoints/OLD/', status: 404, body: '{"status":404}' },
                { match: 'api.weather.gov/points/', status: 503, body: '{"status":503}' },
                ...emptyAlertRoutes(),
            ],
        });
        setTransport(ft503);
        let err503 = null;
        try {
            await fetchCityForecast(sfCity, { provider: 'noaa-nws', nwsPoint: stalePoint });
        } catch (e) {
            err503 = e;
        }
        check('noaa-nws(N6): cached gridpoint 404 + /points 503 sets invalidateNwsPoint=true',
            err503 instanceof ProviderError
            && err503.status === 503
            && err503.invalidateNwsPoint === true
            && ft503.requestsTo('api.weather.gov/points/').length === 1,
            JSON.stringify({ status: err503?.status, inv: err503?.invalidateNwsPoint }));

        // Case B: gridpoint 404 -> /points timeout
        const ftTo = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'gridpoints/OLD/', status: 404, body: '{"status":404}' },
                { match: 'api.weather.gov/points/', error: 'timeout' },
                ...emptyAlertRoutes(),
            ],
        });
        setTransport(ftTo);
        let errTo = null;
        try {
            await fetchCityForecast(sfCity, { provider: 'noaa-nws', nwsPoint: stalePoint });
        } catch (e) {
            errTo = e;
        }
        check('noaa-nws(N6): cached gridpoint 404 + /points timeout sets invalidateNwsPoint=true',
            errTo instanceof ProviderError
            && errTo.status === 0
            && errTo.invalidateNwsPoint === true
            && ftTo.requestsTo('api.weather.gov/points/').length === 1,
            JSON.stringify({ status: errTo?.status, inv: errTo?.invalidateNwsPoint }));

        // Case C: direct gridpoint 500 -> does NOT re-probe and keeps invalidateNwsPoint=false
        const ft500 = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'gridpoints/OLD/', status: 500, body: '{"status":500}' },
                ...emptyAlertRoutes(),
            ],
        });
        setTransport(ft500);
        let err500 = null;
        try {
            await fetchCityForecast(sfCity, { provider: 'noaa-nws', nwsPoint: stalePoint });
        } catch (e) {
            err500 = e;
        }
        check('noaa-nws(N6): direct gridpoint 500 preserves cached point (invalidateNwsPoint=false)',
            err500 instanceof ProviderError
            && err500.status === 500
            && err500.invalidateNwsPoint === false
            && ft500.requestsTo('api.weather.gov/points/').length === 0,
            JSON.stringify({ status: err500?.status, inv: err500?.invalidateNwsPoint }));
    }

    resetTransport();
    resetClock();
}

// ---------------------------------------------------------------------------
section('REGRESSION LOCK: missing weather_code stays null (never | 0)');

{
    const rawSf = readJson('open-meteo/best_match-san-francisco.json');
    const missing = JSON.parse(JSON.stringify(rawSf));
    missing.current.weather_code = null;
    missing.daily.weather_code[0] = null;
    missing.daily.weather_code[1] = undefined;
    const parsed = openMeteoAdapter.parse(missing, { nowMs: PINNED_MS });
    const errs = validateForecast(parsed);
    check('REGRESSION LOCK: Open-Meteo null/missing weather_code stays null (never coerced to 0)',
        parsed.current.code === null
        && parsed.daily[0].code === null
        && parsed.daily[1].code === null
        && errs.length === 0
        && sceneFor(parsed.current.code).scene === 'cloud'
        && sceneFor(parsed.current.code).desc === 'Unknown',
        `cur=${parsed.current.code} d0=${parsed.daily[0]?.code} d1=${parsed.daily[1]?.code}`);

    // MET Norway unknown symbol stays null
    const rawOslo = readJson('met-norway/oslo.json');
    const badMet = JSON.parse(JSON.stringify(rawOslo));
    badMet.properties.timeseries[0].data.next_1_hours.summary.symbol_code = 'mystery_unmapped';
    const parsedMet = metNorwayAdapter.parse(badMet, {
        latitude: 59.9139, longitude: 10.7522, tz: { iana: 'Europe/Oslo', source: 'config' }, nowMs: PINNED_MS,
    });
    check('MET Norway unknown symbol_code stays null (never 0 or 3)',
        parsedMet.current.code === null && parsedMet.hourly.code[0] === null);

    // NWS unknown shortForecast stays null
    const hourlyNws = readJson('noaa-nws/san-francisco/hourly.json');
    const dailyNws = readJson('noaa-nws/san-francisco/daily.json');
    const badHourly = JSON.parse(JSON.stringify(hourlyNws));
    badHourly.properties.periods[0].shortForecast = 'Unrecognized Phenomenon';
    const parsedNws = noaaNwsAdapter.parse(
        { hourly: badHourly, daily: dailyNws, obs: null, timeZone: 'America/Los_Angeles' },
        { latitude: 37.7749, longitude: -122.4194, nowMs: PINNED_MS });
    check('NOAA NWS unknown shortForecast stays null (never 0 or 3)',
        parsedNws.current.code === null && parsedNws.hourly.code[0] === null);
}

// ---------------------------------------------------------------------------
section('Geocoding fixtures & attribution IDs');

{
    const tc = new TestClock(PINNED_MS);
    setClock(tc);
    const ft = new FixtureTransport({
        clock: tc,
        routes: [
            { match: url => url.includes('name=Kathmandu'), file: `${FIX_DIR}/geocoding/kathmandu.json` },
            { match: url => url.includes('name=San%20Francisco'), file: `${FIX_DIR}/geocoding/san-francisco.json` },
            { match: url => url.includes('name=ZzzNoSuchPlace'), file: `${FIX_DIR}/geocoding/empty.json` },
        ],
    });
    setTransport(ft);

    const ktm = await geocode('Kathmandu');
    const sf = await geocode('San Francisco');
    const empty = await geocode('ZzzNoSuchPlace');
    const blank = await geocode('   ');
    check('geocode() carries validated IANA timezone and handles empty results',
        ktm.length >= 1 && ktm[0].timezone === 'Asia/Kathmandu'
        && sf.length >= 1 && sf[0].timezone === 'America/Los_Angeles'
        && empty.length === 0 && blank.length === 0);

    check('ATTRIBUTION registry covers all 5 canonical ids',
        ATTRIBUTION_IDS.length === 5
        && ['open-meteo', 'met-norway', 'noaa-nws', 'open-meteo-nws-fallback', 'open-meteo-model-fallback']
            .every(id => Boolean(ATTRIBUTION[id]) && formatAttribution(id, { model: 'JMA' }).length > 10));

    check('forecastUrl builds single canonical request shape across models',
        forecastUrl(37.7749, -122.4194, 8, { timezone: 'America/Los_Angeles', model: 'gfs_seamless' })
            .includes('&models=gfs_seamless')
        && !forecastUrl(37.7749, -122.4194, 8, { timezone: 'auto', model: 'best_match' })
            .includes('&models='));

    check('PROVIDER_IDS and OM_MODELS are frozen canonical lists',
        PROVIDER_IDS.join(',') === 'open-meteo,met-norway,noaa-nws' && OM_MODELS.length === 8);

    resetTransport();
    resetClock();
}

finish('PROVIDERS');
