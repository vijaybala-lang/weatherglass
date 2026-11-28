// t0-city-time.js — Hermetic city-local time verification and REGRESSION LOCK
// for the 15-minute floored clock (design-doc.md §4.4, §7.3).
// Re-runs all three provider fixtures in subprocesses under TZ=America/Los_Angeles
// and TZ=Asia/Tokyo and asserts byte-identical output, minute-exact clocks and
// now-fraction for +05:30 and +05:45, day boundaries, and both Los Angeles 2026
// DST transitions on cached forecast entries.

import GLib from 'gi://GLib?version=2.0';
import System from 'system';
import { section, check, finish } from './lib/harness.js';
import { FixtureTransport } from './lib/fixture-transport.js';
import { TestClock } from './lib/fake-clock.js';
import { setTransport, resetTransport } from '../src/http.js';
import { setClock, resetClock } from '../src/clock.js';
import {
    cityWallMs, cityNowIso, cityToday, daySlice, naiveMs, wallNaiveStamp,
} from '../src/timezone.js';
import { fetchCityForecast } from '../src/providers/index.js';
import { openMeteoAdapter } from '../src/providers/open-meteo.js';

const THIS_FILE = GLib.filename_from_uri(import.meta.url)[0];
const HERE = THIS_FILE.replace(/[^/]+$/, '');
const FIX_DIR = `${HERE}fixtures/providers`;
const DEFAULT_DIR = `${HERE}fixtures/default`;

function readJson(relPath) {
    const [ok, bytes] = GLib.file_get_contents(`${FIX_DIR}/${relPath}`);
    if (!ok) throw new Error(`Unable to read fixture: ${relPath}`);
    return JSON.parse(new TextDecoder().decode(bytes));
}

const MANIFEST = readJson('MANIFEST.json');
// Pin a non-15-minute-aligned UTC instant (09:10:37Z) so any 15-minute floor
// defect immediately diverges from the true city-local minute!
const PINNED_MS = MANIFEST.pinnedNowMs;

function alertRoutes() {
    return [
        { match: 'api.weather.gov/alerts/active', file: `${DEFAULT_DIR}/alerts-nws-empty.json` },
        { match: 'api.met.no/weatherapi/metalerts', file: `${DEFAULT_DIR}/alerts-met-empty.json` },
        { match: 'geo.weather.gc.ca/geomet', file: `${DEFAULT_DIR}/alerts-eccc-empty.json` },
        { match: 'feeds.meteoalarm.org/feeds/meteoalarm-legacy-atom-', file: `${DEFAULT_DIR}/alerts-meteoalarm-empty.xml` },
    ];
}

async function computeAllProviderSnapshots() {
    const tc = new TestClock(PINNED_MS);
    setClock(tc);

    const sfPts = readJson('noaa-nws/san-francisco/points.json');
    const sfHourly = readJson('noaa-nws/san-francisco/hourly.json');
    const sfDaily = readJson('noaa-nws/san-francisco/daily.json');
    const sfStations = readJson('noaa-nws/san-francisco/stations.json');
    const sfObs = readJson('noaa-nws/san-francisco/obs.json');

    const scenarios = [
        {
            key: 'om-san-francisco',
            provider: 'open-meteo',
            city: { id: 'sf', name: 'San Francisco', countryCode: 'US', latitude: 37.7749, longitude: -122.4194, timezone: 'America/Los_Angeles' },
            routes: [{ match: 'api.open-meteo.com/v1/forecast', file: `${FIX_DIR}/open-meteo/best_match-san-francisco.json` }],
        },
        {
            key: 'om-bengaluru',
            provider: 'open-meteo',
            city: { id: 'blr', name: 'Bengaluru', countryCode: 'IN', latitude: 12.9716, longitude: 77.5946, timezone: 'Asia/Kolkata' },
            routes: [{ match: 'api.open-meteo.com/v1/forecast', file: `${FIX_DIR}/open-meteo/best_match-bengaluru.json` }],
        },
        {
            key: 'om-kathmandu',
            provider: 'open-meteo',
            city: { id: 'ktm', name: 'Kathmandu', countryCode: 'NP', latitude: 27.7172, longitude: 85.3240, timezone: 'Asia/Kathmandu' },
            routes: [{ match: 'api.open-meteo.com/v1/forecast', file: `${FIX_DIR}/open-meteo/best_match-kathmandu.json` }],
        },
        {
            key: 'om-tokyo',
            provider: 'open-meteo',
            city: { id: 'tyo', name: 'Tokyo', countryCode: 'JP', latitude: 35.6895, longitude: 139.6917, timezone: 'Asia/Tokyo' },
            routes: [{ match: 'api.open-meteo.com/v1/forecast', file: `${FIX_DIR}/open-meteo/best_match-tokyo.json` }],
        },
        {
            key: 'met-oslo',
            provider: 'met-norway',
            city: { id: 'osl', name: 'Oslo', countryCode: 'NO', latitude: 59.9139, longitude: 10.7522, timezone: 'Europe/Oslo' },
            routes: [{ match: 'api.met.no/weatherapi/locationforecast/2.0/complete', file: `${FIX_DIR}/met-norway/oslo.json` }],
        },
        {
            key: 'met-kathmandu',
            provider: 'met-norway',
            city: { id: 'ktm', name: 'Kathmandu', countryCode: 'NP', latitude: 27.7172, longitude: 85.3240, timezone: 'Asia/Kathmandu' },
            routes: [{ match: 'api.met.no/weatherapi/locationforecast/2.0/complete', file: `${FIX_DIR}/met-norway/kathmandu.json` }],
        },
        {
            key: 'met-tokyo',
            provider: 'met-norway',
            city: { id: 'tyo', name: 'Tokyo', countryCode: 'JP', latitude: 35.6895, longitude: 139.6917, timezone: 'Asia/Tokyo' },
            routes: [{ match: 'api.met.no/weatherapi/locationforecast/2.0/complete', file: `${FIX_DIR}/met-norway/tokyo.json` }],
        },
        {
            key: 'met-tromso',
            provider: 'met-norway',
            city: { id: 'tos', name: 'Tromsø', countryCode: 'NO', latitude: 69.6492, longitude: 18.9553, timezone: 'Europe/Oslo' },
            routes: [{ match: 'api.met.no/weatherapi/locationforecast/2.0/complete', file: `${FIX_DIR}/met-norway/tromso.json` }],
        },
        {
            key: 'nws-san-francisco',
            provider: 'noaa-nws',
            city: { id: 'sf', name: 'San Francisco', countryCode: 'US', latitude: 37.7749, longitude: -122.4194, timezone: 'America/Los_Angeles' },
            routes: [
                { match: 'api.weather.gov/points/37.7749,-122.4194', json: sfPts },
                { match: sfPts.properties.forecastHourly, json: sfHourly },
                { match: sfPts.properties.forecast, json: sfDaily },
                { match: sfPts.properties.observationStations, json: sfStations },
                { match: 'api.weather.gov/stations/SFOC1/observations/latest', json: sfObs },
            ],
        },
    ];

    const out = {};
    for (const s of scenarios) {
        const ft = new FixtureTransport({ clock: tc, routes: [...s.routes, ...alertRoutes()] });
        setTransport(ft);
        const { data } = await fetchCityForecast(s.city, { provider: s.provider });
        const wall = cityWallMs(data.tz, PINNED_MS);
        const slice0 = daySlice(data.hourly, data.daily, 0, wall);
        const slice1 = daySlice(data.hourly, data.daily, 1, wall);
        out[s.key] = {
            data,
            nowIso: cityNowIso(data.tz, PINNED_MS),
            today: cityToday(data.tz, PINNED_MS),
            slice0Times: slice0.time,
            slice0NowFrac: slice0.nowFrac,
            slice1Times: slice1.time,
        };
    }

    resetTransport();
    resetClock();
    return out;
}

// Subprocess dump mode used to compare outputs under foreign TZ env vars
const args = typeof ARGV !== 'undefined' ? ARGV : [];
if (args.includes('--dump')) {
    const snap = await computeAllProviderSnapshots();
    print(JSON.stringify(snap));
    System.exit(0);
}

function runSubprocessWithTz(tzValue) {
    const envp = GLib.environ_setenv(GLib.get_environ(), 'TZ', tzValue, true);
    const [ok, outBytes, errBytes, status] = GLib.spawn_sync(
        null, ['gjs', '-m', THIS_FILE, '--dump'], envp,
        GLib.SpawnFlags.SEARCH_PATH, null);
    const stdout = new TextDecoder().decode(outBytes ?? new Uint8Array()).trim();
    const stderr = new TextDecoder().decode(errBytes ?? new Uint8Array()).trim();
    return { ok, status, stdout, stderr };
}

// ---------------------------------------------------------------------------
section('Hermetic subprocess parity: TZ=America/Los_Angeles vs TZ=Asia/Tokyo');

const laRun = runSubprocessWithTz('America/Los_Angeles');
const tyoRun = runSubprocessWithTz('Asia/Tokyo');

check('subprocess under TZ=America/Los_Angeles exited cleanly',
    laRun.ok && laRun.status === 0 && laRun.stdout.length > 0, laRun.stderr);
check('subprocess under TZ=Asia/Tokyo exited cleanly',
    tyoRun.ok && tyoRun.status === 0 && tyoRun.stdout.length > 0, tyoRun.stderr);
check('ALL provider fixtures produce byte-identical output under TZ=America/Los_Angeles and TZ=Asia/Tokyo',
    laRun.stdout === tyoRun.stdout,
    laRun.stdout === tyoRun.stdout ? '' : `lenLA=${laRun.stdout.length} lenTYO=${tyoRun.stdout.length}`);

const snapshots = JSON.parse(laRun.stdout);

// ---------------------------------------------------------------------------
section('REGRESSION LOCK: minute-exact clock (never floored to 15-min current.time)');

{
    // At PINNED_MS = 2026-11-28T09:10:37Z:
    //   SF (-08:00)  -> 2026-11-28T01:10  (Open-Meteo current.time was floored to 01:00!)
    //   BLR (+05:30) -> 2026-11-28T14:40  (Open-Meteo current.time was floored to 14:30!)
    //   KTM (+05:45) -> 2026-11-28T14:55  (Open-Meteo current.time was floored to 14:45!)
    //   TYO (+09:00) -> 2026-11-28T18:10  (Open-Meteo current.time was floored to 18:00!)
    const rawSf = readJson('open-meteo/best_match-san-francisco.json');
    const rawBlr = readJson('open-meteo/best_match-bengaluru.json');
    const rawKtm = readJson('open-meteo/best_match-kathmandu.json');

    check('fixtures themselves exhibit Open-Meteo 15-min floored current.time',
        rawSf.current.time.endsWith(':00')
        && rawBlr.current.time.endsWith(':30')
        && rawKtm.current.time.endsWith(':45'),
        `sf=${rawSf.current.time} blr=${rawBlr.current.time} ktm=${rawKtm.current.time}`);

    const tc = new TestClock(PINNED_MS);
    setClock(tc);

    check('REGRESSION LOCK: SF clock is minute-exact 01:10 (not floored 01:00)',
        cityNowIso(snapshots['om-san-francisco'].data.tz) === '2026-11-28T01:10',
        cityNowIso(snapshots['om-san-francisco'].data.tz));
    check('REGRESSION LOCK: Bengaluru (+05:30) clock is minute-exact 14:40 (not floored 14:30)',
        cityNowIso(snapshots['om-bengaluru'].data.tz) === '2026-11-28T14:40',
        cityNowIso(snapshots['om-bengaluru'].data.tz));
    check('REGRESSION LOCK: Kathmandu (+05:45) clock is minute-exact 14:55 (not floored 14:45)',
        cityNowIso(snapshots['om-kathmandu'].data.tz) === '2026-11-28T14:55',
        cityNowIso(snapshots['om-kathmandu'].data.tz));
    check('REGRESSION LOCK: Tokyo (+09:00) clock is minute-exact 18:10 (not floored 18:00)',
        cityNowIso(snapshots['om-tokyo'].data.tz) === '2026-11-28T18:10',
        cityNowIso(snapshots['om-tokyo'].data.tz));

    // Advance TestClock by 7 minutes without refetching: clock advances minute-for-minute
    tc.advance(7 * 60_000);
    check('clock advances minute-exact without re-fetching (+7 min)',
        cityNowIso(snapshots['om-san-francisco'].data.tz) === '2026-11-28T01:17'
        && cityNowIso(snapshots['om-bengaluru'].data.tz) === '2026-11-28T14:47'
        && cityNowIso(snapshots['om-kathmandu'].data.tz) === '2026-11-28T15:02');

    // Also verify no current.timeIso clock field exists on schema-2 forecasts
    check('canonical schema-2 forecast omits legacy current.timeIso clock field',
        !('timeIso' in snapshots['om-san-francisco'].data.current)
        && !('timeIso' in snapshots['met-kathmandu'].data.current)
        && !('timeIso' in snapshots['nws-san-francisco'].data.current));

    resetClock();
}

// ---------------------------------------------------------------------------
section('Fractional offsets (+05:30, +05:45): nowFrac and day boundaries');

{
    // Bengaluru (+05:30) on Open-Meteo: now = 2026-11-28T14:40
    const blr = snapshots['om-bengaluru'];
    const blrFirst = naiveMs(blr.slice0Times[0]);
    const blrLast = naiveMs(blr.slice0Times[blr.slice0Times.length - 1]);
    const blrNow = naiveMs('2026-11-28T14:40');
    const expectedBlrFrac = (blrNow - blrFirst) / (blrLast - blrFirst);
    check('Bengaluru (+05:30): nowFrac matches exact minute arithmetic',
        blr.slice0Times.length >= 24
        && Math.abs(blr.slice0NowFrac - expectedBlrFrac) < 1e-9,
        `got=${blr.slice0NowFrac} exp=${expectedBlrFrac}`);

    // Kathmandu (+05:45) on MET Norway: stamps end in :45, now = 2026-11-28T14:55
    const ktmMet = snapshots['met-kathmandu'];
    const ktmFirst = naiveMs(ktmMet.slice0Times[0]);
    const ktmLast = naiveMs(ktmMet.slice0Times[ktmMet.slice0Times.length - 1]);
    const ktmNow = naiveMs('2026-11-28T14:55');
    const expectedKtmFrac = (ktmNow - ktmFirst) / (ktmLast - ktmFirst);
    check('Kathmandu (+05:45) MET Norway: :45 stamps preserved and nowFrac exact',
        ktmMet.slice0Times[0].endsWith(':45')
        && Math.abs(ktmMet.slice0NowFrac - expectedKtmFrac) < 1e-9,
        `t0=${ktmMet.slice0Times[0]} got=${ktmMet.slice0NowFrac} exp=${expectedKtmFrac}`);

    // Day boundaries across zones at 2026-11-28T07:05Z (SF is Nov 27 23:05, Tokyo is Nov 28 16:05)
    const boundaryMs = Date.UTC(2026, 10, 28, 7, 5, 0);
    const tc = new TestClock(boundaryMs);
    setClock(tc);
    const sfTz = snapshots['om-san-francisco'].data.tz;
    const tyoTz = snapshots['om-tokyo'].data.tz;
    check('Day boundary: at 07:05Z SF is 2026-11-27 23:05 and Tokyo is 2026-11-28 16:05',
        cityToday(sfTz) === '2026-11-27'
        && cityNowIso(sfTz) === '2026-11-27T23:05'
        && cityToday(tyoTz) === '2026-11-28'
        && cityNowIso(tyoTz) === '2026-11-28T16:05');

    tc.advance(60 * 60_000); // 08:05Z -> SF crosses midnight to Nov 28 00:05
    check('Day boundary: advancing 1 h crosses SF midnight cleanly',
        cityToday(sfTz) === '2026-11-28' && cityNowIso(sfTz) === '2026-11-28T00:05');

    // Tomorrow slice stays strictly on calendar date daily[1].date
    check('daySlice(dayIndex=1) selects exact calendar date for all three providers',
        blr.slice1Times.every(t => t.startsWith(blr.data.daily[1].date))
        && ktmMet.slice1Times.every(t => t.startsWith(ktmMet.data.daily[1].date))
        && snapshots['nws-san-francisco'].slice1Times
            .every(t => t.startsWith(snapshots['nws-san-francisco'].data.daily[1].date)));

    resetClock();
}

// ---------------------------------------------------------------------------
section('Los Angeles 2026 DST transitions on a cached forecast entry');

{
    const rawSf = readJson('open-meteo/best_match-san-francisco.json');
    // Cached before spring-forward (PST, utcOffsetSec = -28800)
    const beforeSpringUtc = Date.UTC(2026, 2, 8, 9, 59, 0);  // 01:59 PST
    const atSpringUtc = Date.UTC(2026, 2, 8, 10, 0, 0);      // 03:00 PDT
    const cachedSpring = openMeteoAdapter.parse(rawSf, { nowMs: beforeSpringUtc });

    check('Spring-forward cache starts with PST offset (-28800 s)',
        cachedSpring.tz.iana === 'America/Los_Angeles' && cachedSpring.tz.utcOffsetSec === -28800);
    check('Spring-forward transition: cached entry jumps 01:59 -> 03:00 via tz.iana',
        cityNowIso(cachedSpring.tz, beforeSpringUtc) === '2026-03-08T01:59'
        && cityNowIso(cachedSpring.tz, atSpringUtc) === '2026-03-08T03:00'
        && wallNaiveStamp(cityWallMs(cachedSpring, atSpringUtc)) === '2026-03-08T03:00');

    // Cached before fall-back (PDT, utcOffsetSec = -25200)
    const beforeFallUtc = Date.UTC(2026, 10, 1, 8, 59, 0);   // 01:59 PDT
    const atFallUtc = Date.UTC(2026, 10, 1, 9, 0, 0);        // 01:00 PST
    const cachedFall = openMeteoAdapter.parse(rawSf, { nowMs: beforeFallUtc });

    check('Fall-back cache starts with PDT offset (-25200 s)',
        cachedFall.tz.iana === 'America/Los_Angeles' && cachedFall.tz.utcOffsetSec === -25200);
    check('Fall-back transition: cached entry repeats 01:59 -> 01:00 via tz.iana',
        cityNowIso(cachedFall.tz, beforeFallUtc) === '2026-11-01T01:59'
        && cityNowIso(cachedFall.tz, atFallUtc) === '2026-11-01T01:00'
        && wallNaiveStamp(cityWallMs(cachedFall, atFallUtc)) === '2026-11-01T01:00');
}

finish('CITY TIME');
