// t0-nws-classifier.js — T0 verification and REGRESSION LOCK for the NOAA NWS
// /points failure classifier and caching matrix (design-doc.md §4.6, §7.3).
// Covers every row of the §4.6 table including exact request counts from
// FixtureTransport.log.

import GLib from 'gi://GLib?version=2.0';
import { section, check, finish } from './lib/harness.js';
import { FixtureTransport } from './lib/fixture-transport.js';
import { TestClock } from './lib/fake-clock.js';
import { HttpError, TransportError, setTransport, resetTransport } from '../src/http.js';
import { setClock, resetClock } from '../src/clock.js';
import { ProviderError, validateForecast } from '../src/providers/contract.js';
import { classifyNwsPointsFailure, fetchCityForecast } from '../src/providers/index.js';

const HERE = GLib.filename_from_uri(import.meta.url)[0].replace(/[^/]+$/, '');
const FIX_DIR = `${HERE}fixtures/providers`;
const DEFAULT_DIR = `${HERE}fixtures/default`;

function readText(relPath) {
    const [ok, bytes] = GLib.file_get_contents(`${FIX_DIR}/${relPath}`);
    if (!ok) throw new Error(`Unable to read fixture: ${relPath}`);
    return new TextDecoder().decode(bytes);
}

function readJson(relPath) {
    return JSON.parse(readText(relPath));
}

const MANIFEST = readJson('MANIFEST.json');
const PINNED_MS = MANIFEST.pinnedNowMs;

const SF_CITY = {
    id: 'sf', name: 'San Francisco', admin1: 'California', countryCode: 'US',
    latitude: 37.7749, longitude: -122.4194, timezone: 'America/Los_Angeles',
};
const TOKYO_CITY = {
    id: 'tokyo', name: 'Tokyo', admin1: 'Tokyo', countryCode: 'JP',
    latitude: 35.6895, longitude: 139.6917, timezone: 'Asia/Tokyo',
};

const SF_POINTS = readJson('noaa-nws/san-francisco/points.json');
const SF_HOURLY = readJson('noaa-nws/san-francisco/hourly.json');
const SF_DAILY = readJson('noaa-nws/san-francisco/daily.json');
const SF_STATIONS = readJson('noaa-nws/san-francisco/stations.json');
const SF_OBS = readJson('noaa-nws/san-francisco/obs.json');
const TOKYO_OM = readJson('open-meteo/best_match-tokyo.json');

const BODY_404_INVALID = readText('noaa-nws/errors/points-404-invalidpoint.json');
const BODY_404_OTHER = readText('noaa-nws/errors/points-404-other.json');
const BODY_403 = readText('noaa-nws/errors/points-403.json');
const BODY_429 = readText('noaa-nws/errors/points-429.json');
const BODY_500 = readText('noaa-nws/errors/points-500.json');
const BODY_GRID_500 = readText('noaa-nws/errors/gridpoint-500.json');
const BODY_NO_FORECAST = readText('noaa-nws/errors/points-no-forecast.json');

function alertRoutes() {
    return [
        { match: 'api.weather.gov/alerts/active', file: `${DEFAULT_DIR}/alerts-nws-empty.json` },
        { match: 'api.met.no/weatherapi/metalerts', file: `${DEFAULT_DIR}/alerts-met-empty.json` },
        { match: 'geo.weather.gc.ca/geomet', file: `${DEFAULT_DIR}/alerts-eccc-empty.json` },
        { match: 'feeds.meteoalarm.org/feeds/meteoalarm-legacy-atom-', file: `${DEFAULT_DIR}/alerts-meteoalarm-empty.xml` },
    ];
}

function nwsForecastReqs(ft) {
    return ft.requestsTo(url =>
        url.startsWith('https://api.weather.gov/')
        && !url.includes('/alerts/active'));
}

// ---------------------------------------------------------------------------
section('REGRESSION LOCK: classifyNwsPointsFailure strictness');

{
    const url = 'https://api.weather.gov/points/35.6895,139.6917';
    check('404 + /problems/InvalidPoint -> out-of-coverage',
        classifyNwsPointsFailure(new HttpError(404, url, BODY_404_INVALID)) === 'out-of-coverage');
    check('404 + other problem type -> transient (REGRESSION LOCK)',
        classifyNwsPointsFailure(new HttpError(404, url, BODY_404_OTHER)) === 'transient');
    check('404 + non-JSON body -> transient',
        classifyNwsPointsFailure(new HttpError(404, url, '<html>Not Found</html>')) === 'transient');
    check('403 Forbidden -> transient (REGRESSION LOCK)',
        classifyNwsPointsFailure(new HttpError(403, url, BODY_403)) === 'transient');
    check('403 even with InvalidPoint body -> transient (status must be 404)',
        classifyNwsPointsFailure(new HttpError(403, url, BODY_404_INVALID)) === 'transient');
    check('429 Too Many Requests -> transient (REGRESSION LOCK)',
        classifyNwsPointsFailure(new HttpError(429, url, BODY_429)) === 'transient');
    check('500 Internal Server Error -> transient',
        classifyNwsPointsFailure(new HttpError(500, url, BODY_500)) === 'transient');
    check('TransportError timeout/network -> transient',
        classifyNwsPointsFailure(new TransportError('timeout', url)) === 'transient'
        && classifyNwsPointsFailure(new TransportError('network', url)) === 'transient');
    check('Non-HttpError Error -> transient',
        classifyNwsPointsFailure(new Error('HTTP 404 InvalidPoint')) === 'transient');
}

// ---------------------------------------------------------------------------
section('Design-doc §4.6 table: /points outcomes & transport request counts');

{
    const tc = new TestClock(PINNED_MS);
    setClock(tc);

    // Row 1: /points 200 with forecast URLs -> verdict 'in', fetches hourly, daily, obs
    {
        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'api.weather.gov/points/37.7749,-122.4194', json: SF_POINTS },
                { match: SF_POINTS.properties.forecastHourly, json: SF_HOURLY },
                { match: SF_POINTS.properties.forecast, json: SF_DAILY },
                { match: SF_POINTS.properties.observationStations, json: SF_STATIONS },
                { match: 'api.weather.gov/stations/SFOC1/observations/latest', json: SF_OBS },
                ...alertRoutes(),
            ],
        });
        setTransport(ft);
        const res = await fetchCityForecast(SF_CITY, { provider: 'noaa-nws' });
        check('Row 1 (/points 200): verdict in, served by noaa-nws, valid schema 2',
            res.nwsPoint?.verdict === 'in'
            && res.nwsPoint.stationId === 'SFOC1'
            && res.nwsPoint.timeZone === 'America/Los_Angeles'
            && res.data.meta.servedProvider === 'noaa-nws'
            && res.data.meta.providerFallback === false
            && res.data.meta.nwsOutOfCoverage === false
            && res.data.meta.attributionId === 'noaa-nws'
            && validateForecast(res.data).length === 0);
        check('Row 1 (/points 200): exact request counts (1 points, 2 gridpoints, 1 stations, 1 obs, 0 OM)',
            ft.requestsTo('api.weather.gov/points/').length === 1
            && ft.requestsTo('api.weather.gov/gridpoints/').length === 3
            && ft.requestsTo('api.weather.gov/stations/SFOC1/observations/latest').length === 1
            && ft.requestsTo('api.open-meteo.com').length === 0);
    }

    // Row 2: /points 404 + InvalidPoint -> verdict 'out', fallback to Open-Meteo best_match
    {
        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'api.weather.gov/points/35.6895,139.6917', status: 404, body: BODY_404_INVALID },
                { match: 'api.open-meteo.com/v1/forecast', json: TOKYO_OM },
                ...alertRoutes(),
            ],
        });
        setTransport(ft);
        const res = await fetchCityForecast(TOKYO_CITY, { provider: 'noaa-nws' });
        check('Row 2 (/points 404 InvalidPoint): verdict out, fallback to Open-Meteo best_match',
            res.nwsPoint?.verdict === 'out'
            && res.data.meta.requestedProvider === 'noaa-nws'
            && res.data.meta.servedProvider === 'open-meteo'
            && res.data.meta.servedOmModel === 'best_match'
            && res.data.meta.providerFallback === true
            && res.data.meta.nwsOutOfCoverage === true
            && res.data.meta.attributionId === 'open-meteo-nws-fallback'
            && validateForecast(res.data).length === 0);
        check('Row 2 (/points 404 InvalidPoint): 1 /points, 0 gridpoint, 1 Open-Meteo best_match',
            ft.requestsTo('api.weather.gov/points/').length === 1
            && ft.requestsTo('api.weather.gov/gridpoints/').length === 0
            && ft.requestsTo('api.open-meteo.com/v1/forecast').length === 1
            && !ft.requestsTo('api.open-meteo.com/v1/forecast')[0].url.includes('models='));
    }

    // Row 3: non-InvalidPoint 404, 403, 429, 500, timeout, 200 without forecast URLs -> NO fallback
    const errorCases = [
        ['404 other problemType', { status: 404, body: BODY_404_OTHER }, 'transient', 404],
        ['403 Forbidden', { status: 403, body: BODY_403 }, 'transient', 403],
        ['429 Too Many Requests', { status: 429, body: BODY_429 }, 'rate-limited', 429],
        ['500 Internal Server Error', { status: 500, body: BODY_500 }, 'transient', 500],
        ['timeout', { error: 'timeout' }, 'transient', 0],
        ['200 without forecast URLs', { status: 200, body: BODY_NO_FORECAST }, 'unsupported-point', 200],
    ];
    for (const [label, routeSpec, expectedKind, expectedStatus] of errorCases) {
        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'api.weather.gov/points/', ...routeSpec },
                { match: 'api.open-meteo.com/v1/forecast', json: TOKYO_OM },
                ...alertRoutes(),
            ],
        });
        setTransport(ft);
        let err = null;
        try {
            await fetchCityForecast(SF_CITY, { provider: 'noaa-nws' });
        } catch (e) {
            err = e;
        }
        check(`Row 3 (/points ${label}): ProviderError(${expectedKind}), 0 Open-Meteo fallback`,
            err instanceof ProviderError
            && err.kind === expectedKind
            && err.status === expectedStatus
            && err.host === 'api.weather.gov'
            && ft.requestsTo('api.weather.gov/points/').length === 1
            && ft.requestsTo('api.weather.gov/gridpoints/').length === 0
            && ft.requestsTo('api.open-meteo.com').length === 0,
            `kind=${err?.kind} status=${err?.status} omReqs=${ft.requestsTo('api.open-meteo.com').length}`);
    }

    // Row 3g: /points 200 then gridpoint 500 -> transient, NO fallback
    {
        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'api.weather.gov/points/37.7749,-122.4194', json: SF_POINTS },
                { match: SF_POINTS.properties.forecastHourly, status: 500, body: BODY_GRID_500 },
                { match: SF_POINTS.properties.forecast, json: SF_DAILY },
                { match: 'api.open-meteo.com/v1/forecast', json: TOKYO_OM },
                ...alertRoutes(),
            ],
        });
        setTransport(ft);
        let err = null;
        try {
            await fetchCityForecast(SF_CITY, { provider: 'noaa-nws' });
        } catch (e) {
            err = e;
        }
        check('Row 3g (gridpoint 500 after /points 200): transient error, 0 Open-Meteo fallback',
            err instanceof ProviderError
            && err.kind === 'transient'
            && err.status === 500
            && ft.requestsTo('api.weather.gov/points/').length === 1
            && ft.requestsTo('api.open-meteo.com').length === 0);
    }

    // Row 4a: Cached `in` record skips /points (and skips /stations when stationId cached)
    {
        const cachedIn = {
            cityKey: '37775,-122419',
            verdict: 'in',
            forecastUrl: SF_POINTS.properties.forecast,
            forecastHourlyUrl: SF_POINTS.properties.forecastHourly,
            stationsUrl: SF_POINTS.properties.observationStations,
            stationId: 'SFOC1',
            timeZone: 'America/Los_Angeles',
            checkedAtWallMs: PINNED_MS - 3600e3,
        };
        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'api.weather.gov/points/', json: SF_POINTS },
                { match: SF_POINTS.properties.forecastHourly, json: SF_HOURLY },
                { match: SF_POINTS.properties.forecast, json: SF_DAILY },
                { match: SF_POINTS.properties.observationStations, json: SF_STATIONS },
                { match: 'api.weather.gov/stations/SFOC1/observations/latest', json: SF_OBS },
                ...alertRoutes(),
            ],
        });
        setTransport(ft);
        const res = await fetchCityForecast(SF_CITY, { provider: 'noaa-nws', nwsPoint: cachedIn });
        check('Row 4a (cached in): skips /points and /stations, succeeds cleanly',
            res.data.meta.servedProvider === 'noaa-nws'
            && ft.requestsTo('api.weather.gov/points/').length === 0
            && ft.requestsTo(u => u === SF_POINTS.properties.observationStations).length === 0
            && ft.requestsTo(u => u === SF_POINTS.properties.forecastHourly).length === 1
            && ft.requestsTo(u => u === SF_POINTS.properties.forecast).length === 1
            && ft.requestsTo('api.weather.gov/stations/SFOC1/observations/latest').length === 1);
    }

    // Row 4b: Cached `in` record whose gridpoint returns 404 drops record and re-probes /points ONCE
    {
        const staleIn = {
            cityKey: '37775,-122419',
            verdict: 'in',
            forecastUrl: 'https://api.weather.gov/gridpoints/MTR/1,1/forecast',
            forecastHourlyUrl: 'https://api.weather.gov/gridpoints/MTR/1,1/forecast/hourly',
            stationsUrl: 'https://api.weather.gov/gridpoints/MTR/1,1/stations',
            stationId: null,
            timeZone: 'America/Los_Angeles',
            checkedAtWallMs: PINNED_MS - 86400e3,
        };
        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'api.weather.gov/gridpoints/MTR/1,1/', status: 404, body: BODY_404_OTHER },
                { match: 'api.weather.gov/points/37.7749,-122.4194', json: SF_POINTS },
                { match: SF_POINTS.properties.forecastHourly, json: SF_HOURLY },
                { match: SF_POINTS.properties.forecast, json: SF_DAILY },
                { match: SF_POINTS.properties.observationStations, json: SF_STATIONS },
                { match: 'api.weather.gov/stations/SFOC1/observations/latest', json: SF_OBS },
                ...alertRoutes(),
            ],
        });
        setTransport(ft);
        const res = await fetchCityForecast(SF_CITY, { provider: 'noaa-nws', nwsPoint: staleIn });
        check('Row 4b (cached in + gridpoint 404): drops record, re-probes /points once, returns fresh record',
            res.data.meta.servedProvider === 'noaa-nws'
            && res.nwsPoint.forecastUrl === SF_POINTS.properties.forecast
            && ft.requestsTo('api.weather.gov/points/').length === 1
            && ft.requestsTo(SF_POINTS.properties.forecastHourly).length === 1
            && ft.requestsTo('api.open-meteo.com').length === 0);
    }

    // Row 4c: If fresh gridpoint after re-probe ALSO returns 404, does not loop (re-probes only once)
    {
        const staleIn = {
            cityKey: '37775,-122419',
            verdict: 'in',
            forecastUrl: 'https://api.weather.gov/gridpoints/MTR/1,1/forecast',
            forecastHourlyUrl: 'https://api.weather.gov/gridpoints/MTR/1,1/forecast/hourly',
            stationsUrl: null,
            stationId: null,
            timeZone: 'America/Los_Angeles',
            checkedAtWallMs: PINNED_MS - 86400e3,
        };
        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'api.weather.gov/gridpoints/', status: 404, body: BODY_404_OTHER },
                { match: 'api.weather.gov/points/37.7749,-122.4194', json: SF_POINTS },
                ...alertRoutes(),
            ],
        });
        setTransport(ft);
        let err = null;
        try {
            await fetchCityForecast(SF_CITY, { provider: 'noaa-nws', nwsPoint: staleIn });
        } catch (e) {
            err = e;
        }
        check('Row 4c (double gridpoint 404): re-probes /points at most once and throws transient',
            err instanceof ProviderError && err.kind === 'transient'
            && ft.requestsTo('api.weather.gov/points/').length === 1);
    }

    // Row 5: Cached `out` record makes ZERO NWS forecast requests and goes straight to Open-Meteo
    {
        const cachedOut = {
            cityKey: '35690,139692',
            verdict: 'out',
            forecastUrl: null,
            forecastHourlyUrl: null,
            stationsUrl: null,
            stationId: null,
            timeZone: '',
            checkedAtWallMs: PINNED_MS - 86400e3,
        };
        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'api.weather.gov/points/', status: 404, body: BODY_404_INVALID },
                { match: 'api.open-meteo.com/v1/forecast', json: TOKYO_OM },
                ...alertRoutes(),
            ],
        });
        setTransport(ft);
        const res = await fetchCityForecast(TOKYO_CITY, { provider: 'noaa-nws', nwsPoint: cachedOut });
        check('Row 5 (cached out): ZERO NWS forecast requests, Open-Meteo best_match directly',
            nwsForecastReqs(ft).length === 0
            && ft.requestsTo('api.open-meteo.com/v1/forecast').length === 1
            && res.nwsPoint?.verdict === 'out'
            && res.data.meta.providerFallback === true
            && res.data.meta.nwsOutOfCoverage === true
            && res.data.meta.attributionId === 'open-meteo-nws-fallback');
    }

    // Row 6: Observation failure (stations 500) is non-fatal
    {
        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'api.weather.gov/points/37.7749,-122.4194', json: SF_POINTS },
                { match: SF_POINTS.properties.forecastHourly, json: SF_HOURLY },
                { match: SF_POINTS.properties.forecast, json: SF_DAILY },
                { match: SF_POINTS.properties.observationStations, status: 500, body: BODY_500 },
                ...alertRoutes(),
            ],
        });
        setTransport(ft);
        const res = await fetchCityForecast(SF_CITY, { provider: 'noaa-nws' });
        check('Row 6 (observation failure): non-fatal, current falls back to hourly[0]',
            res.data.meta.servedProvider === 'noaa-nws'
            && res.data.current.observedAtUtcMs === null
            && res.data.current.temp === res.data.hourly.temp[0]
            && validateForecast(res.data).length === 0);
    }

    resetTransport();
    resetClock();
}

finish('NWS CLASSIFIER');
