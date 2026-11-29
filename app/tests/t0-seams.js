// t0-seams.js — T0 verification for test seams S1 (http/FixtureTransport),
// S2 (clock/TestClock), i18n translator hook, S6 (startup marks), canonical
// schema-2 provider contract, Open-Meteo best_match adapter on default fixtures,
// stubs (cache/location), mechanical coordinator, and weather.js facade parity.

import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import { section, check, finish } from './lib/harness.js';
import { FixtureTransport, defaultFixtureRoutes } from './lib/fixture-transport.js';
import { TestClock } from './lib/fake-clock.js';
import {
    TransportError, HttpError, problemType, hostOf,
    setTransport, resetTransport, httpGet, httpGetText, httpGetJson,
} from '../src/http.js';
import { clock, setClock, resetClock } from '../src/clock.js';
import { Bus } from '../src/bus.js';
import {
    _, ngettext, pgettext, fmt, N_, setTranslator, resetTranslator, initI18n, DOMAIN,
} from '../src/i18n.js';
import { mark, marks, resetMarks, setStartupBus } from '../src/startup.js';
import { wmoInfo, sceneFor } from '../src/wmo.js';
import { relTime, uvBand, shortHourLabel, fmtTemp, fmtWind } from '../src/format.js';
import { activeAlerts, maxAlertLevel } from '../src/alerts.js';
import { geocode } from '../src/geocode.js';
import {
    FORECAST_SCHEMA, ATTRIBUTION, ATTRIBUTION_IDS, formatAttribution,
    CAPABILITIES, ProviderError, apparentTemp, precipProbFrom, validateForecast,
} from '../src/providers/contract.js';
import {
    PROVIDER_IDS, OM_MODELS, classifyNwsPointsFailure, fetchCityForecast,
} from '../src/providers/index.js';
import { openMeteoAdapter } from '../src/providers/open-meteo.js';
import { CacheStore, entryIsUsable, hydrateEntry, CACHE_VERSION, MAX_AGE_MS } from '../src/cache.js';
import { LocationService, MY_LOCATION_ID } from '../src/location.js';
import { Forecasts } from '../src/coordinator.js';
import * as W from '../src/weather.js';

const HERE = GLib.filename_from_uri(import.meta.url)[0].replace(/[^/]+$/, '');
const FIXTURES_DIR = `${HERE}fixtures/default`;
const MANIFEST = JSON.parse(
    new TextDecoder().decode(GLib.file_get_contents(`${FIXTURES_DIR}/MANIFEST.json`)[1]));

// Isolate XDG_CONFIG_HOME and XDG_CACHE_HOME immediately so standalone invocations
// can never read or mutate the host user's ~/.config or ~/.cache.
const rootTmp = GLib.dir_make_tmp('wg-t0-seams-XXXXXX');
const xdgCacheTmp = GLib.build_filenamev([rootTmp, 'xdg-cache']);
GLib.setenv('XDG_CONFIG_HOME', GLib.build_filenamev([rootTmp, 'xdg-cfg']), true);
GLib.setenv('XDG_CACHE_HOME', xdgCacheTmp, true);

function rmrf(path) {
    try {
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
    } catch {
        // best effort temp cleanup
    }
}

try {
// ---------------------------------------------------------------------------
section('S1: http.js & FixtureTransport');

{
    const tc = new TestClock(MANIFEST.pinnedNowMs);
    const invalidPointBody = JSON.stringify({
        type: 'https://api.weather.gov/problems/InvalidPoint',
        title: 'Data Unavailable For Requested Point',
        status: 404,
    });
    const ft = new FixtureTransport({
        clock: tc,
        routes: [
            {
                match: 'https://api.weather.gov/points/35.6895,139.6917',
                status: 404,
                body: invalidPointBody,
                headers: { 'Content-Type': 'application/problem+json' },
            },
            {
                match: 'https://example.test/held',
                status: 200,
                json: { ok: true },
                hold: true,
            },
            {
                match: 'https://example.test/bad-json',
                status: 200,
                body: '<html>not json</html>',
            },
            {
                match: 'https://example.test/once',
                status: 200,
                body: 'first',
                times: 1,
            },
            {
                match: 'https://example.test/once',
                status: 503,
                body: 'second',
            },
            {
                match: 'https://example.test/timeout',
                error: 'timeout',
            },
        ],
    });
    setTransport(ft);

    check('hostOf extracts hostname only',
        hostOf('https://api.open-meteo.com/v1/forecast?latitude=37.77&longitude=-122.42') === 'api.open-meteo.com');

    let err404 = null;
    try {
        await httpGetJson('https://api.weather.gov/points/35.6895,139.6917?secret=1');
    } catch (e) {
        err404 = e;
    }
    check('404 throws HttpError with status and body preserved',
        err404 instanceof HttpError && err404.status === 404 && err404.body === invalidPointBody);
    check('problemType extracts NWS InvalidPoint type',
        problemType(err404.body) === 'https://api.weather.gov/problems/InvalidPoint');
    check('HttpError message names host only, never coordinates/query',
        err404.message.includes('api.weather.gov') && !err404.message.includes('35.6895') && !err404.message.includes('secret'));
    check('classifyNwsPointsFailure identifies InvalidPoint 404 as out-of-coverage',
        classifyNwsPointsFailure(err404) === 'out-of-coverage');
    check('classifyNwsPointsFailure treats other 404 as transient',
        classifyNwsPointsFailure(new HttpError(404, 'https://api.weather.gov/points/1,2', '{"type":"other"}')) === 'transient');
    check('classifyNwsPointsFailure treats 403/429/500/TransportError as transient',
        classifyNwsPointsFailure(new HttpError(403, 'https://api.weather.gov/points/1,2', invalidPointBody)) === 'transient'
        && classifyNwsPointsFailure(new HttpError(429, 'https://api.weather.gov/points/1,2', '')) === 'transient'
        && classifyNwsPointsFailure(new TransportError('timeout', 'https://api.weather.gov/points/1,2')) === 'transient');

    const res404 = await httpGet('https://api.weather.gov/points/35.6895,139.6917', { accept: [200, 404] });
    check('httpGet accept:[200,404] resolves with status, body, lowercase headers',
        res404.status === 404 && res404.body === invalidPointBody
        && res404.headers['content-type'] === 'application/problem+json');

    let badJsonErr = null;
    try {
        await httpGetJson('https://example.test/bad-json');
    } catch (e) {
        badJsonErr = e;
    }
    check('httpGetJson invalid JSON throws HttpError status 0 preserving body',
        badJsonErr instanceof HttpError && badJsonErr.status === 0
        && badJsonErr.body === '<html>not json</html>');

    const first = await httpGetText('https://example.test/once');
    let secondErr = null;
    try { await httpGetText('https://example.test/once'); } catch (e) { secondErr = e; }
    check('route times:1 falls through on second call',
        first === 'first' && secondErr instanceof HttpError && secondErr.status === 503);

    let timeoutErr = null;
    try { await httpGetText('https://example.test/timeout?lat=12.3'); } catch (e) { timeoutErr = e; }
    check('route error:timeout rejects with TransportError(timeout) naming host only',
        timeoutErr instanceof TransportError && timeoutErr.kind === 'timeout'
        && timeoutErr.message.includes('example.test') && !timeoutErr.message.includes('12.3'));

    const beforeResolved = ft.resolvedCount();
    const heldPromise = httpGetJson('https://example.test/held');
    check('held request does not increment resolvedCount',
        ft.resolvedCount() === beforeResolved && ft.heldCount() === 1
        && ft.requestsTo('example.test/held')[0].outcome === 'held');
    const released = ft.release('example.test/held');
    const heldData = await heldPromise;
    check('release() settles held request and increments resolvedCount',
        released === 1 && heldData.ok === true && ft.resolvedCount() === beforeResolved + 1
        && ft.requestsTo('example.test/held')[0].outcome === 'ok');

    let unmatchedErr = null;
    try { await httpGetText('https://never-registered.invalid/path'); } catch (e) { unmatchedErr = e; }
    const unLog = ft.requestsTo('never-registered.invalid');
    check('unmatched URL rejects TransportError(network) and logs unmatched',
        unmatchedErr instanceof TransportError && unmatchedErr.kind === 'network'
        && unLog.length === 1 && unLog[0].outcome === 'unmatched');

    resetTransport();
}

// ---------------------------------------------------------------------------
section('S2: clock.js & TestClock');

{
    const t0 = Date.UTC(2026, 10, 28, 7, 5, 0);
    const tc = new TestClock(t0, { timers: 'virtual' });
    setClock(tc);

    check('clock.now() tracks TestClock', clock.now() === t0);
    const m0 = clock.monoUs();
    const order = [];
    const id1 = clock.setTimeout(500, () => order.push('a'));
    const id2 = clock.setTimeout(200, () => order.push('b'));
    const id3 = clock.setTimeout(300, () => order.push('canceled'));
    clock.clearTimeout(id3);
    check('pendingTimers counts active timers accurately', tc.pendingTimers() === 2);

    tc.advance(250);
    check('advance(250) fires 200ms timer only and advances wall+mono',
        order.join(',') === 'b' && clock.now() === t0 + 250
        && clock.monoUs() === m0 + 250_000 && tc.pendingTimers() === 1);

    tc.advance(300);
    check('advance(300) fires 500ms timer and drains pendingTimers to 0',
        order.join(',') === 'b,a' && tc.pendingTimers() === 0 && id1 !== id2);

    let ticks = 0;
    const iv = clock.setInterval(100, () => { ticks++; });
    tc.advance(350);
    clock.clearInterval(iv);
    tc.advance(300);
    check('setInterval fires 3 times in 350ms and stops after clearInterval',
        ticks === 3 && tc.pendingTimers() === 0);

    let woke = false;
    const p = clock.sleep(1000).then(() => { woke = true; });
    await tc.advanceAsync(999);
    check('sleep(1000) not yet resolved at 999ms', !woke);
    await tc.advanceAsync(1);
    await p;
    check('sleep(1000) resolves at 1000ms', woke && tc.pendingTimers() === 0);

    const rtc = new TestClock(t0, { timers: 'real' });
    setClock(rtc);
    let realFired = false;
    rtc.setTimeout(60_000, () => { realFired = true; });
    const realCancelId = rtc.setTimeout(60_000, () => { realFired = 'bad'; });
    rtc.clearTimeout(realCancelId);
    check('real mode tracks pendingTimers', rtc.pendingTimers() === 1);
    rtc.advance(60_000);
    check('real mode advance fires due timer and cleans up GLib sources',
        realFired === true && rtc.pendingTimers() === 0);
    rtc.clearAll();

    resetClock();
    check('resetClock restores real wall clock', clock.now() > 1_700_000_000_000);
}

// ---------------------------------------------------------------------------
section('i18n.js & translator seam');

{
    initI18n();
    check('i18n domain is weatherglass', DOMAIN === 'weatherglass');
    check('default _ and N_ pass through English', _('Clear sky') === 'Clear sky' && N_('Rain') === 'Rain');
    check('default ngettext handles singular and plural',
        ngettext('{n} hour ago', '{n} hours ago', 1) === '{n} hour ago'
        && ngettext('{n} hour ago', '{n} hours ago', 3) === '{n} hours ago');
    check('default pgettext returns string', pgettext('compass', 'N') === 'N');
    check('fmt substitutes named variables including 0 and keeps unknown tokens',
        fmt('{city}: {n}° {keep}', { city: 'Tokyo', n: 0 }) === 'Tokyo: 0° {keep}');

    setTranslator(s => `[${s}]`);
    check('setTranslator(fn) intercepts _(), wmoInfo(), uvBand(), relTime()',
        _('Hello') === '[Hello]'
        && wmoInfo(0).desc === '[Clear sky]'
        && uvBand(2).label === '[Low]'
        && relTime(1000, 1000) === '[just now]');
    check('setTranslator preserves fmt placeholders when wrapper keeps them',
        fmt(_('Removed {city}'), { city: 'London' }) === '[Removed London]');

    setTranslator({
        gettext: s => `G:${s}`,
        ngettext: (s, p, n) => `N:${n === 1 ? s : p}`,
        pgettext: (ctx, s) => `P:${ctx}:${s}`,
    });
    check('setTranslator(obj) routes gettext, ngettext, pgettext separately',
        _('A') === 'G:A' && ngettext('1x', '2x', 2) === 'N:2x' && pgettext('c', 'N') === 'P:c:N');

    resetTranslator();
    check('resetTranslator restores English pass-through', _('Clear sky') === 'Clear sky');
}

// ---------------------------------------------------------------------------
section('S6: startup.js marks');

{
    const tc = new TestClock(MANIFEST.pinnedNowMs);
    setClock(tc);
    resetMarks();
    const bus = new Bus();
    const seen = [];
    bus.on('startup-mark', (name, detail) => seen.push({ name, detail }));
    setStartupBus(bus);

    mark('process-start');
    tc.advance(42);
    mark('window-mapped');
    tc.advance(18);
    mark('first-content', { contentSource: 'cache', cityId: 'c1' });

    const list = marks();
    check('marks() records 3 marks with advancing monoUs and detail',
        list.length === 3
        && list[0].name === 'process-start'
        && list[1].monoUs - list[0].monoUs === 42_000
        && list[2].name === 'first-content'
        && list[2].contentSource === 'cache'
        && list[2].cityId === 'c1');
    check('mark() emits startup-mark on bus',
        seen.length === 3 && seen[2].name === 'first-content' && seen[2].detail.contentSource === 'cache');

    const probeScript = `
        import { mark } from 'file://${HERE}../src/startup.js';
        mark('first-content', { contentSource: 'cache', cityId: 'c1' });
    `;
    const tmpFile = GLib.build_filenamev([GLib.get_tmp_dir(), `wg-mark-test-${GLib.uuid_string_random()}.js`]);
    GLib.file_set_contents(tmpFile, probeScript);
    try {
        const envp = GLib.get_environ();
        const envWithFlag = GLib.environ_setenv(envp, 'WEATHERGLASS_STARTUP_MARKS', '1', true);
        const [ok, _out, errBytes, status] = GLib.spawn_sync(
            null, ['gjs', '-m', tmpFile], envWithFlag,
            GLib.SpawnFlags.SEARCH_PATH, null);
        const errText = new TextDecoder().decode(errBytes ?? new Uint8Array());
        check('WEATHERGLASS_STARTUP_MARKS=1 writes WG-MARK line to stderr',
            ok && status === 0
            && /^WG-MARK first-content \d+ \{"contentSource":"cache","cityId":"c1"\}/m.test(errText),
            errText.trim());
    } finally {
        GLib.unlink(tmpFile);
    }

    setStartupBus(null);
    resetMarks();
    resetClock();
}

// ---------------------------------------------------------------------------
section('Provider contract, default fixtures & schema-2 normalization');

{
    const tc = new TestClock(MANIFEST.pinnedNowMs);
    setClock(tc);
    const ft = new FixtureTransport({ routes: defaultFixtureRoutes(), clock: tc });
    setTransport(ft);

    check('PROVIDER_IDS and OM_MODELS match design-doc §4.6',
        PROVIDER_IDS.join(',') === 'open-meteo,met-norway,noaa-nws' && OM_MODELS.length === 8);
    check('CAPABILITIES covers all three providers',
        PROVIDER_IDS.every(id => CAPABILITIES[id] && Object.keys(CAPABILITIES[id]).length >= 30));
    check('ATTRIBUTION defines all 5 ids and formats cleanly',
        ATTRIBUTION_IDS.length === 5
        && formatAttribution('open-meteo-nws-fallback').includes('outside NWS coverage')
        && formatAttribution('open-meteo-model-fallback', { model: 'ECMWF' }).includes('ECMWF'));
    check('apparentTemp formula and null handling',
        apparentTemp(null, 50, 10) === null
        && Math.abs(apparentTemp(25, 60, 10) - 25.31) < 0.05,
        `got ${apparentTemp(25, 60, 10)}`);
    check('precipProbFrom matches pinned extension formula',
        precipProbFrom(0, 50) === 20 && precipProbFrom(1.0, 0) === 78);

    const pe = new ProviderError('rate-limited', { provider: 'noaa-nws', host: 'api.weather.gov', status: 429 });
    check('ProviderError exposes kind/provider/host/status/userMessage',
        pe.kind === 'rate-limited' && pe.provider === 'noaa-nws'
        && pe.host === 'api.weather.gov' && pe.status === 429
        && pe.userMessage.includes('api.weather.gov'));

    const defaultCities = [
        { id: 'c1', name: 'Bengaluru', admin1: 'Karnataka', countryCode: 'IN', latitude: 12.9716, longitude: 77.5946 },
        { id: 'c2', name: 'San Francisco', admin1: 'California', countryCode: 'US', latitude: 37.7749, longitude: -122.4194 },
        { id: 'c3', name: 'London', admin1: 'England', countryCode: 'GB', latitude: 51.5072, longitude: -0.1276 },
        { id: 'c4', name: 'Tokyo', admin1: 'Tokyo', countryCode: 'JP', latitude: 35.6895, longitude: 139.6917 },
    ];
    for (const city of defaultCities) {
        const res = await fetchCityForecast(city, { provider: 'open-meteo', omModel: 'best_match' });
        const errs = validateForecast(res.data);
        check(`fetchCityForecast(${city.name}) valid schema 2`,
            res.data.schema === FORECAST_SCHEMA && errs.length === 0
            && res.timezone === res.data.tz.iana
            && res.data.cityClockOffsetMs === res.data.tz.utcOffsetSec * 1000,
            errs.slice(0, 3).join('; '));
    }

    const rawTokyo = JSON.parse(
        new TextDecoder().decode(GLib.file_get_contents(`${FIXTURES_DIR}/tokyo.json`)[1]));
    const nullCodeRaw = JSON.parse(JSON.stringify(rawTokyo));
    nullCodeRaw.current.weather_code = null;
    nullCodeRaw.current.precipitation = null;
    nullCodeRaw.daily.weather_code[0] = null;
    const parsedNull = openMeteoAdapter.parse(nullCodeRaw, { nowMs: MANIFEST.pinnedNowMs });
    check('missing weather_code and precip stay null (never | 0) and sceneFor(null) is cloud/Unknown',
        parsedNull.current.code === null && parsedNull.current.precip === null
        && parsedNull.daily[0].code === null
        && sceneFor(null).scene === 'cloud' && sceneFor(null).desc === 'Unknown');

    // Unresolvable zone must throw ProviderError('timezone'), never guess.
    let tzErr = null;
    try {
        const badTzRaw = JSON.parse(JSON.stringify(rawTokyo));
        badTzRaw.timezone = 'Not/A_Zone';
        openMeteoAdapter.parse(badTzRaw, { nowMs: MANIFEST.pinnedNowMs });
    } catch (e) {
        tzErr = e;
    }
    check('openMeteoAdapter.parse throws ProviderError(timezone) when zone is invalid',
        tzErr instanceof ProviderError && tzErr.kind === 'timezone');

    // Trailing tail nulls past hourly horizon must not falsely flag hourly.precipProb as derived.
    const tailNullRaw = JSON.parse(JSON.stringify(rawTokyo));
    const tailIdx = 48;
    tailNullRaw.hourly.temperature_2m[tailIdx] = null;
    tailNullRaw.hourly.precipitation_probability[tailIdx] = null;
    const parsedTail = openMeteoAdapter.parse(tailNullRaw, { nowMs: MANIFEST.pinnedNowMs });
    check('hourly horizon trim happens before derived precipProb check',
        parsedTail.hourly.time.length === tailIdx
        && !parsedTail.meta.derived.includes('hourly.precipProb'));

    // validateForecast catches bad IANA zone and ragged hourly arrays.
    const badForecast = JSON.parse(JSON.stringify(parsedNull));
    badForecast.tz.iana = 'Mars/Olympus';
    badForecast.hourly.temp.pop();
    const badErrs = validateForecast(badForecast);
    check('validateForecast flags invalid zone and ragged hourly arrays',
        badErrs.some(e => e.includes('tz.iana')) && badErrs.some(e => e.includes('ragged length')));

    const hits = await geocode('Berlin');
    check('geocode() uses http.js and returns timezone',
        hits.length >= 1 && hits[0].name === 'Berlin' && hits[0].timezone === 'Europe/Berlin');

    check('null formatters render em dash',
        fmtTemp(null, 'metric') === '—' && fmtWind(null, 'metric') === '—');
    check('shortHourLabel prints minutes only when non-00',
        shortHourLabel('2026-10-14T05:00', false) === '05'
        && shortHourLabel('2026-10-14T05:45', false) === '05:45'
        && shortHourLabel('2026-10-14T15:00', true) === '3p'
        && shortHourLabel('2026-10-14T15:30', true) === '3:30p');

    const sampleAlerts = [
        { id: 'exp', level: 3, startsAt: '2026-11-27T00:00', endsAt: '2026-11-28T06:00' },
        { id: 'act1', level: 1, startsAt: '2026-11-28T01:00', endsAt: '2026-11-28T12:00' },
        { id: 'act2', level: 2, startsAt: '2026-11-28T02:00', endsAt: null },
    ];
    check('activeAlerts & maxAlertLevel filter expired alerts',
        activeAlerts(sampleAlerts, '2026-11-28T07:00').length === 2
        && maxAlertLevel(sampleAlerts, '2026-11-28T07:00') === 2
        && maxAlertLevel([sampleAlerts[0]], '2026-11-28T07:00') === 0);

    const cache = new CacheStore({ path: null });
    check('CacheStore stub exposes full API',
        CACHE_VERSION === 1 && MAX_AGE_MS === 48 * 3600e3
        && cache.load().entries === 0 && cache.pendingWrite === false);
    const entry = {
        requestedProvider: 'open-meteo', requestedOmModel: 'best_match',
        cityKey: '35690,139692', fetchedAtWallMs: MANIFEST.pinnedNowMs, data: parsedNull,
    };
    cache.put('c4', entry);
    const taken = cache.take('c4');
    check('CacheStore take/restore and entryIsUsable/hydrateEntry work',
        taken === entry && cache.get('c4') === null
        && entryIsUsable(entry, { nowMs: MANIFEST.pinnedNowMs + 60_000, provider: 'open-meteo', omModel: 'best_match', cityKey: '35690,139692' }).ok
        && hydrateEntry(entry, { nowMs: MANIFEST.pinnedNowMs }) !== null);
    cache.restore('c4', taken);
    cache.setMyLocation({ latitude: 1, longitude: 2 });
    cache.clear();
    check('CacheStore clear() empties entries while keeping myLocation',
        cache.get('c4') === null && cache.getMyLocation()?.latitude === 1);
    check('CacheStore({ path: null }) stays strictly in-memory without touching XDG_CACHE_HOME',
        cache.path === null && cache.pendingWrite === false
        && !GLib.file_test(GLib.build_filenamev([xdgCacheTmp, 'weatherglass', 'cache.json']), GLib.FileTest.EXISTS));

    const bus = new Bus();
    const loc = new LocationService(bus);
    check('LocationService stub starts off with city() null and MY_LOCATION_ID @me',
        MY_LOCATION_ID === '@me' && loc.state.status === 'off' && loc.city() === null);

    bus.config = {
        cities: [defaultCities[0]],
        provider: 'open-meteo',
        omModel: 'best_match',
        refreshMinutes: 15,
    };
    const coord = new Forecasts(bus);
    check('coordinator initial getState includes source:null and fetching:false',
        coord.getState('c1').source === null && coord.getState('c1').fetching === false
        && coord.hydrateFromCache() === 0);
    const kickP = coord.kick('c1');
    await tc.advanceAsync(2000);
    await kickP;
    await coord.settled();
    const st = coord.getState('c1');
    check('coordinator fetches via fetchCityForecast and records source:network',
        st.data?.schema === 2 && st.source === 'network' && st.fetching === false && st.at === MANIFEST.pinnedNowMs);

    const expectedLegacyExports = [
        'OPEN_METEO_FORECAST_API', 'OPEN_METEO_GEOCODING_API', 'NOAA_NWS_API', 'MET_ALERTS_API',
        'USER_AGENT', 'brandTexture', 'FORECAST_DAYS', 'HTTP_TIMEOUT_SEC', 'NOW_BACKFILL_HOURS',
        'forecastUrl', 'fetchForecast', 'normalize', 'parseNwsAlerts', 'parseMetAlerts',
        'pointInPolygon', 'parseEcccAlerts', 'parseCapAlerts', 'alertMatchesPoint', 'mergeAlerts',
        'alertOverlapsDay', 'alertsForDay', 'alertUrl', 'ALERT_SOURCES', 'geocode', 'locationLabel',
        'WMO', 'wmoInfo', 'variantForCode', 'sceneFor', 'deriveScene', 'precipIntensity',
        'WINDY_THRESHOLD_KMH', 'effectiveScene', 'cityWallMs', 'daySlice', 'fmtTemp', 'fmtWind',
        'fmtPressure', 'fmtVisibility', 'fmtPrecipRate', 'fmtPrecipTotal', 'fmtDuration',
        'compass', 'uvBand', 'fmtClock', 'fmtDayStamp', 'fmtLocalIso', 'shortHourLabel',
        'dayName', 'sunGeometry', 'sunShade', 'SYNODIC_MONTH_DAYS', 'NEW_MOON_EPOCH',
        'moonPhase', 'relTime', 'sleepSeconds', 'logw', 'logerr', 'Bus',
    ];
    const missingExports = expectedLegacyExports.filter(k => !(k in W));
    check('weather.js facade preserves every f7f1e2f export',
        missingExports.length === 0, `missing: ${missingExports.join(', ')}`);

    resetTransport();
    resetClock();
}
} finally {
    resetTransport();
    resetClock();
    rmrf(rootTmp);
}

finish('SEAMS');
