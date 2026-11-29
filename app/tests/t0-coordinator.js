// t0-coordinator.js — Hermetic T0 suite for app/src/coordinator.js (design-doc.md §§4.7, 7.3).
// Includes the REGRESSION LOCK for failure-penalty pacing (12 cities with an
// unreachable provider settle within the breaker bound and with <= 2 forecast
// requests), plus HTTP-status non-breaker behavior, warm hydration with held
// transport (0 resolved responses), cycle ordering (My Location -> active ->
// saved) and stagger-only-after-fetch, generation drop on invalidateAll and
// removed city, NWS out-of-coverage point reuse (0 /points calls on cycle 2),
// timezone persisted once, exponential retry backoff, and cities-changed GC.

import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import { section, check, finish } from './lib/harness.js';
import { TestClock } from './lib/fake-clock.js';
import { FixtureTransport, defaultFixtureRoutes } from './lib/fixture-transport.js';
import { setClock, resetClock, clock } from '../src/clock.js';
import {
    setTransport, resetTransport, TransportError, HttpError,
    HTTP_TIMEOUT_SEC, httpGetJson, hostOf,
} from '../src/http.js';
import { Bus } from '../src/bus.js';
import { Config, cityKey } from '../src/store.js';
import { MY_LOCATION_ID } from '../src/location.js';
import { ProviderError } from '../src/providers/contract.js';
import { fetchCityForecast, classifyNwsPointsFailure } from '../src/providers/index.js';
import { openMeteoAdapter } from '../src/providers/open-meteo.js';
import { CacheStore } from '../src/cache.js';
import {
    Forecasts,
    STAGGER_MS,
    BREAKER_THRESHOLD,
    RETRY_BASE_MS,
} from '../src/coordinator.js';

const HERE = GLib.filename_from_uri(import.meta.url)[0].replace(/[^/]+$/, '');
const FIXTURES_DIR = `${HERE}fixtures/default`;
const MANIFEST = JSON.parse(
    new TextDecoder().decode(GLib.file_get_contents(`${FIXTURES_DIR}/MANIFEST.json`)[1]));

const dec = new TextDecoder();

function readFixtureJson(name) {
    const [ok, bytes] = GLib.file_get_contents(`${FIXTURES_DIR}/${name}`);
    if (!ok) throw new Error(`Failed to read fixture ${name}`);
    return JSON.parse(dec.decode(bytes));
}

function rmrf(path) {
    const f = Gio.File.new_for_path(path);
    if (!f.query_exists(null)) return;
    const info = f.query_info('standard::type', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    if (info.get_file_type() === Gio.FileType.DIRECTORY) {
        const en = f.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        let child;
        while ((child = en.next_file(null)) !== null)
            rmrf(GLib.build_filenamev([path, child.get_name()]));
        en.close(null);
    }
    f.delete(null);
}

const rootTmp = GLib.dir_make_tmp('wg-t0-coord-XXXXXX');
GLib.setenv('XDG_CONFIG_HOME', GLib.build_filenamev([rootTmp, 'xdg-cfg']), true);
GLib.setenv('XDG_CACHE_HOME', GLib.build_filenamev([rootTmp, 'xdg-cache']), true);

let subIdx = 0;
function mkTempDir(label) {
    const d = GLib.build_filenamev([rootTmp, `${++subIdx}-${label}`]);
    GLib.mkdir_with_parents(d, 0o700);
    return d;
}

function make12Cities() {
    return Array.from({ length: 12 }, (_, i) => ({
        id: `city-${i + 1}`,
        name: `City ${i + 1}`,
        admin1: '',
        country: 'Test',
        countryCode: 'US',
        latitude: 10 + i * 2,
        longitude: 20 + i * 2,
        timezone: 'UTC',
    }));
}

function makeConfigFile(dir, cfgObj) {
    const p = GLib.build_filenamev([dir, 'config.json']);
    const f = Gio.File.new_for_path(p);
    f.replace_contents(new TextEncoder().encode(JSON.stringify(cfgObj)), null, false,
        Gio.FileCreateFlags.NONE, null);
    return p;
}

const rawTokyo = readFixtureJson('tokyo.json');
const rawSf = readFixtureJson('san-francisco.json');
const rawLondon = readFixtureJson('london.json');
const rawBengaluru = readFixtureJson('bengaluru.json');

try {
    // -----------------------------------------------------------------------
    section('REGRESSION LOCK: 12 cities unreachable provider settles within breaker bound (<= 2 requests)');

    {
        const t0 = MANIFEST.pinnedNowMs;
        const tc = new TestClock(t0, { timers: 'virtual' });
        setClock(tc);

        // Simulate realistic 15 s HTTP timeouts on every forecast request via TestClock.
        const forecastRequests = [];
        const timeoutTransport = {
            send({ url }) {
                if (url.includes('api.open-meteo.com/v1/forecast')) {
                    forecastRequests.push({ url, startedAtMs: tc.now() });
                    return new Promise((_resolve, reject) => {
                        clock.setTimeout(HTTP_TIMEOUT_SEC * 1000, () => {
                            reject(new TransportError('timeout', url));
                        });
                    });
                }
                return Promise.reject(new TransportError('network', url));
            },
        };
        setTransport(timeoutTransport);

        const dir = mkTempDir('lock-12-timeout');
        const cities = make12Cities();
        const bus = new Bus();
        bus.config = new Config(bus, {
            path: makeConfigFile(dir, { version: 2, cities, activeCityId: cities[0].id }),
            now: () => tc.now(),
        });
        bus.cache = new CacheStore({ path: GLib.build_filenamev([dir, 'cache.json']) });

        // Pre-hydrate city-1 and city-7 from cache so we verify stale degradation too!
        const seedCity = (city, raw) => {
            const data = openMeteoAdapter.parse(raw, {
                latitude: city.latitude, longitude: city.longitude,
                tz: { iana: 'UTC', source: 'config' }, nowMs: t0 - 3600_000,
            });
            bus.cache.put(city.id, {
                requestedProvider: 'open-meteo',
                requestedOmModel: 'best_match',
                servedProvider: 'open-meteo',
                servedOmModel: 'best_match',
                providerFallback: false,
                modelFallback: false,
                nwsOutOfCoverage: false,
                cityKey: cityKey(city.latitude, city.longitude),
                fetchedAtWallMs: t0 - 3600_000,
                data,
            });
        };
        seedCity(cities[0], rawTokyo);
        seedCity(cities[6], rawLondon);
        bus.cache.flushSync();

        const coord = new Forecasts(bus);
        const hydrated = coord.hydrateFromCache();
        check('pre-hydrated 2 of 12 cities before offline outage', hydrated === 2);

        const failedEvents = [];
        bus.on('forecast-failed', (id, err) => failedEvents.push({ id, err, atMs: tc.now() }));

        // Worst-case breaker bound: 2 * 15 s timeout + 1 * 600 ms stagger = 30,600 ms.
        const BREAKER_BOUND_MS = BREAKER_THRESHOLD * HTTP_TIMEOUT_SEC * 1000 + STAGGER_MS;
        let settled = false;
        const kickP = coord.kick(cities[0].id).then(() => { settled = true; });

        await tc.advanceAsync(BREAKER_BOUND_MS);
        await kickP;
        await coord.settled();

        const allErrored = cities.every(c => {
            const st = coord.getState(c.id);
            return st.error !== null && st.fetching === false;
        });
        const breakerErr = coord.getState(cities[1].id).error;
        const shortCircuitedSameErr = cities.slice(2).every(c => coord.getState(c.id).error === breakerErr);
        const staleKeptData = coord.getState(cities[0].id).data !== null
            && coord.getState(cities[0].id).at === t0 - 3600_000
            && coord.getState(cities[6].id).data !== null
            && coord.getState(cities[6].id).at === t0 - 3600_000;
        const coldNoData = cities
            .filter(c => c.id !== cities[0].id && c.id !== cities[6].id)
            .every(c => coord.getState(c.id).data === null);

        check('LOCK: 12 cities settle within 2x15s + 1 stagger breaker bound (30,600 ms)',
            settled && tc.now() - t0 <= BREAKER_BOUND_MS,
            `settled=${settled} elapsed=${tc.now() - t0}ms`);
        check('LOCK: unreachable provider issues at most 2 forecast requests across 12 cities',
            forecastRequests.length <= BREAKER_THRESHOLD && forecastRequests.length === 2,
            `requests=${forecastRequests.length}`);
        check('LOCK: all 12 cities reach error/stale state with identical breaker error on short-circuited cities',
            allErrored && shortCircuitedSameErr && failedEvents.length === 12,
            `allErrored=${allErrored} sameErr=${shortCircuitedSameErr} events=${failedEvents.length}`);
        check('LOCK: hydrated cities degrade to stale keeping original data and timestamp; cold cities stay null',
            staleKeptData && coldNoData);

        coord.destroy();
        tc.clearAll();
        resetTransport();
        resetClock();
    }

    // Immediate network error variant on FixtureTransport
    {
        const t0 = MANIFEST.pinnedNowMs;
        const tc = new TestClock(t0, { timers: 'virtual' });
        setClock(tc);

        const ft = new FixtureTransport({
            clock: tc,
            routes: [{ match: 'api.open-meteo.com/v1/forecast', error: 'network' }],
        });
        setTransport(ft);

        const dir = mkTempDir('lock-12-network');
        const cities = make12Cities();
        const bus = new Bus();
        bus.config = new Config(bus, {
            path: makeConfigFile(dir, { version: 2, cities, activeCityId: cities[0].id }),
            now: () => tc.now(),
        });
        const coord = new Forecasts(bus);

        const kickP = coord.kick(cities[0].id);
        await tc.advanceAsync(STAGGER_MS + 100);
        await kickP;

        const omCalls = ft.requestsTo('api.open-meteo.com/v1/forecast');
        check('FixtureTransport immediate network error on 12 cities trips breaker at 2 requests in 600 ms',
            omCalls.length === 2
            && cities.every(c => coord.getState(c.id).error instanceof ProviderError),
            `calls=${omCalls.length}`);

        coord.destroy();
        tc.clearAll();
        resetTransport();
        resetClock();
    }

    // -----------------------------------------------------------------------
    section('HTTP-status failures do not open the breaker');

    {
        const t0 = MANIFEST.pinnedNowMs;
        const tc = new TestClock(t0, { timers: 'virtual' });
        setClock(tc);

        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'api.open-meteo.com/v1/forecast', status: 500, body: 'err500', times: 1 },
                { match: 'api.open-meteo.com/v1/forecast', status: 503, body: 'err503', times: 1 },
                { match: 'api.open-meteo.com/v1/forecast', status: 429, body: 'err429', times: 1 },
                { match: 'api.open-meteo.com/v1/forecast', status: 403, body: 'err403', times: 1 },
                { match: 'api.open-meteo.com/v1/forecast', json: rawBengaluru },
                ...defaultFixtureRoutes(),
            ],
        });
        setTransport(ft);

        const dir = mkTempDir('http-no-breaker');
        const cities = make12Cities().slice(0, 5);
        const bus = new Bus();
        bus.config = new Config(bus, {
            path: makeConfigFile(dir, { version: 2, cities, activeCityId: cities[0].id }),
            now: () => tc.now(),
        });
        const coord = new Forecasts(bus);

        const kickP = coord.kick();
        await tc.advanceAsync(10_000);
        await kickP;

        const omCalls = ft.requestsTo('api.open-meteo.com/v1/forecast');
        check('4 consecutive HTTP failures (500/503/429/403) do NOT trip breaker; 5th city succeeds',
            omCalls.length === 5
            && coord.getState(cities[0].id).error?.status === 500
            && coord.getState(cities[2].id).error?.kind === 'rate-limited'
            && coord.getState(cities[4].id).data !== null
            && coord.getState(cities[4].id).error === null,
            `calls=${omCalls.length} c5data=${Boolean(coord.getState(cities[4].id).data)}`);

        // Interleaved: TransportError -> HTTP 500 -> TransportError -> 200 OK
        // HTTP 500 resets consecutive transport failure count so breaker stays closed!
        const ft2 = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'api.open-meteo.com/v1/forecast', error: 'network', times: 1 },
                { match: 'api.open-meteo.com/v1/forecast', status: 500, body: 'err500', times: 1 },
                { match: 'api.open-meteo.com/v1/forecast', error: 'timeout', times: 1 },
                { match: 'api.open-meteo.com/v1/forecast', json: rawTokyo },
                ...defaultFixtureRoutes(),
            ],
        });
        setTransport(ft2);
        const kickP2 = coord.kick(null, true);
        await tc.advanceAsync(10_000);
        await kickP2;
        const omCalls2 = ft2.requestsTo('api.open-meteo.com/v1/forecast');
        check('HTTP status error resets consecutive transport failure streak',
            omCalls2.length === 5 && coord.getState(cities[3].id).data !== null,
            `calls=${omCalls2.length}`);

        coord.destroy();
        tc.clearAll();
        resetTransport();
        resetClock();
    }

    // -----------------------------------------------------------------------
    section('Warm hydration with held transport: data present with 0 resolved responses');

    {
        const t0 = MANIFEST.pinnedNowMs;
        const tc = new TestClock(t0, { timers: 'virtual' });
        setClock(tc);

        const dir = mkTempDir('warm-held');
        const cachePath = GLib.build_filenamev([dir, 'cache.json']);

        // Seed cache.json on disk from a prior session 10 min ago
        const seedCache = new CacheStore({ path: cachePath });
        const sfCity = {
            id: 'sf', name: 'San Francisco', admin1: 'California', country: 'US',
            countryCode: 'US', latitude: 37.7749, longitude: -122.4194, timezone: 'America/Los_Angeles',
        };
        const tokyoCity = {
            id: 'tokyo', name: 'Tokyo', admin1: 'Tokyo', country: 'JP',
            countryCode: 'JP', latitude: 35.6895, longitude: 139.6917, timezone: 'Asia/Tokyo',
        };
        const sfOldData = openMeteoAdapter.parse(rawSf, {
            latitude: sfCity.latitude, longitude: sfCity.longitude,
            tz: { iana: sfCity.timezone, source: 'config' }, nowMs: t0 - 600_000,
        });
        const tokyoOldData = openMeteoAdapter.parse(rawTokyo, {
            latitude: tokyoCity.latitude, longitude: tokyoCity.longitude,
            tz: { iana: tokyoCity.timezone, source: 'config' }, nowMs: t0 - 600_000,
        });
        seedCache.put(sfCity.id, {
            requestedProvider: 'open-meteo', requestedOmModel: 'best_match',
            servedProvider: 'open-meteo', servedOmModel: 'best_match',
            providerFallback: false, modelFallback: false, nwsOutOfCoverage: false,
            cityKey: cityKey(sfCity.latitude, sfCity.longitude),
            fetchedAtWallMs: t0 - 600_000,
            data: sfOldData,
        });
        seedCache.put(tokyoCity.id, {
            requestedProvider: 'open-meteo', requestedOmModel: 'best_match',
            servedProvider: 'open-meteo', servedOmModel: 'best_match',
            providerFallback: false, modelFallback: false, nwsOutOfCoverage: false,
            cityKey: cityKey(tokyoCity.latitude, tokyoCity.longitude),
            fetchedAtWallMs: t0 - 600_000,
            data: tokyoOldData,
        });
        seedCache.flushSync();

        // Boot fresh session with held transport
        const ft = new FixtureTransport({ routes: defaultFixtureRoutes({ hold: true }), clock: tc });
        setTransport(ft);

        const bus = new Bus();
        bus.config = new Config(bus, {
            path: makeConfigFile(dir, {
                version: 2, cities: [sfCity, tokyoCity], activeCityId: sfCity.id,
            }),
            now: () => tc.now(),
        });
        bus.cache = new CacheStore({ path: cachePath });
        bus.cache.load();

        const hydrateEvents = [];
        bus.on('forecast-updated', () => hydrateEvents.push('updated'));
        bus.on('forecast-status', () => hydrateEvents.push('status'));
        bus.on('forecast-failed', () => hydrateEvents.push('failed'));

        const coord = new Forecasts(bus);
        const count = coord.hydrateFromCache();

        check('hydrateFromCache hydrates all usable cities with source:cache and emits 0 events',
            count === 2
            && hydrateEvents.length === 0
            && coord.getState('sf').source === 'cache'
            && coord.getState('sf').data !== null
            && coord.getState('sf').at === t0 - 600_000
            && coord.getState('tokyo').source === 'cache');

        // Start background refresh with ALL transport responses held indefinitely
        const kickP = coord.kick('sf');
        await tc.advanceAsync(50);

        check('held transport + hydrated cache gives data with 0 resolved responses',
            ft.resolvedCount() === 0
            && ft.heldCount() >= 1
            && coord.getState('sf').data !== null
            && coord.getState('sf').source === 'cache'
            && coord.isFetching('sf') === true,
            `resolved=${ft.resolvedCount()} held=${ft.heldCount()}`);

        // Release held responses and verify upgrade to source:network
        ft.release();
        await tc.advanceAsync(50);
        // Release alert requests that started after forecast resolved
        ft.release();
        await tc.advanceAsync(2000);
        await kickP;

        check('after releasing held transport, active city upgrades to source:network',
            coord.getState('sf').source === 'network'
            && coord.getState('sf').at === t0
            && coord.isFetching('sf') === false);

        coord.destroy();
        tc.clearAll();
        resetTransport();
        resetClock();
    }

    // -----------------------------------------------------------------------
    section('Cycle order (My Location -> active -> saved) & stagger only after fetched cities');

    {
        const t0 = MANIFEST.pinnedNowMs;
        const tc = new TestClock(t0, { timers: 'virtual' });
        setClock(tc);

        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'api.open-meteo.com/v1/forecast', json: rawLondon },
                ...defaultFixtureRoutes(),
            ],
        });
        setTransport(ft);

        const dir = mkTempDir('order-stagger');
        const c1 = { id: 'c1', name: 'One', latitude: 11, longitude: 11, timezone: 'UTC', countryCode: '' };
        const c2 = { id: 'c2', name: 'Two', latitude: 22, longitude: 22, timezone: 'UTC', countryCode: '' };
        const c3 = { id: 'c3', name: 'Three', latitude: 33, longitude: 33, timezone: 'UTC', countryCode: '' };
        const c4 = { id: 'c4', name: 'Four', latitude: 44, longitude: 44, timezone: 'UTC', countryCode: '' };
        const meCity = {
            id: MY_LOCATION_ID, pinned: true, name: 'My Place',
            latitude: 55, longitude: 55, timezone: 'UTC', countryCode: '',
        };

        const bus = new Bus();
        bus.config = new Config(bus, {
            path: makeConfigFile(dir, {
                version: 2, cities: [c1, c2, c3, c4], activeCityId: 'c3', autoLocation: true,
            }),
            now: () => tc.now(),
        });
        bus.location = { city: () => meCity };
        bus.cache = new CacheStore({ path: GLib.build_filenamev([dir, 'cache.json']) });

        const coord = new Forecasts(bus);
        const kickP = coord.kick();
        await tc.advanceAsync(5000);
        await kickP;

        const omReqs = ft.requestsTo('api.open-meteo.com/v1/forecast');
        const lats = omReqs.map(r => /latitude=(\d+)/.exec(r.url)?.[1]);
        const deltas = [];
        for (let i = 1; i < omReqs.length; i++)
            deltas.push(omReqs[i].startedAtMs - omReqs[i - 1].startedAtMs);

        check('cycle fetches in order My Location (@me), active city (c3), then saved order (c1, c2, c4)',
            lats.join(',') === '55,33,11,22,44',
            `order=${lats.join(',')}`);
        check('stagger is exactly 600 ms between fetched cities',
            deltas.length === 4 && deltas.every(d => d === STAGGER_MS),
            `deltas=${deltas.join(',')}`);

        // Second non-forced kick while all 5 cities are fresh: 0 requests and 0 ms sleep!
        ft.resetLog();
        const beforeFreshMs = tc.now();
        await coord.kick();
        check('fresh cities issue 0 requests and incur 0 ms stagger sleep',
            ft.requestsTo('api.open-meteo.com/v1/forecast').length === 0
            && tc.now() === beforeFreshMs);

        coord.destroy();
        tc.clearAll();
        resetTransport();
        resetClock();
    }

    // -----------------------------------------------------------------------
    section('Generation counter: stale result dropped after invalidateAll() & removed city');

    {
        const t0 = MANIFEST.pinnedNowMs;
        const tc = new TestClock(t0, { timers: 'virtual' });
        setClock(tc);

        const dir = mkTempDir('generation-drop');
        const tokyoCity = {
            id: 'tokyo', name: 'Tokyo', latitude: 35.6895, longitude: 139.6917, timezone: 'Asia/Tokyo', countryCode: 'JP',
        };

        const oldRaw = JSON.parse(JSON.stringify(rawTokyo));
        oldRaw.current.temperature_2m = 11.1;
        const newRaw = JSON.parse(JSON.stringify(rawTokyo));
        newRaw.current.temperature_2m = 29.9;
        const metTokyoRaw = JSON.parse(
            dec.decode(GLib.file_get_contents(`${HERE}fixtures/providers/met-norway/tokyo.json`)[1]));
        metTokyoRaw.properties.timeseries[0].data.instant.details.air_temperature = 29.9;

        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                // 1st request (gen 1, open-meteo) is HELD with temp 11.1
                { match: 'api.open-meteo.com/v1/forecast', json: oldRaw, hold: true, times: 1 },
                // 2nd request (gen 2 after provider switch to met-norway) resolves immediately with 29.9 C
                { match: 'api.met.no/weatherapi/locationforecast', json: metTokyoRaw },
                // Subsequent open-meteo requests (after switching back / changing omModel) resolve with 29.9 C
                { match: 'api.open-meteo.com/v1/forecast', json: newRaw },
                ...defaultFixtureRoutes(),
            ],
        });
        setTransport(ft);

        const bus = new Bus();
        bus.config = new Config(bus, {
            path: makeConfigFile(dir, {
                version: 2, cities: [tokyoCity], activeCityId: 'tokyo',
            }),
            now: () => tc.now(),
        });
        bus.cache = new CacheStore({ path: GLib.build_filenamev([dir, 'cache.json']) });

        const coord = new Forecasts(bus);
        const updates = [];
        bus.on('forecast-updated', (id, data) => updates.push({ id, temp: data.current.temp }));

        // Start gen 1 (suspends on held request)
        const gen1P = coord.kick('tokyo');
        await tc.advanceAsync(50);
        check('gen 1 request is held in flight', ft.heldCount() === 1);

        // Provider switch triggers config-changed -> invalidateAll() -> gen 2 (met-norway)!
        bus.config.set('provider', 'met-norway');
        await tc.advanceAsync(200);
        await coord.settled();

        check('gen 2 completed immediately with new data (29.9 C) while gen 1 is still held',
            coord.getState('tokyo').data?.current?.temp === 29.9
            && coord.getState('tokyo').data?.meta?.servedProvider === 'met-norway'
            && ft.heldCount() === 1,
            `temp=${coord.getState('tokyo').data?.current?.temp} provider=${coord.getState('tokyo').data?.meta?.servedProvider} held=${ft.heldCount()}`);

        // Now release gen 1's stale Open-Meteo response -> MUST BE DROPPED!
        ft.release();
        await gen1P;
        await tc.advanceAsync(50);

        check('late gen 1 result after invalidateAll() is dropped (does not overwrite state or cache or emit)',
            coord.getState('tokyo').data?.current?.temp === 29.9
            && coord.getState('tokyo').data?.meta?.servedProvider === 'met-norway'
            && bus.cache.get('tokyo')?.data?.current?.temp === 29.9
            && updates.length === 1 && updates[0].temp === 29.9,
            JSON.stringify({ stateTemp: coord.getState('tokyo').data?.current?.temp, updates }));

        // Switch back to open-meteo and verify omModel change triggers invalidateAll() & refetches
        bus.config.set('provider', 'open-meteo');
        await tc.advanceAsync(200);
        await coord.settled();
        const updatesBeforeModel = updates.length;
        bus.config.set('omModel', 'ecmwf_ifs');
        await tc.advanceAsync(200);
        await coord.settled();
        check('omModel change triggers invalidateAll() and refetches',
            updates.length === updatesBeforeModel + 1
            && ft.requestsTo('models=ecmwf_ifs').length >= 1,
            `updates=${updates.length}/${updatesBeforeModel + 1} modelReqs=${ft.requestsTo('models=ecmwf_ifs').length}`);

        // Removed city mid-fetch: result must be dropped!
        const sfCity = {
            id: 'sf', name: 'San Francisco', latitude: 37.7749, longitude: -122.4194,
            timezone: 'America/Los_Angeles', countryCode: 'US',
        };
        const added = bus.config.addCity(sfCity);
        const ftRemoved = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'api.open-meteo.com/v1/forecast', json: rawSf, hold: true, times: 1 },
                ...defaultFixtureRoutes(),
            ],
        });
        setTransport(ftRemoved);

        const removedUpdates = [];
        bus.on('forecast-updated', id => { if (id === added.id) removedUpdates.push(id); });

        const rmKickP = coord.kick(added.id, true);
        await tc.advanceAsync(50);
        bus.config.removeCity(added.id); // removed mid-fetch!
        ftRemoved.release();
        await tc.advanceAsync(1000);
        await rmKickP;

        check('result for city removed mid-fetch is dropped from state, cache, and events',
            removedUpdates.length === 0
            && coord.getState(added.id).data === null
            && bus.cache.get(added.id) === null);

        coord.destroy();
        tc.clearAll();
        resetTransport();
        resetClock();
    }

    // -----------------------------------------------------------------------
    section('NWS out-of-coverage point reuse: zero /points calls on second cycle');

    {
        const t0 = MANIFEST.pinnedNowMs;
        const tc = new TestClock(t0, { timers: 'virtual' });
        setClock(tc);

        const invalidPointBody = JSON.stringify({
            type: 'https://api.weather.gov/problems/InvalidPoint',
            title: 'Data Unavailable For Requested Point',
            status: 404,
        });
        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                {
                    match: 'api.weather.gov/points/',
                    status: 404,
                    body: invalidPointBody,
                    headers: { 'Content-Type': 'application/problem+json' },
                },
                ...defaultFixtureRoutes(),
            ],
        });
        setTransport(ft);

        // NWS-contract fetcher implementing §4.6 /points -> InvalidPoint fallback
        // over S1 FixtureTransport so coordinator's nwsPoint pass/store seam is verified end-to-end.
        const nwsContractFetcher = async (city, { provider, omModel, nwsPoint }) => {
            if (provider !== 'noaa-nws')
                return fetchCityForecast(city, { provider, omModel, nwsPoint });

            let pointRec = nwsPoint;
            if (!pointRec) {
                const url = `https://api.weather.gov/points/${city.latitude.toFixed(4)},${city.longitude.toFixed(4)}`;
                try {
                    await httpGetJson(url);
                } catch (e) {
                    if (classifyNwsPointsFailure(e) === 'out-of-coverage') {
                        pointRec = {
                            cityKey: cityKey(city.latitude, city.longitude),
                            verdict: 'out',
                            checkedAtWallMs: clock.now(),
                        };
                    } else {
                        throw new ProviderError('transient', {
                            provider: 'noaa-nws', host: hostOf(url),
                            status: e instanceof HttpError ? e.status : 0, cause: e,
                        });
                    }
                }
            }

            if (pointRec?.verdict === 'out') {
                const res = await fetchCityForecast(city, { provider: 'open-meteo', omModel: 'best_match' });
                return {
                    data: {
                        ...res.data,
                        meta: {
                            ...res.data.meta,
                            requestedProvider: 'noaa-nws',
                            requestedOmModel: null,
                            servedProvider: 'open-meteo',
                            servedOmModel: 'best_match',
                            providerFallback: true,
                            nwsOutOfCoverage: true,
                            attributionId: 'open-meteo-nws-fallback',
                        },
                    },
                    nwsPoint: pointRec,
                    timezone: res.timezone,
                };
            }
            return fetchCityForecast(city, { provider, omModel, nwsPoint: pointRec });
        };

        const dir = mkTempDir('nws-out-of-cov');
        const cachePath = GLib.build_filenamev([dir, 'cache.json']);
        const tokyoCity = {
            id: 'tokyo', name: 'Tokyo', latitude: 35.6895, longitude: 139.6917,
            timezone: 'Asia/Tokyo', countryCode: 'JP',
        };
        const cfgPath = makeConfigFile(dir, {
            version: 2, provider: 'noaa-nws', cities: [tokyoCity], activeCityId: 'tokyo',
        });

        const bus1 = new Bus();
        bus1.config = new Config(bus1, { path: cfgPath, now: () => tc.now() });
        bus1.cache = new CacheStore({ path: cachePath });
        const coord1 = new Forecasts(bus1, { fetcher: nwsContractFetcher });

        // Cycle 1: probes /points once, caches verdict:'out' and NWS-fallback forecast entry
        await coord1.kick('tokyo');
        bus1.cache.flushSync();

        const pointsAfterCycle1 = ft.requestsTo('api.weather.gov/points/').length;
        const cachedEntry = bus1.cache.get('tokyo');
        const cachedPoint = bus1.cache.getNwsPoint('tokyo');
        check('cycle 1 probes /points once and persists out verdict + NWS-fallback metadata',
            pointsAfterCycle1 === 1
            && cachedPoint?.verdict === 'out'
            && cachedEntry?.requestedProvider === 'noaa-nws'
            && cachedEntry?.servedProvider === 'open-meteo'
            && cachedEntry?.providerFallback === true
            && cachedEntry?.nwsOutOfCoverage === true,
            `points=${pointsAfterCycle1} verdict=${cachedPoint?.verdict}`);

        coord1.destroy();

        // Advance 50 hours (past 48 h forecast cache TTL, well within 30 d NWS 'out' TTL)
        // and boot a fresh session from disk!
        tc.advance(50 * 3600e3);
        const bus2 = new Bus();
        bus2.config = new Config(bus2, { path: cfgPath, now: () => tc.now() });
        bus2.cache = new CacheStore({ path: cachePath });
        bus2.cache.load();
        const coord2 = new Forecasts(bus2, { fetcher: nwsContractFetcher });

        check('after 50 h restart, forecast cache misses while NWS out-of-coverage point survives',
            coord2.hydrateFromCache() === 0
            && bus2.cache.getNwsPoint('tokyo')?.verdict === 'out');

        // Cycle 2: must issue ZERO new /points calls!
        await coord2.kick('tokyo');
        const pointsAfterCycle2 = ft.requestsTo('api.weather.gov/points/').length;
        check('out-of-coverage city issues zero /points calls on the second cycle',
            pointsAfterCycle2 === 1
            && coord2.getState('tokyo').data !== null
            && coord2.getState('tokyo').error === null,
            `totalPointsCalls=${pointsAfterCycle2}`);

        // Cached 'in' NWS point record: HTTP 500 keeps it, gridpoint 404 drops it
        const sfInCity = {
            id: 'sf-in', name: 'San Francisco', latitude: 37.7749, longitude: -122.4194,
            timezone: 'America/Los_Angeles', countryCode: 'US',
        };
        const sfPoint = {
            cityKey: cityKey(sfInCity.latitude, sfInCity.longitude),
            verdict: 'in',
            forecastUrl: 'https://api.weather.gov/gridpoints/MTR/85,105/forecast',
            forecastHourlyUrl: 'https://api.weather.gov/gridpoints/MTR/85,105/forecast/hourly',
            stationsUrl: 'https://api.weather.gov/gridpoints/MTR/85,105/stations',
            stationId: 'KSFO',
            timeZone: 'America/Los_Angeles',
            checkedAtWallMs: tc.now(),
        };
        const dirIn = mkTempDir('nws-in-404');
        const busIn = new Bus();
        busIn.config = new Config(busIn, {
            path: makeConfigFile(dirIn, {
                version: 2, provider: 'noaa-nws', cities: [sfInCity], activeCityId: 'sf-in',
            }),
            now: () => tc.now(),
        });
        busIn.cache = new CacheStore({ path: GLib.build_filenamev([dirIn, 'cache.json']) });
        busIn.cache.setNwsPoint('sf-in', sfPoint);

        let nextErrStatus = 500;
        const coordIn = new Forecasts(busIn, {
            fetcher: async () => {
                throw new ProviderError('transient', {
                    provider: 'noaa-nws', host: 'api.weather.gov', status: nextErrStatus,
                });
            },
        });
        await coordIn.kick('sf-in', true);
        check('gridpoint 500 keeps cached NWS in-point record',
            busIn.cache.getNwsPoint('sf-in')?.verdict === 'in');
        nextErrStatus = 404;
        await coordIn.kick('sf-in', true);
        check('gridpoint 404 drops cached NWS in-point record',
            busIn.cache.getNwsPoint('sf-in') === null);

        coordIn.destroy();
        coord2.destroy();
        tc.clearAll();
        resetTransport();
        resetClock();
    }

    // -----------------------------------------------------------------------
    section('Timezone persisted once, retry backoff doubling, and cities-changed GC');

    {
        const t0 = MANIFEST.pinnedNowMs;
        const tc = new TestClock(t0, { timers: 'virtual' });
        setClock(tc);

        const ft = new FixtureTransport({ routes: defaultFixtureRoutes(), clock: tc });
        setTransport(ft);

        const dir = mkTempDir('zone-backoff-gc');
        const tokyoNoZone = {
            id: 'tokyo', name: 'Tokyo', latitude: 35.6895, longitude: 139.6917,
            timezone: '', countryCode: 'JP',
        };
        const sfCity = {
            id: 'sf', name: 'San Francisco', latitude: 37.7749, longitude: -122.4194,
            timezone: 'America/Los_Angeles', countryCode: 'US',
        };

        const bus = new Bus();
        bus.config = new Config(bus, {
            path: makeConfigFile(dir, {
                version: 2, refreshMinutes: 5, cities: [tokyoNoZone, sfCity], activeCityId: 'tokyo',
            }),
            now: () => tc.now(),
        });
        bus.cache = new CacheStore({ path: GLib.build_filenamev([dir, 'cache.json']) });

        const tzEvents = [];
        bus.on('cities-changed', d => { if (d?.timezone) tzEvents.push(d.timezone); });

        const coord = new Forecasts(bus);
        const p1 = coord.kick('tokyo');
        await tc.advanceAsync(2000);
        await p1;

        check('returned timezone persisted to config when city had none',
            bus.config.cityById('tokyo').timezone === 'Asia/Tokyo' && tzEvents.length === 1,
            `tz=${bus.config.cityById('tokyo')?.timezone} events=${tzEvents.length}`);

        // Second forced cycle: city already has timezone -> NOT persisted again!
        const p2 = coord.kick('tokyo', true);
        await tc.advanceAsync(2000);
        await p2;
        check('zone persisted once (zero redundant setCityTimezone calls on subsequent cycles)',
            tzEvents.length === 1, `events=${tzEvents.length}`);

        // cities-changed -> cache.gc removes deleted city from cache immediately
        check('both cities present in cache before removal',
            bus.cache.get('tokyo') !== null && bus.cache.get('sf') !== null);
        bus.config.removeCity('sf');
        check('cities-changed removes deleted city from cache via cache.gc',
            bus.cache.get('sf') === null && bus.cache.get('tokyo') !== null);

        // Backoff re-kick timer: 60 s -> 120 s -> 240 s -> capped at 300 s (5 min refreshMinutes), cleared on success
        bus.cache.flushSync(); // drain cache debounce timer so pendingTimers tracks coordinator only
        const failFt = new FixtureTransport({
            clock: tc,
            routes: [{ match: 'api.open-meteo.com/v1/forecast', error: 'network' }],
        });
        setTransport(failFt);

        await coord.kick('tokyo', true);
        check('after failure, exactly 1 backoff retry timer is armed',
            tc.pendingTimers() === 1 && failFt.requestsTo('api.open-meteo.com/v1/forecast').length === 1);

        // 59,999 ms: not yet fired
        await tc.advanceAsync(RETRY_BASE_MS - 1);
        check('backoff does not fire before 60 s',
            failFt.requestsTo('api.open-meteo.com/v1/forecast').length === 1);

        // +1 ms (60 s total): fires 2nd attempt
        await tc.advanceAsync(1);
        check('1st backoff retry fires at 60 s',
            failFt.requestsTo('api.open-meteo.com/v1/forecast').length === 2);

        // 2nd backoff should be 120 s: not at 60 s, fires at 120 s
        await tc.advanceAsync(119_999);
        const before120 = failFt.requestsTo('api.open-meteo.com/v1/forecast').length;
        await tc.advanceAsync(1);
        check('2nd backoff retry doubles to 120 s',
            before120 === 2 && failFt.requestsTo('api.open-meteo.com/v1/forecast').length === 3);

        // 3rd backoff: 240 s
        await tc.advanceAsync(239_999);
        const before240 = failFt.requestsTo('api.open-meteo.com/v1/forecast').length;
        await tc.advanceAsync(1);
        check('3rd backoff retry doubles to 240 s',
            before240 === 3 && failFt.requestsTo('api.open-meteo.com/v1/forecast').length === 4);

        // 4th backoff: capped at 300 s (5 min refreshMinutes), NOT 480 s!
        // Switch transport back to healthy right before it fires to confirm clearing on success.
        const okFt = new FixtureTransport({ routes: defaultFixtureRoutes(), clock: tc });
        setTransport(okFt);
        await tc.advanceAsync(299_999);
        const beforeCap = okFt.requestsTo('api.open-meteo.com/v1/forecast').length;
        await tc.advanceAsync(1);
        bus.cache.flushSync();
        check('4th backoff retry caps at refreshMinutes (300 s) and clears retry timer on success',
            beforeCap === 0
            && okFt.requestsTo('api.open-meteo.com/v1/forecast').length === 1
            && coord.getState('tokyo').error === null
            && tc.pendingTimers() === 0,
            `beforeCap=${beforeCap} calls=${okFt.requestsTo('api.open-meteo.com/v1/forecast').length} timers=${tc.pendingTimers()}`);

        // Periodic timer restarts when refreshMinutes changes and fires at the new interval
        okFt.resetLog();
        bus.config.set('refreshMinutes', 15);
        coord.startPeriodic();
        check('startPeriodic schedules 1 interval timer', tc.pendingTimers() === 1);
        bus.config.set('refreshMinutes', 5);
        check('refreshMinutes change restarts periodic timer (still 1 timer)', tc.pendingTimers() === 1);
        await tc.advanceAsync(5 * 60_000);
        bus.cache.flushSync();
        check('restarted periodic timer fires at new 5 min interval',
            okFt.requestsTo('api.open-meteo.com/v1/forecast').length === 1);
        coord.stopPeriodic();
        check('stopPeriodic clears all coordinator timers', tc.pendingTimers() === 0);

        // Undo restore re-hydrates restored city from cache
        const takenEntry = bus.cache.take('tokyo');
        const removedInfo = bus.config.removeCity('tokyo');
        check('removed city cleared from coordinator in-memory state',
            coord.getState('tokyo').data === null);
        bus.cache.restore('tokyo', takenEntry);
        bus.config.restoreCity(removedInfo.city, removedInfo.index, { activate: true });
        check('Undo restoreCity re-hydrates restored city from cache automatically',
            coord.getState('tokyo').data !== null && coord.getState('tokyo').source === 'cache');

        // My Location warm hydration + >0.05 deg movement invalidation + opt-out cleanup
        const meData = openMeteoAdapter.parse(rawSf, {
            latitude: 37.7749, longitude: -122.4194,
            tz: { iana: 'America/Los_Angeles', source: 'ip' }, nowMs: tc.now(),
        });
        bus.cache.setMyLocation({
            latitude: 37.7749, longitude: -122.4194,
            name: 'San Francisco', timezone: 'America/Los_Angeles', source: 'ip',
        });
        bus.cache.put(MY_LOCATION_ID, {
            requestedProvider: 'open-meteo', requestedOmModel: 'best_match',
            servedProvider: 'open-meteo', servedOmModel: 'best_match',
            providerFallback: false, modelFallback: false, nwsOutOfCoverage: false,
            cityKey: cityKey(37.7749, -122.4194),
            fetchedAtWallMs: tc.now(),
            data: meData,
        });
        bus.config.set('autoLocation', true);
        const meHydrated = coord.hydrateFromCache();
        check('My Location hydrates from cached fix when autoLocation is enabled',
            meHydrated >= 1 && coord.getState(MY_LOCATION_ID).source === 'cache');
        bus.emit('location-changed', {
            status: 'ready',
            fix: { latitude: 38.0, longitude: -122.4194, name: 'Farther North' },
            error: null,
        });
        check('My Location moving > 0.05 deg clears stale in-memory @me state',
            coord.getState(MY_LOCATION_ID).data === null);
        bus.config.set('autoLocation', false);
        check('disabling autoLocation cleans @me from cache via gc',
            bus.cache.get(MY_LOCATION_ID) === null);

        coord.destroy();
        tc.clearAll();
        resetTransport();
        resetClock();
    }
} finally {
    resetTransport();
    resetClock();
    rmrf(rootTmp);
}

finish('COORDINATOR TESTS');
