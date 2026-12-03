// t0-location.js — T0 unit & contract suite for LocationService (S4, design-doc.md §4.8).
// Uses fake geoclue, FixtureTransport (S1), and TestClock (S2); zero live network calls.

import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import { section, check, finish } from './lib/harness.js';
import { FixtureTransport } from './lib/fixture-transport.js';
import { TestClock } from './lib/fake-clock.js';
import { setTransport, resetTransport } from '../src/http.js';
import { setClock, resetClock } from '../src/clock.js';
import { setTranslator, resetTranslator } from '../src/i18n.js';
import { Bus } from '../src/bus.js';
import { Config, cityKey } from '../src/store.js';
import { CacheStore, entryIsUsable } from '../src/cache.js';
import { fetchCityForecast } from '../src/providers/index.js';
import { validateForecast } from '../src/providers/contract.js';
import {
    MY_LOCATION_ID,
    DEFAULT_DESKTOP_ID,
    GEOCLUE_TIMEOUT_SEC,
    DETECT_TTL_SEC,
    IPINFO_API,
    IPAPI_API,
    REVERSE_GEOCODE_API,
    LocationService,
    locateWithGeoclue,
    fixFromIp,
    cityFromReverseGeocode,
    geoRetryDelaySec,
    fixMoved,
} from '../src/location.js';

const HERE = GLib.filename_from_uri(import.meta.url)[0].replace(/[^/]+$/, '');
const LOC_FIXTURES = `${HERE}fixtures/location`;
const PROV_FIXTURES = `${HERE}fixtures/providers`;
const DEFAULT_FIXTURES = `${HERE}fixtures/default`;

const MANIFEST = JSON.parse(
    new TextDecoder().decode(GLib.file_get_contents(`${LOC_FIXTURES}/MANIFEST.json`)[1]));
const PINNED_NOW_MS = MANIFEST.pinnedNowMs;

// Isolate XDG_CONFIG_HOME and XDG_CACHE_HOME immediately so standalone invocations
// can never read or mutate the host user's ~/.config or ~/.cache.
const rootTmp = GLib.dir_make_tmp('wg-t0-loc-root-XXXXXX');
GLib.setenv('XDG_CONFIG_HOME', GLib.build_filenamev([rootTmp, 'xdg-cfg']), true);
GLib.setenv('XDG_CACHE_HOME', GLib.build_filenamev([rootTmp, 'xdg-cache']), true);

function mkTempConfigPath(tag) {
    const dir = GLib.build_filenamev([
        rootTmp,
        `wg-t0-loc-${tag}-${GLib.uuid_string_random()}`,
    ]);
    GLib.mkdir_with_parents(dir, 0o700);
    return { dir, path: GLib.build_filenamev([dir, 'config.json']) };
}

function rmrf(dirPath) {
    try {
        const dir = Gio.File.new_for_path(dirPath);
        if (!dir.query_exists(null)) return;
        const iter = dir.enumerate_children('standard::name,standard::type', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = iter.next_file(null)) !== null) {
            const child = dir.get_child(info.get_name());
            if (info.get_file_type() === Gio.FileType.DIRECTORY)
                rmrf(child.get_path());
            else
                child.delete(null);
        }
        dir.delete(null);
    } catch {
        // best effort temp cleanup
    }
}

function makeHarness({ autoLocation = false, routes = [], startMs = PINNED_NOW_MS } = {}) {
    const tc = new TestClock(startMs, { timers: 'virtual' });
    setClock(tc);
    const ft = new FixtureTransport({ routes, clock: tc, baseDir: LOC_FIXTURES });
    setTransport(ft);
    const bus = new Bus();
    bus.cache = new CacheStore({ path: null });
    bus.config = { autoLocation };
    const events = [];
    bus.on('location-changed', state => events.push(state));
    return { tc, ft, bus, events };
}

async function flushMicrotasks(turns = 16) {
    for (let i = 0; i < turns; i++)
        await Promise.resolve();
}

try {
// ---------------------------------------------------------------------------
section('Ported pure helpers: fixFromIp, cityFromReverseGeocode, geoRetryDelaySec, fixMoved');

{
    const ipinfo = fixFromIp({
        loc: '52.5300,13.3800',
        city: 'Berlin',
        country: 'DE',
        timezone: 'Europe/Berlin',
    });
    const ipapi = fixFromIp({
        latitude: 52.53,
        longitude: 13.38,
        city: 'Berlin',
        country_code: 'DE',
        timezone: 'Europe/Berlin',
    });
    check('fixFromIp normalizes ipinfo.io and ipapi.co to one shape with timezone',
        ipinfo.latitude === 52.53 && ipinfo.longitude === 13.38
        && ipinfo.name === 'Berlin' && ipinfo.countryCode === 'DE'
        && ipinfo.timezone === 'Europe/Berlin'
        && ipapi.latitude === ipinfo.latitude && ipapi.longitude === ipinfo.longitude
        && ipapi.name === ipinfo.name && ipapi.countryCode === 'DE'
        && ipapi.timezone === 'Europe/Berlin');

    const badTz = fixFromIp({
        loc: '37.7749,-122.4194',
        city: 'San Francisco',
        country: 'US',
        timezone: 'Mars/Olympus',
    });
    check('fixFromIp drops invalid IANA timezone to empty string',
        badTz.timezone === '' && badTz.name === 'San Francisco');

    const countryFallback = fixFromIp({
        loc: '48.8566,2.3522',
        city: '',
        country: 'FR',
    });
    check('fixFromIp falls back to country when city is empty',
        countryFallback.name === 'FR' && countryFallback.countryCode === 'FR');

    const originFix = fixFromIp({ latitude: 0, longitude: 0, city: 'Origin' });
    check('fixFromIp accepts explicit numeric 0,0 coordinates',
        originFix.latitude === 0 && originFix.longitude === 0 && originFix.name === 'Origin');

    const badInputs = [
        null,
        {},
        { loc: '', city: 'Nowhere' },
        { loc: '52.53,', city: 'Partial' },
        { latitude: null, longitude: null, city: 'NullIsland' },
        { latitude: '', longitude: '', city: 'EmptyStrings' },
        { latitude: 95, longitude: 10, city: 'OutOfRangeLat' },
        { latitude: 10, longitude: -181, city: 'OutOfRangeLon' },
    ];
    let allThrew = true;
    for (const bad of badInputs) {
        let threw = false;
        try {
            fixFromIp(bad);
        } catch (err) {
            threw = /IP geolocation failed/.test(err.message);
        }
        if (!threw) allThrew = false;
    }
    check('fixFromIp rejects missing, empty, null, or out-of-range coordinates', allThrew);

    check('cityFromReverseGeocode prefers city, falls back to locality, else empty',
        cityFromReverseGeocode({ city: 'San Francisco', locality: 'Hayward' }) === 'San Francisco'
        && cityFromReverseGeocode({ city: '', locality: 'Hayward' }) === 'Hayward'
        && cityFromReverseGeocode({}) === ''
        && cityFromReverseGeocode(null) === '');

    check('geoRetryDelaySec quadruples from 1800 s and caps at 86400 s',
        geoRetryDelaySec(0) === 1800
        && geoRetryDelaySec(1) === 7200
        && geoRetryDelaySec(2) === 28800
        && geoRetryDelaySec(3) === 86400
        && geoRetryDelaySec(9) === 86400
        && geoRetryDelaySec(-1) === 1800);

    check('fixMoved enforces strictly > 0.05 deg threshold in either axis',
        !fixMoved({ latitude: 37.7749, longitude: -122.4194 }, { latitude: 37.7749, longitude: -122.4194 })
        && !fixMoved({ latitude: 37.7749, longitude: -122.4194 }, { latitude: 37.8249, longitude: -122.4194 })
        && fixMoved({ latitude: 37.7749, longitude: -122.4194 }, { latitude: 37.8250, longitude: -122.4194 })
        && fixMoved({ latitude: 37.7749, longitude: -122.4194 }, { latitude: 37.7749, longitude: -122.3693 }));
}

// ---------------------------------------------------------------------------
section('autoLocation: false makes zero GeoClue and zero HTTP requests');

{
    const { tc, ft, bus, events } = makeHarness({
        autoLocation: false,
        routes: [
            { match: IPINFO_API, file: 'ipinfo-sf.json' },
            { match: IPAPI_API, file: 'ipapi-london.json' },
            { match: REVERSE_GEOCODE_API, file: 'reverse-geocode-sf.json' },
        ],
    });
    bus.cache.setMyLocation({
        latitude: 37.7749, longitude: -122.4194,
        name: 'San Francisco', countryCode: 'US',
        timezone: 'America/Los_Angeles', source: 'ip',
    });

    let locateCalls = 0;
    const geoclue = {
        locate() {
            locateCalls++;
            return Promise.resolve({ latitude: 37.7749, longitude: -122.4194 });
        },
    };

    const loc = new LocationService(bus, { geoclue });
    await loc.start();
    await loc.refresh({ force: true });
    await tc.advanceAsync(10_000);

    check('autoLocation=false never calls geoclue.locate', locateCalls === 0);
    check('autoLocation=false issues zero requests to ipinfo.io, ipapi.co, bigdatacloud',
        ft.requestsTo('ipinfo.io').length === 0
        && ft.requestsTo('ipapi.co').length === 0
        && ft.requestsTo('api.bigdatacloud.net').length === 0
        && ft.log.length === 0);
    check('autoLocation=false keeps state off, city() null, 0 events, 0 timers',
        loc.state.status === 'off' && loc.state.fix === null && loc.state.error === null
        && loc.city() === null && events.length === 0 && tc.pendingTimers() === 0);
    loc.destroy();
}

// ---------------------------------------------------------------------------
section('GeoClue granted -> one reverse geocode (city, locality, empty, error)');

{
    const { tc, ft, bus, events } = makeHarness({
        autoLocation: true,
        routes: [
            { match: REVERSE_GEOCODE_API, file: 'reverse-geocode-sf.json' },
            { match: IPINFO_API, file: 'ipinfo-sf.json' },
            { match: IPAPI_API, file: 'ipapi-london.json' },
        ],
    });

    let seenArgs = null;
    const geoclue = {
        locate(args) {
            seenArgs = args;
            return Promise.resolve({ latitude: 37.7749, longitude: -122.4194 });
        },
    };

    const loc = new LocationService(bus, { geoclue });
    await loc.start();

    const c = loc.city();
    check('GeoClue receives configured desktopId and 5000 ms timeoutMs',
        seenArgs?.desktopId === DEFAULT_DESKTOP_ID
        && seenArgs?.timeoutMs === GEOCLUE_TIMEOUT_SEC * 1000);
    check('GeoClue granted triggers exactly one BigDataCloud reverse geocode and zero IP calls',
        ft.requestsTo('api.bigdatacloud.net').length === 1
        && ft.requestsTo('ipinfo.io').length === 0
        && ft.requestsTo('ipapi.co').length === 0);
    check('GeoClue granted sets ready state and synthetic pinned @me city',
        loc.state.status === 'ready' && loc.state.error === null
        && loc.state.fix.source === 'geoclue'
        && c?.id === MY_LOCATION_ID && c?.pinned === true
        && c?.name === 'San Francisco' && c?.countryCode === 'US'
        && c?.latitude === 37.7749 && c?.longitude === -122.4194
        && c?.timezone === '');
    check('GeoClue granted persists fix in cache, emits location-changed, clears timer',
        bus.cache.getMyLocation()?.name === 'San Francisco'
        && events.length === 2
        && events[0].status === 'locating' && events[1].status === 'ready'
        && tc.pendingTimers() === 0);
    loc.destroy();
}

{
    // Locality fallback when BigDataCloud returns empty city
    const { tc, bus } = makeHarness({
        autoLocation: true,
        routes: [
            { match: REVERSE_GEOCODE_API, file: 'reverse-geocode-locality.json' },
        ],
    });
    const geoclue = {
        locate: () => Promise.resolve({ latitude: 37.6688, longitude: -122.0808 }),
    };
    const loc = new LocationService(bus, { geoclue });
    await loc.start();
    check('BigDataCloud locality fallback sets city name when city field is empty',
        loc.state.status === 'ready' && loc.city()?.name === 'Hayward' && tc.pendingTimers() === 0);
    loc.destroy();
}

{
    // Reverse geocode HTTP failure -> empty name (so UI displays "My location")
    const { tc, ft, bus } = makeHarness({
        autoLocation: true,
        routes: [
            { match: REVERSE_GEOCODE_API, status: 503, body: 'Service Unavailable' },
            { match: IPINFO_API, file: 'ipinfo-sf.json' },
        ],
    });
    const geoclue = {
        locate: () => Promise.resolve({ latitude: 37.7749, longitude: -122.4194 }),
    };
    const loc = new LocationService(bus, { geoclue });
    await loc.start();
    check('reverse geocode HTTP failure still succeeds with empty name and zero IP calls',
        loc.state.status === 'ready' && loc.state.error === null
        && loc.state.fix.name === '' && loc.city()?.name === ''
        && loc.city()?.latitude === 37.7749 && loc.city()?.longitude === -122.4194
        && ft.requestsTo('api.bigdatacloud.net').length === 1
        && ft.requestsTo('ipinfo.io').length === 0
        && tc.pendingTimers() === 0);
    loc.destroy();
}

{
    // Reverse geocode network error -> empty name
    const { tc, bus } = makeHarness({
        autoLocation: true,
        routes: [
            { match: REVERSE_GEOCODE_API, error: 'network' },
        ],
    });
    const geoclue = {
        locate: () => Promise.resolve({ latitude: 0.0, longitude: -140.0 }),
    };
    const loc = new LocationService(bus, { geoclue });
    await loc.start();
    check('reverse geocode network failure leaves name empty without failing detection',
        loc.state.status === 'ready' && loc.city()?.name === '' && tc.pendingTimers() === 0);
    loc.destroy();
}

// ---------------------------------------------------------------------------
section('GeoClue denied, missing, and 5 s silence -> IP path & timer cleanup');

{
    // Denied
    const { tc, ft, bus } = makeHarness({
        autoLocation: true,
        routes: [
            { match: IPINFO_API, file: 'ipinfo-sf.json' },
            { match: IPAPI_API, file: 'ipapi-london.json' },
            { match: REVERSE_GEOCODE_API, file: 'reverse-geocode-sf.json' },
        ],
    });
    const geoclue = {
        locate: () => Promise.reject(new Error('access denied')),
    };
    const loc = new LocationService(bus, { geoclue });
    await loc.start();
    check('GeoClue denied falls back to ipinfo.io with timezone and 0 pendingTimers',
        loc.state.status === 'ready' && loc.state.fix.source === 'ip'
        && loc.city()?.name === 'San Francisco'
        && loc.city()?.timezone === 'America/Los_Angeles'
        && loc.city()?.timezoneSource === 'ip'
        && ft.requestsTo('ipinfo.io').length === 1
        && ft.requestsTo('ipapi.co').length === 0
        && ft.requestsTo('api.bigdatacloud.net').length === 0
        && tc.pendingTimers() === 0);
    loc.destroy();
}

{
    // Missing: geoclue: null
    const { tc, ft, bus } = makeHarness({
        autoLocation: true,
        routes: [
            { match: IPINFO_API, file: 'ipinfo-sf.json' },
        ],
    });
    const loc = new LocationService(bus, { geoclue: null });
    await loc.start();
    check('GeoClue missing (null) falls back to ipinfo.io with timezone and 0 pendingTimers',
        loc.state.status === 'ready'
        && loc.city()?.timezone === 'America/Los_Angeles'
        && ft.requestsTo('ipinfo.io').length === 1
        && tc.pendingTimers() === 0);
    loc.destroy();
}

{
    // Missing: typelib-missing rejection
    const { tc, ft, bus } = makeHarness({
        autoLocation: true,
        routes: [
            { match: IPINFO_API, file: 'ipinfo-sf.json' },
        ],
    });
    const geoclue = {
        locate: () => Promise.reject(new Error("Typelib file for namespace 'Geoclue' was not found")),
    };
    const loc = new LocationService(bus, { geoclue });
    await loc.start();
    check('GeoClue typelib-missing rejection falls back to ipinfo.io with 0 pendingTimers',
        loc.state.status === 'ready'
        && loc.city()?.timezone === 'America/Los_Angeles'
        && ft.requestsTo('ipinfo.io').length === 1
        && tc.pendingTimers() === 0);
    loc.destroy();
}

{
    // 5 s silence -> single clock.setTimeout cap fires at 5000 ms, clears timer, falls back to IP
    const { tc, ft, bus } = makeHarness({
        autoLocation: true,
        routes: [
            { match: IPINFO_API, file: 'ipinfo-sf.json' },
            { match: REVERSE_GEOCODE_API, file: 'reverse-geocode-sj.json' },
        ],
    });
    let lateResolve = null;
    const silentGeoclue = {
        locate: () => new Promise(resolve => { lateResolve = resolve; }),
    };
    const loc = new LocationService(bus, { geoclue: silentGeoclue });
    const startPromise = loc.start();
    await flushMicrotasks();

    check('silent GeoClue arms exactly one timer and waits in locating state',
        tc.pendingTimers() === 1 && loc.state.status === 'locating'
        && ft.requestsTo('ipinfo.io').length === 0);

    await tc.advanceAsync(4999);
    check('at 4999 ms GeoClue silence has not timed out yet',
        tc.pendingTimers() === 1 && ft.requestsTo('ipinfo.io').length === 0);

    await tc.advanceAsync(1);
    await startPromise;
    check('at 5000 ms GeoClue silence falls back to IP path and drains pendingTimers to 0',
        loc.state.status === 'ready' && loc.state.fix.source === 'ip'
        && loc.city()?.name === 'San Francisco'
        && loc.city()?.timezone === 'America/Los_Angeles'
        && ft.requestsTo('ipinfo.io').length === 1
        && tc.pendingTimers() === 0);

    // A late GeoClue reply arriving after timeout must be ignored cleanly
    lateResolve({ latitude: 37.3382, longitude: -121.8863 });
    await flushMicrotasks();
    check('late GeoClue resolution after 5 s timeout is ignored cleanly',
        loc.city()?.name === 'San Francisco'
        && ft.requestsTo('api.bigdatacloud.net').length === 0
        && tc.pendingTimers() === 0);
    loc.destroy();
}

// ---------------------------------------------------------------------------
section('IP cascade: ipinfo failing -> ipapi, both failing -> unavailable (cities untouched)');

{
    const { tc, ft, bus } = makeHarness({
        autoLocation: true,
        routes: [
            { match: IPINFO_API, status: 503, body: 'unavailable' },
            { match: IPAPI_API, file: 'ipapi-london.json' },
        ],
    });
    const geoclue = { locate: () => Promise.reject(new Error('denied')) };
    const loc = new LocationService(bus, { geoclue });
    await loc.start();
    check('ipinfo.io 503 falls back to ipapi.co taking name, countryCode, and timezone',
        loc.state.status === 'ready' && loc.state.fix.source === 'ip'
        && loc.city()?.name === 'London' && loc.city()?.countryCode === 'GB'
        && loc.city()?.timezone === 'Europe/London'
        && loc.city()?.timezoneSource === 'ip'
        && ft.requestsTo('ipinfo.io').length === 1
        && ft.requestsTo('ipapi.co').length === 1
        && tc.pendingTimers() === 0);
    loc.destroy();
}

{
    // ipinfo.io returning 200 with invalid/missing loc -> falls back to ipapi.co
    const { tc, ft, bus } = makeHarness({
        autoLocation: true,
        routes: [
            { match: IPINFO_API, status: 200, json: { ip: '203.0.113.10', bogon: true } },
            { match: IPAPI_API, file: 'ipapi-london.json' },
        ],
    });
    const loc = new LocationService(bus, { geoclue: null });
    await loc.start();
    check('ipinfo.io payload without coordinates falls back to ipapi.co',
        loc.state.status === 'ready' && loc.city()?.name === 'London'
        && ft.requestsTo('ipinfo.io').length === 1
        && ft.requestsTo('ipapi.co').length === 1
        && tc.pendingTimers() === 0);
    loc.destroy();
}

{
    // Both IP endpoints fail -> unavailable, real Config saved cities untouched, localized error
    const tmp = mkTempConfigPath('unavail');
    try {
        const tc = new TestClock(PINNED_NOW_MS, { timers: 'virtual' });
        setClock(tc);
        const ft = new FixtureTransport({
            clock: tc,
            baseDir: LOC_FIXTURES,
            routes: [
                { match: IPINFO_API, status: 503, body: 'down' },
                { match: IPAPI_API, error: 'network' },
            ],
        });
        setTransport(ft);
        const bus = new Bus();
        bus.cache = new CacheStore({ path: null });
        bus.config = new Config(bus, { path: tmp.path, now: () => tc.now() });
        const citiesBefore = JSON.stringify(bus.config.cities);
        bus.config.set('autoLocation', true);
        bus.config.flushSync();

        const events = [];
        bus.on('location-changed', s => events.push(s));

        setTranslator(s => `[T:${s}]`);
        const geoclue = { locate: () => Promise.reject(new Error('denied')) };
        const loc = new LocationService(bus, { geoclue });
        await loc.start();
        resetTranslator();

        check('both IP endpoints failing sets status unavailable, fix null, city() null',
            loc.state.status === 'unavailable' && loc.state.fix === null
            && loc.state.error instanceof Error && loc.city() === null
            && events.at(-1)?.status === 'unavailable'
            && tc.pendingTimers() === 0);
        check('unavailable error message routes through i18n translator',
            loc.state.error.message.startsWith('[T:') && loc.state.error.userMessage === loc.state.error.message);
        check('saved cities in Config are completely untouched when location is unavailable',
            JSON.stringify(bus.config.cities) === citiesBefore && bus.config.cities.length === 4);

        loc.destroy();
        bus.config.flushSync();
    } finally {
        resetTranslator();
        rmrf(tmp.dir);
    }
}

// ---------------------------------------------------------------------------
section('30-minute fix cache (DETECT_TTL_SEC) and GeoClue failure backoff');

{
    const { tc, ft, bus } = makeHarness({
        autoLocation: true,
        routes: [
            { match: IPINFO_API, file: 'ipinfo-sf.json' },
            { match: REVERSE_GEOCODE_API, file: 'reverse-geocode-sf.json' },
        ],
    });
    let geoAttempts = 0;
    let geoShouldFail = true;
    const geoclue = {
        locate() {
            geoAttempts++;
            if (geoShouldFail) return Promise.reject(new Error('denied'));
            return Promise.resolve({ latitude: 37.7749, longitude: -122.4194 });
        },
    };
    const loc = new LocationService(bus, { geoclue });

    // Initial detect: GeoClue fails (#0 -> backoff 1800 s), IP succeeds
    await loc.start();
    check('initial detect attempts GeoClue once, falls back to IP',
        geoAttempts === 1 && ft.requestsTo('ipinfo.io').length === 1 && loc.state.status === 'ready');

    // Within 30-min DETECT_TTL_SEC: refresh() hits fix cache with zero probes
    await tc.advanceAsync(900_000); // +15 min
    await loc.refresh();
    check('refresh() inside 30-min DETECT_TTL_SEC uses cached fix (0 GeoClue, 0 HTTP)',
        geoAttempts === 1 && ft.requestsTo('ipinfo.io').length === 1);

    // force: true bypasses fix cache while still respecting GeoClue backoff
    await loc.refresh({ force: true });
    check('refresh({ force: true }) refreshes IP while respecting GeoClue backoff',
        geoAttempts === 1 && ft.requestsTo('ipinfo.io').length === 2);

    // Advance past first 1800 s backoff window -> GeoClue retried and fails (#1 -> backoff 7200 s)
    await tc.advanceAsync(1_800_000);
    await loc.refresh();
    check('after 1800 s (geoRetryDelaySec(0)), GeoClue is retried once and enters 7200 s backoff',
        geoAttempts === 2 && ft.requestsTo('ipinfo.io').length === 3);

    // Advance 1800 s (DETECT_TTL_SEC expired, but only 1800 s into 7200 s GeoClue backoff)
    await tc.advanceAsync(1_800_000);
    await loc.refresh();
    check('during 7200 s (geoRetryDelaySec(1)) backoff, refresh skips GeoClue and uses IP directly',
        geoAttempts === 2 && ft.requestsTo('ipinfo.io').length === 4);

    // Advance remaining 5400 s (7200 s total since failure #1); GeoClue now succeeds
    geoShouldFail = false;
    await tc.advanceAsync(5_400_000);
    await loc.refresh();
    check('after 7200 s backoff expires, GeoClue is retried and succeeds, resetting backoff',
        geoAttempts === 3 && loc.state.fix.source === 'geoclue'
        && ft.requestsTo('api.bigdatacloud.net').length === 1
        && tc.pendingTimers() === 0);

    // Subsequent failure after success uses initial 1800 s backoff again
    geoShouldFail = true;
    await tc.advanceAsync(DETECT_TTL_SEC * 1000);
    await loc.refresh();
    check('failure after a successful GeoClue fix restarts backoff at geoRetryDelaySec(0)',
        geoAttempts === 4 && loc.state.fix.source === 'ip');
    await tc.advanceAsync(1_800_000);
    await loc.refresh();
    check('GeoClue is retried again after 1800 s (confirming failure count reset)',
        geoAttempts === 5 && tc.pendingTimers() === 0);

    loc.destroy();
}

// ---------------------------------------------------------------------------
section('Warm start publishes cache.getMyLocation() immediately, then refreshes');

{
    const { tc, ft, bus, events } = makeHarness({
        autoLocation: true,
        routes: [
            { match: REVERSE_GEOCODE_API, file: 'reverse-geocode-sj.json' },
        ],
    });
    bus.cache.setMyLocation({
        latitude: 37.7749,
        longitude: -122.4194,
        name: 'San Francisco',
        countryCode: 'US',
        timezone: 'America/Los_Angeles',
        source: 'ip',
    });

    let resolveGeo = null;
    const geoclue = {
        locate: () => new Promise(resolve => { resolveGeo = resolve; }),
    };
    const loc = new LocationService(bus, { geoclue });
    const startP = loc.start();

    // Synchronously right after start(), before GeoClue resolves:
    check('warm start synchronously publishes cached myLocation as ready fix',
        loc.state.status === 'ready'
        && loc.city()?.id === MY_LOCATION_ID
        && loc.city()?.name === 'San Francisco'
        && loc.city()?.timezone === 'America/Los_Angeles'
        && events.length === 1
        && events[0].status === 'ready' && events[0].fix.name === 'San Francisco');

    await flushMicrotasks();
    resolveGeo({ latitude: 37.3382, longitude: -121.8863 });
    await startP;

    check('warm start completes background refresh and publishes updated fix',
        loc.state.status === 'ready'
        && loc.city()?.name === 'San Jose'
        && bus.cache.getMyLocation()?.name === 'San Jose'
        && events.length === 2 && events[1].fix.name === 'San Jose'
        && ft.requestsTo('api.bigdatacloud.net').length === 1
        && tc.pendingTimers() === 0);

    // Shutdown stop() sets state off while keeping myLocation cached for the next warm boot
    bus.cache.put(MY_LOCATION_ID, {
        requestedProvider: 'open-meteo', requestedOmModel: 'best_match',
        cityKey: cityKey(37.3382, -121.8863), fetchedAtWallMs: tc.now(),
        data: { latitude: 37.3382, longitude: -121.8863 },
    });
    loc.stop();
    check('stop() transitions to off while preserving cached myLocation and @me entry for warm restart',
        loc.state.status === 'off' && loc.city() === null
        && bus.cache.getMyLocation()?.name === 'San Jose'
        && bus.cache.get(MY_LOCATION_ID) !== null
        && tc.pendingTimers() === 0);
    loc.destroy();
}

// ---------------------------------------------------------------------------
section('Static seam check: gi://Geoclue is imported dynamically only');

{
    const srcText = new TextDecoder().decode(
        GLib.file_get_contents(`${HERE}../src/location.js`)[1]);
    check('location.js has no static import of gi://Geoclue',
        !/^\s*import\s+[^;]*['"]gi:\/\/Geoclue/m.test(srcText));
    check('location.js dynamically imports gi://Geoclue inside defaultGeoclue',
        /await\s+import\s*\(\s*['"]gi:\/\/Geoclue['"]\s*\)/.test(srcText));
}

// ---------------------------------------------------------------------------
section('Reacts to config-changed autoLocation (on -> off, cache cleanup, mid-flight cancel)');

{
    const tmp = mkTempConfigPath('toggle');
    try {
        const tc = new TestClock(PINNED_NOW_MS, { timers: 'virtual' });
        setClock(tc);
        const ft = new FixtureTransport({
            clock: tc,
            baseDir: LOC_FIXTURES,
            routes: [
                { match: IPINFO_API, file: 'ipinfo-sf.json' },
                { match: REVERSE_GEOCODE_API, file: 'reverse-geocode-sf.json' },
            ],
        });
        setTransport(ft);
        const bus = new Bus();
        bus.cache = new CacheStore({ path: null });
        bus.config = new Config(bus, { path: tmp.path, now: () => tc.now() });
        const events = [];
        bus.on('location-changed', s => events.push(s));

        let geoCalls = 0;
        const geoclue = {
            locate() {
                geoCalls++;
                return Promise.reject(new Error('denied'));
            },
        };
        const loc = new LocationService(bus, { geoclue });
        await loc.start();
        check('default Config autoLocation=false stays off after start()',
            bus.config.autoLocation === false && loc.state.status === 'off'
            && geoCalls === 0 && ft.log.length === 0);

        // Toggle ON -> automatically starts and detects
        bus.config.set('autoLocation', true);
        bus.config.flushSync();
        await flushMicrotasks(32);
        check('toggling autoLocation on triggers start and locates via cascade',
            loc.state.status === 'ready' && loc.city()?.name === 'San Francisco'
            && bus.cache.getMyLocation()?.name === 'San Francisco'
            && geoCalls === 1 && ft.requestsTo('ipinfo.io').length === 1);

        // Seed @me forecast entry and NWS point record
        bus.cache.put(MY_LOCATION_ID, {
            requestedProvider: 'open-meteo',
            requestedOmModel: 'best_match',
            cityKey: cityKey(37.7749, -122.4194),
            fetchedAtWallMs: tc.now(),
            data: { latitude: 37.7749, longitude: -122.4194 },
        });
        bus.cache.setNwsPoint(MY_LOCATION_ID, {
            verdict: 'in',
            cityKey: cityKey(37.7749, -122.4194),
            forecastUrl: 'https://api.weather.gov/gridpoints/MTR/85,105/forecast',
            forecastHourlyUrl: 'https://api.weather.gov/gridpoints/MTR/85,105/forecast/hourly',
        });

        // Toggle OFF -> stops, removes myLocation & @me cache entries, emits location-changed
        const reqsBeforeOff = ft.log.length;
        bus.config.set('autoLocation', false);
        bus.config.flushSync();
        await flushMicrotasks();

        check('toggling autoLocation off clears state, myLocation, @me entry, and NWS point',
            loc.state.status === 'off' && loc.state.fix === null && loc.city() === null
            && bus.cache.getMyLocation() === null
            && bus.cache.get(MY_LOCATION_ID) === null
            && bus.cache.getNwsPoint(MY_LOCATION_ID) === null
            && events.at(-1)?.status === 'off'
            && tc.pendingTimers() === 0);

        // No further requests after toggle off
        await loc.refresh({ force: true });
        await tc.advanceAsync(3_600_000);
        check('after toggling autoLocation off, zero further GeoClue or HTTP requests occur',
            geoCalls === 1 && ft.log.length === reqsBeforeOff && tc.pendingTimers() === 0);

        loc.destroy();
        bus.config.flushSync();
    } finally {
        rmrf(tmp.dir);
    }
}

{
    // Toggle OFF mid-flight during silent GeoClue probe -> cancels timer, zero IP calls
    const tmp = mkTempConfigPath('midflight');
    try {
        const tc = new TestClock(PINNED_NOW_MS, { timers: 'virtual' });
        setClock(tc);
        const ft = new FixtureTransport({
            clock: tc,
            baseDir: LOC_FIXTURES,
            routes: [
                { match: IPINFO_API, file: 'ipinfo-sf.json' },
            ],
        });
        setTransport(ft);
        const bus = new Bus();
        bus.cache = new CacheStore({ path: null });
        bus.config = new Config(bus, { path: tmp.path, now: () => tc.now() });

        const silentGeoclue = { locate: () => new Promise(() => {}) };
        const loc = new LocationService(bus, { geoclue: silentGeoclue });

        bus.config.set('autoLocation', true);
        bus.config.flushSync();
        await flushMicrotasks();
        check('mid-flight silent probe has 1 pending timer', tc.pendingTimers() === 1);

        await tc.advanceAsync(2000);
        bus.config.set('autoLocation', false);
        await tc.advanceAsync(10_000);

        check('toggling off mid-flight clears timeout and issues zero IP requests',
            loc.state.status === 'off' && loc.city() === null
            && tc.pendingTimers() === 0 && ft.log.length === 0);

        loc.destroy();
        bus.config.flushSync();
    } finally {
        rmrf(tmp.dir);
    }
}

// ---------------------------------------------------------------------------
section('Moving fix makes the old @me cache entry a miss');

{
    const { tc, bus } = makeHarness({
        autoLocation: true,
        routes: [
            { match: url => url.includes('latitude=37.77'), file: 'reverse-geocode-sf.json' },
            { match: url => url.includes('latitude=37.78'), file: 'reverse-geocode-sf.json' },
            { match: url => url.includes('latitude=37.33'), file: 'reverse-geocode-sj.json' },
        ],
    });
    let currentCoords = { latitude: 37.7749, longitude: -122.4194 };
    const geoclue = { locate: () => Promise.resolve({ ...currentCoords }) };
    const loc = new LocationService(bus, { geoclue });

    await loc.start();
    const oldEntry = {
        requestedProvider: 'open-meteo',
        requestedOmModel: 'best_match',
        cityKey: cityKey(37.7749, -122.4194),
        fetchedAtWallMs: tc.now(),
        data: { latitude: 37.7749, longitude: -122.4194, schema: 2 },
    };
    bus.cache.put(MY_LOCATION_ID, oldEntry);
    bus.cache.setNwsPoint(MY_LOCATION_ID, {
        verdict: 'in',
        cityKey: oldEntry.cityKey,
        forecastUrl: 'https://api.weather.gov/gridpoints/MTR/85,105/forecast',
        forecastHourlyUrl: 'https://api.weather.gov/gridpoints/MTR/85,105/forecast/hourly',
    });

    // Minor GPS jitter (0.01 deg <= 0.05 deg) keeps the @me cache entry intact
    currentCoords = { latitude: 37.7849, longitude: -122.4194 };
    await loc.refresh({ force: true });
    check('small coordinate jitter (<= 0.05 deg) preserves @me cache entry',
        bus.cache.get(MY_LOCATION_ID) === oldEntry
        && bus.cache.getNwsPoint(MY_LOCATION_ID)?.verdict === 'in');

    // Significant move (> 0.05 deg) from San Francisco to San Jose invalidates @me
    currentCoords = { latitude: 37.3382, longitude: -121.8863 };
    await loc.refresh({ force: true });
    const movedCity = loc.city();
    const usability = entryIsUsable(oldEntry, {
        nowMs: tc.now(),
        provider: 'open-meteo',
        omModel: 'best_match',
        cityKey: cityKey(movedCity.latitude, movedCity.longitude),
    });

    check('fix moving > 0.05 deg removes old @me cache entry and NWS point',
        bus.cache.get(MY_LOCATION_ID) === null
        && bus.cache.getNwsPoint(MY_LOCATION_ID) === null
        && movedCity?.name === 'San Jose');
    check('old @me entry is also a city-mismatch miss against moved cityKey',
        usability.ok === false && usability.reason === 'city-mismatch');

    loc.destroy();
}

// ---------------------------------------------------------------------------
section('Contract: IP timezone handoff to fetchCityForecast (MET Norway +05:45)');

{
    const { tc, ft, bus } = makeHarness({
        autoLocation: true,
        routes: [
            { match: IPINFO_API, file: `${LOC_FIXTURES}/ipinfo-kathmandu.json` },
            { match: 'api.met.no/weatherapi/locationforecast', file: `${PROV_FIXTURES}/met-norway/kathmandu.json` },
            { match: 'api.weather.gov/alerts/active', file: `${DEFAULT_FIXTURES}/alerts-nws-empty.json` },
            { match: 'api.met.no/weatherapi/metalerts', file: `${DEFAULT_FIXTURES}/alerts-met-empty.json` },
            { match: 'geo.weather.gc.ca/geomet', file: `${DEFAULT_FIXTURES}/alerts-eccc-empty.json` },
            { match: 'feeds.meteoalarm.org/feeds/meteoalarm-legacy-atom-', file: `${DEFAULT_FIXTURES}/alerts-meteoalarm-empty.xml` },
        ],
    });
    const loc = new LocationService(bus, { geoclue: null });
    await loc.start();
    const me = loc.city();
    const res = await fetchCityForecast(me, { provider: 'met-norway' });
    const errs = validateForecast(res.data);

    check('IP payload timezone (Asia/Kathmandu) flows into fetchCityForecast without Open-Meteo resolver',
        me?.timezone === 'Asia/Kathmandu' && me?.timezoneSource === 'ip'
        && res.data.tz.iana === 'Asia/Kathmandu'
        && res.data.tz.source === 'ip'
        && res.data.tz.utcOffsetSec === 20700
        && ft.requestsTo('api.open-meteo.com').length === 0
        && errs.length === 0
        && tc.pendingTimers() === 0,
        errs.slice(0, 3).join('; '));

    loc.destroy();
}

// ---------------------------------------------------------------------------
section('Synchronous hydrateFromCache() for warm startup ordering (B8)');

{
    // 1. autoLocation: false -> hydrateFromCache() returns false and keeps state off
    const hOff = makeHarness({ autoLocation: false });
    hOff.bus.cache.setMyLocation({
        latitude: 37.7749, longitude: -122.4194,
        name: 'San Francisco', countryCode: 'US',
        timezone: 'America/Los_Angeles', source: 'ip',
    });
    const locOff = new LocationService(hOff.bus, { geoclue: null });
    check('hydrateFromCache() returns false when autoLocation is disabled',
        locOff.hydrateFromCache() === false
        && locOff.state.status === 'off'
        && locOff.city() === null
        && hOff.events.length === 0);
    locOff.destroy();

    // 2. autoLocation: true with empty cache -> returns false and stays off until start()
    const hEmpty = makeHarness({ autoLocation: true });
    const locEmpty = new LocationService(hEmpty.bus, { geoclue: null });
    check('hydrateFromCache() returns false when cache has no myLocation',
        locEmpty.hydrateFromCache() === false
        && locEmpty.state.status === 'off'
        && locEmpty.city() === null
        && hEmpty.events.length === 0);
    locEmpty.destroy();

    // 3. autoLocation: true with cached fix -> hydrates synchronously with 0 events & 0 probes,
    //    and subsequent start() refreshes in background without emitting a duplicate cached event.
    const { tc, ft, bus, events } = makeHarness({
        autoLocation: true,
        routes: [
            { match: REVERSE_GEOCODE_API, file: 'reverse-geocode-sj.json' },
        ],
    });
    bus.cache.setMyLocation({
        latitude: 37.7749, longitude: -122.4194,
        name: 'San Francisco', countryCode: 'US',
        timezone: 'America/Los_Angeles', source: 'ip',
    });
    let geoCalls = 0;
    let resolveGeo = null;
    const geoclue = {
        locate() {
            geoCalls++;
            return new Promise(resolve => { resolveGeo = resolve; });
        },
    };
    const loc = new LocationService(bus, { geoclue });
    const hydrated = loc.hydrateFromCache();

    check('hydrateFromCache() synchronously populates ready state and city() with 0 events and 0 probes',
        hydrated === true
        && loc.state.status === 'ready'
        && loc.city()?.id === MY_LOCATION_ID
        && loc.city()?.name === 'San Francisco'
        && events.length === 0
        && geoCalls === 0
        && ft.log.length === 0
        && tc.pendingTimers() === 0);

    // start() kicks background refresh without re-emitting the already-hydrated fix
    const startP = loc.start();
    await flushMicrotasks();
    check('start() after hydrateFromCache() skips duplicate emit while probing in background',
        events.length === 0
        && loc.state.status === 'ready'
        && loc.city()?.name === 'San Francisco'
        && geoCalls === 1);

    resolveGeo({ latitude: 37.3382, longitude: -121.8863 });
    await startP;
    check('background refresh after hydrateFromCache() emits updated fix once resolved',
        events.length === 1
        && events[0].status === 'ready'
        && events[0].fix.name === 'San Jose'
        && loc.city()?.name === 'San Jose'
        && tc.pendingTimers() === 0);

    loc.destroy();
}

// ---------------------------------------------------------------------------
section('GeoClue timeoutMs, Gio.Cancellable, and notify::location cleanup (N1)');

{
    const tc = new TestClock(PINNED_NOW_MS, { timers: 'virtual' });
    setClock(tc);

    function makeFakeGeoclueModule() {
        const instances = [];
        class FakeSimple {
            constructor(opts) {
                this.opts = opts;
                this.initCancellable = null;
                this.initCallback = null;
                this.location = null;
                this.nextSigId = 1;
                this.handlers = new Map();
                this.connectCount = 0;
                this.disconnectCount = 0;
                instances.push(this);
            }
            init_async(_prio, cancellable, cb) {
                this.initCancellable = cancellable;
                this.initCallback = cb;
            }
            init_finish(res) {
                if (res?.error) throw res.error;
            }
            get_location() {
                return this.location;
            }
            connect(sig, cb) {
                this.connectCount++;
                const id = this.nextSigId++;
                this.handlers.set(id, { sig, cb });
                return id;
            }
            disconnect(id) {
                if (this.handlers.delete(id))
                    this.disconnectCount++;
            }
            emitLocation(loc) {
                this.location = loc;
                for (const { sig, cb } of [...this.handlers.values()]) {
                    if (sig === 'notify::location')
                        cb(this);
                }
            }
        }
        return {
            instances,
            Geoclue: {
                AccuracyLevel: { EXACT: 8 },
                Simple: FakeSimple,
            },
        };
    }

    // 1. Timeout during init_async cancels inner cancellable & ignores late init_async completion
    {
        const fake = makeFakeGeoclueModule();
        let caught = null;
        const p = locateWithGeoclue(fake.Geoclue, { desktopId: DEFAULT_DESKTOP_ID, timeoutMs: 5000 })
            .catch(err => { caught = err; });
        const inst = fake.instances[0];
        check('locateWithGeoclue passes a Gio.Cancellable to init_async and arms 1 timer',
            inst.initCancellable instanceof Gio.Cancellable
            && !inst.initCancellable.is_cancelled()
            && tc.pendingTimers() === 1);

        await tc.advanceAsync(5000);
        await p;
        // Simulate late init_async callback arriving after timeout
        inst.initCallback(inst, {});
        check('timeout during init_async cancels cancellable, rejects, drains timers, and ignores late callback',
            caught instanceof Error && /no fix within 5000ms/.test(caught.message)
            && inst.initCancellable.is_cancelled()
            && inst.connectCount === 0
            && inst.handlers.size === 0
            && tc.pendingTimers() === 0);
    }

    // 2. Timeout while waiting on notify::location disconnects signal cleanly
    {
        const fake = makeFakeGeoclueModule();
        let caught = null;
        const p = locateWithGeoclue(fake.Geoclue, { desktopId: DEFAULT_DESKTOP_ID, timeoutMs: 5000 })
            .catch(err => { caught = err; });
        const inst = fake.instances[0];
        inst.initCallback(inst, {}); // no location yet -> connects notify::location
        check('waiting for notify::location connects exactly 1 signal handler',
            inst.connectCount === 1 && inst.handlers.size === 1);

        await tc.advanceAsync(5000);
        await p;
        check('timeout while waiting on notify::location disconnects signal handler and drains timers',
            caught instanceof Error && /no fix within 5000ms/.test(caught.message)
            && inst.handlers.size === 0
            && inst.disconnectCount === 1
            && tc.pendingTimers() === 0);
    }

    // 3. External cancellable (LocationService mid-flight abort) disconnects notify::location immediately
    {
        const fake = makeFakeGeoclueModule();
        const { tc: tc2, bus } = makeHarness({ autoLocation: true });
        const loc = new LocationService(bus, {
            geoclue: {
                locate: opts => locateWithGeoclue(fake.Geoclue, opts),
            },
        });
        const startP = loc.start();
        await flushMicrotasks();
        const inst = fake.instances[0];
        inst.initCallback(inst, {}); // connected notify::location
        check('LocationService + locateWithGeoclue waiting on notify::location has active handler',
            inst.handlers.size === 1);

        loc.stop();
        await startP;
        await flushMicrotasks();
        check('LocationService.stop() cancels probe, disconnects notify::location, and drains all timers',
            inst.initCancellable.is_cancelled()
            && inst.handlers.size === 0
            && inst.disconnectCount === 1
            && tc2.pendingTimers() === 0);
        loc.destroy();
    }

    // 4. Delayed notify::location resolution disconnects handler and clears timeout
    {
        const tc3 = new TestClock(PINNED_NOW_MS, { timers: 'virtual' });
        setClock(tc3);
        const fake = makeFakeGeoclueModule();
        const p = locateWithGeoclue(fake.Geoclue, { desktopId: DEFAULT_DESKTOP_ID, timeoutMs: 5000 });
        const inst = fake.instances[0];
        inst.initCallback(inst, {});
        inst.emitLocation({ latitude: 37.7749, longitude: -122.4194 });
        const coords = await p;
        check('notify::location delivery resolves coords, disconnects signal, and clears timer',
            coords.latitude === 37.7749 && coords.longitude === -122.4194
            && inst.handlers.size === 0 && inst.disconnectCount === 1
            && tc3.pendingTimers() === 0);
    }
}
} finally {
    resetTransport();
    resetClock();
    rmrf(rootTmp);
}

finish('LOCATION');
