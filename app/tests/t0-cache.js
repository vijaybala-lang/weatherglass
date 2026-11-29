// t0-cache.js — Hermetic T0 suite for app/src/cache.js (design-doc.md §§3.2, 4.7).
// Tests entryIsUsable, hydrateEntry (alert expiry, midnight re-anchoring, almanac
// isDay, preserved fetchedAtWallMs, DST transitions inside cache window), CacheStore
// disk persistence (0700 dir, atomic temp-file-then-rename, 1000 ms debounce on
// TestClock, flushSync inside debounce, corrupt file backup/overwrite), NWS point
// TTLs (out 30 d, in 7 d), My Location fix, take/restore for Undo, gc, and clear.

import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import { section, check, finish } from './lib/harness.js';
import { TestClock } from './lib/fake-clock.js';
import { setClock, resetClock } from '../src/clock.js';
import { cityNowIso, cityToday } from '../src/timezone.js';
import { isDayAt } from '../src/almanac.js';
import { cityKey } from '../src/store.js';
import { openMeteoAdapter } from '../src/providers/open-meteo.js';
import { validateForecast } from '../src/providers/contract.js';
import {
    CACHE_VERSION,
    MAX_AGE_MS,
    WRITE_DEBOUNCE_MS,
    NWS_POINT_IN_TTL_MS,
    NWS_POINT_OUT_TTL_MS,
    MY_LOCATION_MAX_DELTA_DEG,
    entryIsUsable,
    nwsPointIsUsable,
    hydrateEntry,
    CacheStore,
} from '../src/cache.js';

const HERE = GLib.filename_from_uri(import.meta.url)[0].replace(/[^/]+$/, '');
const FIXTURES_DIR = `${HERE}fixtures/default`;
const MANIFEST = JSON.parse(
    new TextDecoder().decode(GLib.file_get_contents(`${FIXTURES_DIR}/MANIFEST.json`)[1]));

const enc = new TextEncoder();
const dec = new TextDecoder();

function readFixtureJson(name) {
    const [ok, bytes] = GLib.file_get_contents(`${FIXTURES_DIR}/${name}`);
    if (!ok) throw new Error(`Failed to read fixture ${name}`);
    return JSON.parse(dec.decode(bytes));
}

function writeRaw(path, data) {
    const f = Gio.File.new_for_path(path);
    GLib.mkdir_with_parents(f.get_parent().get_path(), 0o700);
    const bytes = typeof data === 'string' ? enc.encode(data) : data;
    f.replace_contents(bytes, null, false, Gio.FileCreateFlags.NONE, null);
}

function readBytes(path) {
    const [ok, bytes] = GLib.file_get_contents(path);
    if (!ok) throw new Error(`Failed to read ${path}`);
    return bytes;
}

function readJson(path) {
    return JSON.parse(dec.decode(readBytes(path)));
}

function listDir(dirPath) {
    const f = Gio.File.new_for_path(dirPath);
    if (!f.query_exists(null)) return [];
    const out = [];
    const en = f.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    let child;
    while ((child = en.next_file(null)) !== null)
        out.push(child.get_name());
    en.close(null);
    return out.sort();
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

const rootTmp = GLib.dir_make_tmp('wg-t0-cache-XXXXXX');
GLib.setenv('XDG_CACHE_HOME', GLib.build_filenamev([rootTmp, 'default-xdg']), true);

let subIdx = 0;
function mkTempDir(label) {
    const d = GLib.build_filenamev([rootTmp, `${++subIdx}-${label}`]);
    GLib.mkdir_with_parents(d, 0o700);
    return d;
}

const rawTokyo = readFixtureJson('tokyo.json');
const rawSf = readFixtureJson('san-francisco.json');
const rawLondon = readFixtureJson('london.json');

const TOKYO = {
    id: 'c-tokyo', name: 'Tokyo', latitude: 35.6895, longitude: 139.6917, timezone: 'Asia/Tokyo',
};
const SF = {
    id: 'c-sf', name: 'San Francisco', latitude: 37.7749, longitude: -122.4194, timezone: 'America/Los_Angeles',
};
const LONDON = {
    id: 'c-london', name: 'London', latitude: 51.5072, longitude: -0.1276, timezone: 'Europe/London',
};

function makeForecast(raw, city, nowMs, metaOverrides = {}) {
    return openMeteoAdapter.parse(raw, {
        latitude: city.latitude,
        longitude: city.longitude,
        tz: { iana: city.timezone, source: 'config' },
        nowMs,
        ...metaOverrides,
    });
}

function makeEntry(data, city, overrides = {}) {
    return {
        requestedProvider: data.meta.requestedProvider,
        requestedOmModel: data.meta.requestedOmModel,
        servedProvider: data.meta.servedProvider,
        servedOmModel: data.meta.servedOmModel,
        providerFallback: data.meta.providerFallback,
        modelFallback: data.meta.modelFallback,
        nwsOutOfCoverage: data.meta.nwsOutOfCoverage,
        cityKey: cityKey(city.latitude, city.longitude),
        fetchedAtWallMs: data.fetchedAtWallMs,
        data,
        ...overrides,
    };
}

try {
    // -----------------------------------------------------------------------
    section('Constants & entryIsUsable: age bounds and requested-signature rules');

    {
        const t0 = MANIFEST.pinnedNowMs;
        const tokyoData = makeForecast(rawTokyo, TOKYO, t0);
        const tokyoKey = cityKey(TOKYO.latitude, TOKYO.longitude);
        const entry = makeEntry(tokyoData, TOKYO);

        check('constants match design-doc §4.7',
            CACHE_VERSION === 1
            && MAX_AGE_MS === 48 * 3600e3
            && WRITE_DEBOUNCE_MS === 1000
            && NWS_POINT_IN_TTL_MS === 7 * 24 * 3600e3
            && NWS_POINT_OUT_TTL_MS === 30 * 24 * 3600e3
            && MY_LOCATION_MAX_DELTA_DEG === 0.05);

        check('age === 0 is usable',
            entryIsUsable(entry, { nowMs: t0, provider: 'open-meteo', omModel: 'best_match', cityKey: tokyoKey }).ok);

        check('age === 48 h exactly is usable',
            entryIsUsable(entry, { nowMs: t0 + MAX_AGE_MS, provider: 'open-meteo', omModel: 'best_match', cityKey: tokyoKey }).ok);

        const expired = entryIsUsable(entry, {
            nowMs: t0 + MAX_AGE_MS + 1, provider: 'open-meteo', omModel: 'best_match', cityKey: tokyoKey,
        });
        check('age > 48 h is a miss (expired)', !expired.ok && expired.reason === 'expired', JSON.stringify(expired));

        const rewound = entryIsUsable(entry, {
            nowMs: t0 - 1, provider: 'open-meteo', omModel: 'best_match', cityKey: tokyoKey,
        });
        check('age < 0 (clock rewound) is a miss', !rewound.ok && rewound.reason === 'clock-rewound', JSON.stringify(rewound));

        const provMismatch = entryIsUsable(entry, {
            nowMs: t0 + 60_000, provider: 'met-norway', omModel: 'best_match', cityKey: tokyoKey,
        });
        check('requestedProvider mismatch is a miss',
            !provMismatch.ok && provMismatch.reason === 'provider-mismatch', JSON.stringify(provMismatch));

        const modelMismatch = entryIsUsable(entry, {
            nowMs: t0 + 60_000, provider: 'open-meteo', omModel: 'ecmwf_ifs', cityKey: tokyoKey,
        });
        check('requestedOmModel mismatch under open-meteo is a miss',
            !modelMismatch.ok && modelMismatch.reason === 'model-mismatch', JSON.stringify(modelMismatch));

        const keyMismatch = entryIsUsable(entry, {
            nowMs: t0 + 60_000, provider: 'open-meteo', omModel: 'best_match', cityKey: '0,0',
        });
        check('cityKey mismatch is a miss',
            !keyMismatch.ok && keyMismatch.reason === 'city-mismatch', JSON.stringify(keyMismatch));

        // NWS-fallback city: requestedProvider='noaa-nws', servedProvider='open-meteo'.
        // Must survive restart regardless of omModel because provider !== 'open-meteo'.
        const londonData = makeForecast(rawLondon, LONDON, t0, {
            requestedProvider: 'noaa-nws',
            requestedOmModel: null,
            servedOmModel: 'best_match',
            providerFallback: true,
            nwsOutOfCoverage: true,
            attributionId: 'open-meteo-nws-fallback',
        });
        const londonFallbackEntry = makeEntry(londonData, LONDON);
        const londonKey = cityKey(LONDON.latitude, LONDON.longitude);

        check('NWS-fallback city is usable when config.provider is noaa-nws (any omModel)',
            entryIsUsable(londonFallbackEntry, {
                nowMs: t0 + 1800_000, provider: 'noaa-nws', omModel: 'ecmwf_ifs', cityKey: londonKey,
            }).ok
            && entryIsUsable(londonFallbackEntry, {
                nowMs: t0 + 1800_000, provider: 'noaa-nws', omModel: 'gfs_seamless', cityKey: londonKey,
            }).ok);

        check('NWS-fallback city misses if user switches provider to open-meteo',
            !entryIsUsable(londonFallbackEntry, {
                nowMs: t0 + 1800_000, provider: 'open-meteo', omModel: 'best_match', cityKey: londonKey,
            }).ok);

        // Open-Meteo model-fallback city: requested ecmwf_ifs, served best_match.
        const modelFallbackData = makeForecast(rawTokyo, TOKYO, t0, {
            requestedProvider: 'open-meteo',
            requestedOmModel: 'ecmwf_ifs',
            servedOmModel: 'best_match',
            modelFallback: true,
            attributionId: 'open-meteo-model-fallback',
        });
        const modelFallbackEntry = makeEntry(modelFallbackData, TOKYO);
        check('Open-Meteo model-fallback entry matches requestedOmModel ecmwf_ifs and misses best_match',
            entryIsUsable(modelFallbackEntry, {
                nowMs: t0 + 60_000, provider: 'open-meteo', omModel: 'ecmwf_ifs', cityKey: tokyoKey,
            }).ok
            && !entryIsUsable(modelFallbackEntry, {
                nowMs: t0 + 60_000, provider: 'open-meteo', omModel: 'best_match', cityKey: tokyoKey,
            }).ok);

        // MET Norway ignores omModel
        const metEntry = makeEntry(tokyoData, TOKYO, {
            requestedProvider: 'met-norway', requestedOmModel: null, servedProvider: 'met-norway',
        });
        check('met-norway ignores omModel changes',
            entryIsUsable(metEntry, {
                nowMs: t0 + 60_000, provider: 'met-norway', omModel: 'jma_seamless', cityKey: tokyoKey,
            }).ok);

        // My Location 0.05 deg movement check
        check('My Location within 0.05 deg is usable and > 0.05 deg in either axis is a miss',
            entryIsUsable(entry, {
                nowMs: t0 + 60_000, provider: 'open-meteo', omModel: 'best_match',
                coords: { latitude: TOKYO.latitude + 0.04, longitude: TOKYO.longitude - 0.04 },
                maxDeltaDeg: MY_LOCATION_MAX_DELTA_DEG,
            }).ok
            && !entryIsUsable(entry, {
                nowMs: t0 + 60_000, provider: 'open-meteo', omModel: 'best_match',
                coords: { latitude: TOKYO.latitude + 0.06, longitude: TOKYO.longitude },
                maxDeltaDeg: MY_LOCATION_MAX_DELTA_DEG,
            }).ok
            && !entryIsUsable(entry, {
                nowMs: t0 + 60_000, provider: 'open-meteo', omModel: 'best_match',
                coords: { latitude: TOKYO.latitude, longitude: TOKYO.longitude - 0.06 },
                maxDeltaDeg: MY_LOCATION_MAX_DELTA_DEG,
            }).ok);

        // Schema mismatch / missing entry
        check('missing or wrong-schema entry is a miss',
            !entryIsUsable(null, { nowMs: t0 }).ok
            && !entryIsUsable({ ...entry, data: { ...entry.data, schema: 1 } }, { nowMs: t0 }).ok);
    }

    // -----------------------------------------------------------------------
    section('hydrateEntry: expired alerts, midnight re-anchoring, isDay, fetchedAtWallMs');

    {
        // MANIFEST.pinnedNowMs = 2026-11-28T07:05:48Z -> Tokyo local is 2026-11-28T16:05
        const t0 = MANIFEST.pinnedNowMs;
        const tokyoData = makeForecast(rawTokyo, TOKYO, t0);
        tokyoData.alerts = [
            { id: 'past', level: 3, startsAt: '2026-11-28T10:00', endsAt: '2026-11-28T15:59' },
            { id: 'exact-now', level: 2, startsAt: '2026-11-28T10:00', endsAt: '2026-11-28T16:05' },
            { id: 'future', level: 1, startsAt: '2026-11-28T12:00', endsAt: '2026-11-28T18:00' },
            { id: 'open-ended', level: 2, startsAt: '2026-11-28T12:00', endsAt: null },
        ];
        const entry = makeEntry(tokyoData, TOKYO);

        const hNow = hydrateEntry(entry, { nowMs: t0, city: TOKYO });
        check('hydrateEntry drops alerts ended before or exactly at city-now, keeps active and null endsAt',
            hNow !== null
            && hNow.alerts.map(a => a.id).join(',') === 'future,open-ended',
            JSON.stringify(hNow?.alerts?.map(a => a.id)));

        check('hydrateEntry preserves fetchedAtWallMs verbatim',
            hNow.fetchedAtWallMs === t0);

        check('hydrated forecast remains schema-2 valid',
            validateForecast(hNow).length === 0,
            validateForecast(hNow).join('; '));

        // Advance 24 hours: 2026-11-29T07:05:48Z -> Tokyo is 2026-11-29T16:05 (crossed midnight!)
        const tNextDay = t0 + 24 * 3600e3;
        const origDailyLen = entry.data.daily.length;
        const hNextDay = hydrateEntry(entry, { nowMs: tNextDay, city: TOKYO });
        check('yesterday re-anchored so daily[0] is city-local today without mutating source entry',
            hNextDay !== null
            && hNextDay.daily[0].date === '2026-11-29'
            && hNextDay.daily.length === origDailyLen - 1
            && entry.data.daily[0].date === '2026-11-28'
            && hNextDay.fetchedAtWallMs === t0,
            `daily[0]=${hNextDay?.daily?.[0]?.date} len=${hNextDay?.daily?.length}`);

        check('all previously active alerts expired by next day are dropped (open-ended stays)',
            hNextDay.alerts.map(a => a.id).join(',') === 'open-ended');

        // Recompute current.isDay from almanac:
        // At 2026-11-28T03:00:00Z Tokyo local is 12:00 (noon -> day).
        // At 2026-11-28T15:00:00Z Tokyo local is 00:00 (midnight -> night).
        const tokyoNoonUtc = Date.UTC(2026, 10, 28, 3, 0, 0);
        const tokyoMidnightUtc = Date.UTC(2026, 10, 28, 15, 0, 0);
        const dayFlippedEntry = makeEntry({
            ...tokyoData,
            current: { ...tokyoData.current, isDay: false },
        }, TOKYO);
        const hDay = hydrateEntry(dayFlippedEntry, { nowMs: tokyoNoonUtc, city: TOKYO });
        const hNight = hydrateEntry(
            makeEntry({ ...tokyoData, current: { ...tokyoData.current, isDay: true } }, TOKYO),
            { nowMs: tokyoMidnightUtc, city: TOKYO });
        check('hydrateEntry recomputes current.isDay from almanac (day at noon, night at midnight)',
            hDay !== null && hDay.current.isDay === true && isDayAt(TOKYO.latitude, TOKYO.longitude, tokyoNoonUtc) === true
            && hNight !== null && hNight.current.isDay === false && isDayAt(TOKYO.latitude, TOKYO.longitude, tokyoMidnightUtc) === false);

        // When no daily rows remain for today, hydrateEntry returns null (miss).
        const oneDayEntry = makeEntry({
            ...tokyoData,
            daily: [tokyoData.daily[0]],
        }, TOKYO);
        check('hydrateEntry returns null when no daily rows remain after midnight',
            hydrateEntry(oneDayEntry, { nowMs: tNextDay, city: TOKYO }) === null);
    }

    // -----------------------------------------------------------------------
    section('hydrateEntry: DST transitions inside the 48 h cache window');

    {
        // Spring forward in America/Los_Angeles: 2026-03-08 02:00 PST -> 03:00 PDT.
        // Fetched before DST at 2026-03-08T06:00:00Z = 2026-03-07 22:00 PST (UTC-8 = -28800).
        // Hydrated after DST at 2026-03-08T18:00:00Z = 2026-03-08 11:00 PDT (UTC-7 = -25200).
        const beforeSpring = Date.UTC(2026, 2, 8, 6, 0, 0);
        const afterSpring = Date.UTC(2026, 2, 8, 18, 0, 0);
        const sfBase = makeForecast(rawSf, SF, beforeSpring);
        const sfSpringData = {
            ...sfBase,
            fetchedAtWallMs: beforeSpring,
            tz: { iana: 'America/Los_Angeles', utcOffsetSec: -28800, source: 'config' },
            cityClockOffsetMs: -28800_000,
            daily: [
                { ...sfBase.daily[0], date: '2026-03-07' },
                { ...sfBase.daily[1], date: '2026-03-08' },
                { ...sfBase.daily[2], date: '2026-03-09' },
            ],
            alerts: [
                { id: 'dst-exp', level: 2, startsAt: '2026-03-07T20:00', endsAt: '2026-03-08T10:30' },
                { id: 'dst-ok', level: 1, startsAt: '2026-03-08T08:00', endsAt: '2026-03-08T14:00' },
            ],
        };
        const sfSpringEntry = makeEntry(sfSpringData, SF);
        const hSpring = hydrateEntry(sfSpringEntry, { nowMs: afterSpring, city: SF });

        check('spring-forward DST inside cache window recomputes offset (-25200) and right clock (11:00 PDT)',
            hSpring !== null
            && hSpring.tz.utcOffsetSec === -25200
            && hSpring.cityClockOffsetMs === -25200_000
            && cityNowIso(hSpring.tz, afterSpring) === '2026-03-08T11:00'
            && cityToday(hSpring.tz, afterSpring) === '2026-03-08'
            && hSpring.daily[0].date === '2026-03-08'
            && hSpring.alerts.map(a => a.id).join(',') === 'dst-ok',
            JSON.stringify({ off: hSpring?.tz?.utcOffsetSec, now: hSpring ? cityNowIso(hSpring.tz, afterSpring) : null }));

        // Fall back in America/Los_Angeles: 2026-11-01 02:00 PDT -> 01:00 PST.
        // Fetched before DST at 2026-11-01T06:00:00Z = 2026-10-31 23:00 PDT (UTC-7 = -25200).
        // Hydrated after DST at 2026-11-01T18:00:00Z = 2026-11-01 10:00 PST (UTC-8 = -28800).
        const beforeFall = Date.UTC(2026, 10, 1, 6, 0, 0);
        const afterFall = Date.UTC(2026, 10, 1, 18, 0, 0);
        const sfFallData = {
            ...sfBase,
            fetchedAtWallMs: beforeFall,
            tz: { iana: 'America/Los_Angeles', utcOffsetSec: -25200, source: 'config' },
            cityClockOffsetMs: -25200_000,
            daily: [
                { ...sfBase.daily[0], date: '2026-10-31' },
                { ...sfBase.daily[1], date: '2026-11-01' },
                { ...sfBase.daily[2], date: '2026-11-02' },
            ],
        };
        const hFall = hydrateEntry(makeEntry(sfFallData, SF), { nowMs: afterFall, city: SF });

        check('fall-back DST inside cache window recomputes offset (-28800) and right clock (10:00 PST)',
            hFall !== null
            && hFall.tz.utcOffsetSec === -28800
            && hFall.cityClockOffsetMs === -28800_000
            && cityNowIso(hFall.tz, afterFall) === '2026-11-01T10:00'
            && hFall.daily[0].date === '2026-11-01',
            JSON.stringify({ off: hFall?.tz?.utcOffsetSec, now: hFall ? cityNowIso(hFall.tz, afterFall) : null }));
    }

    // -----------------------------------------------------------------------
    section('CacheStore: 0700 dir, debounce, flush inside debounce, atomic write, reload');

    {
        const t0 = MANIFEST.pinnedNowMs;
        const tc = new TestClock(t0, { timers: 'virtual' });
        setClock(tc);

        // Default XDG_CACHE_HOME path + 0700 directory permissions
        const xdgRoot = mkTempDir('xdg-root');
        GLib.setenv('XDG_CACHE_HOME', xdgRoot, true);
        const defaultStore = new CacheStore();
        const expectedDir = GLib.build_filenamev([xdgRoot, 'weatherglass']);
        const expectedPath = GLib.build_filenamev([expectedDir, 'cache.json']);
        check('default path resolves to $XDG_CACHE_HOME/weatherglass/cache.json',
            defaultStore.path === expectedPath && defaultStore.load().entries === 0);

        const tokyoData = makeForecast(rawTokyo, TOKYO, t0);
        const tokyoEntry = makeEntry(tokyoData, TOKYO);
        defaultStore.put(TOKYO.id, tokyoEntry);

        check('put schedules debounced write (pendingWrite true, 1 pending timer, file not yet on disk)',
            defaultStore.pendingWrite === true
            && tc.pendingTimers() === 1
            && !GLib.file_test(expectedPath, GLib.FileTest.EXISTS));

        // Advance 500 ms (still inside 1000 ms debounce window) -> still unwritten!
        tc.advance(500);
        check('at 500 ms inside 1000 ms debounce, write has not flushed yet',
            defaultStore.pendingWrite === true
            && !GLib.file_test(expectedPath, GLib.FileTest.EXISTS));

        // Put a second entry at 500 ms -> coalesces and resets debounce window to +1000 ms (t0 + 1500)
        const sfData = makeForecast(rawSf, SF, t0 + 500);
        const sfEntry = makeEntry(sfData, SF);
        defaultStore.put(SF.id, sfEntry);
        tc.advance(600); // t0 + 1100: still 400 ms left on debounced timer
        check('second put inside debounce coalesces and extends timer',
            defaultStore.pendingWrite === true
            && tc.pendingTimers() === 1
            && !GLib.file_test(expectedPath, GLib.FileTest.EXISTS));

        // Advance remaining 400 ms -> single debounced write fires!
        tc.advance(400);
        check('debounced write completes at 1000 ms quiet with no leftover .tmp and 0 pending timers',
            defaultStore.pendingWrite === false
            && tc.pendingTimers() === 0
            && GLib.file_test(expectedPath, GLib.FileTest.EXISTS)
            && !GLib.file_test(GLib.build_filenamev([expectedDir, '.cache.json.tmp']), GLib.FileTest.EXISTS));

        const dirInfo = Gio.File.new_for_path(expectedDir).query_info(
            'unix::mode', Gio.FileQueryInfoFlags.NONE, null);
        const dirMode = dirInfo.get_attribute_uint32('unix::mode') & 0o777;
        check('cache directory created with 0700 permissions',
            dirMode === 0o700, `mode=0o${dirMode.toString(8)}`);

        const disk = readJson(expectedPath);
        check('written cache.json carries version 1 and both coalesced entries',
            disk.version === 1
            && disk.entries[TOKYO.id]?.cityKey === tokyoEntry.cityKey
            && disk.entries[SF.id]?.cityKey === sfEntry.cityKey);

        // Flush inside the debounce window (shutdown path)
        const flushDir = mkTempDir('flush-inside-debounce');
        const flushPath = GLib.build_filenamev([flushDir, 'cache.json']);
        const flushStore = new CacheStore({ path: flushPath });
        flushStore.put(TOKYO.id, tokyoEntry);
        tc.advance(300); // 700 ms remaining in debounce
        check('before flushSync: pendingWrite true, file absent',
            flushStore.pendingWrite === true && !GLib.file_test(flushPath, GLib.FileTest.EXISTS));
        flushStore.flushSync();
        check('flushSync inside debounce writes immediately and clears timer',
            flushStore.pendingWrite === false
            && tc.pendingTimers() === 0
            && GLib.file_test(flushPath, GLib.FileTest.EXISTS));

        // Reload synchronously in a fresh CacheStore
        const reloaded = new CacheStore({ path: flushPath });
        const stats = reloaded.load();
        check('synchronous load restores persisted entry',
            stats.entries === 1 && stats.dropped === 0
            && reloaded.get(TOKYO.id)?.fetchedAtWallMs === t0
            && reloaded.pendingWrite === false);

        // Explicit path: null is strictly in-memory (no disk writes, no debounce timer)
        const memXdg = mkTempDir('mem-only-xdg');
        GLib.setenv('XDG_CACHE_HOME', memXdg, true);
        const memStore = new CacheStore({ path: null });
        memStore.put(TOKYO.id, tokyoEntry);
        memStore.setMyLocation({ latitude: 35.6895, longitude: 139.6917, name: 'Tokyo', source: 'ip' });
        check('CacheStore({ path: null }) stays strictly in-memory with 0 timers and 0 disk writes',
            memStore.path === null
            && memStore.get(TOKYO.id) === tokyoEntry
            && memStore.pendingWrite === false
            && tc.pendingTimers() === 0
            && memStore.flushSync() === false
            && listDir(memXdg).length === 0,
            `path=${memStore.path} timers=${tc.pendingTimers()} files=${JSON.stringify(listDir(memXdg))}`);
        GLib.setenv('XDG_CACHE_HOME', xdgRoot, true);

        tc.clearAll();
        resetClock();
    }

    // -----------------------------------------------------------------------
    section('CacheStore: corrupt file handling & partial malformed entries');

    {
        const t0 = MANIFEST.pinnedNowMs;
        const tc = new TestClock(t0, { timers: 'virtual' });
        setClock(tc);

        const dir = mkTempDir('corrupt');
        const cachePath = GLib.build_filenamev([dir, 'cache.json']);
        const corruptPath = `${cachePath}.corrupt`;

        // 1. Corrupt JSON text
        const bad1 = '{not valid json!!!';
        writeRaw(cachePath, bad1);
        const store = new CacheStore({ path: cachePath });
        const res1 = store.load();
        check('corrupt JSON sets file aside as cache.json.corrupt and loads empty',
            res1.entries === 0 && res1.dropped === 0
            && !GLib.file_test(cachePath, GLib.FileTest.EXISTS)
            && GLib.file_test(corruptPath, GLib.FileTest.EXISTS)
            && dec.decode(readBytes(corruptPath)) === bad1);

        // 2. Second corrupt file overwrites cache.json.corrupt (one file, overwritten)
        const bad2 = new Uint8Array([0xff, 0xfe, 0x00, 0x80]); // invalid UTF-8
        writeRaw(cachePath, bad2);
        const res2 = store.load();
        const corruptBytes = readBytes(corruptPath);
        check('second corrupt (binary UTF-8) overwrites single cache.json.corrupt file',
            res2.entries === 0
            && listDir(dir).join(',') === 'cache.json.corrupt'
            && corruptBytes.length === bad2.length
            && corruptBytes[0] === 0xff && corruptBytes[3] === 0x80);

        // 3. Wrong cache version treated as corrupt
        writeRaw(cachePath, JSON.stringify({ version: 99, entries: {} }));
        const res3 = store.load();
        check('unsupported version set aside as cache.json.corrupt',
            res3.entries === 0 && !GLib.file_test(cachePath, GLib.FileTest.EXISTS)
            && GLib.file_test(corruptPath, GLib.FileTest.EXISTS));

        // 4. Valid v1 envelope with one good entry and two malformed entries
        const goodData = makeForecast(rawTokyo, TOKYO, t0);
        writeRaw(cachePath, JSON.stringify({
            version: 1,
            entries: {
                [TOKYO.id]: makeEntry(goodData, TOKYO),
                'bad-schema': { requestedProvider: 'open-meteo', fetchedAtWallMs: t0, data: { schema: 1 } },
                'not-object': 'broken',
            },
            nwsPoints: {
                'unsafe-url': {
                    cityKey: '1,2', verdict: 'in', checkedAtWallMs: t0,
                    forecastUrl: 'https://evil.example/forecast',
                    forecastHourlyUrl: 'https://evil.example/hourly',
                },
            },
            myLocation: null,
        }));
        const res4 = store.load();
        check('valid v1 file keeps good entry and drops malformed/unsafe items',
            res4.entries === 1 && res4.dropped === 3
            && store.get(TOKYO.id) !== null
            && store.get('bad-schema') === null
            && store.getNwsPoint('unsafe-url') === null,
            JSON.stringify(res4));

        tc.clearAll();
        resetClock();
    }

    // -----------------------------------------------------------------------
    section('CacheStore: NWS point lifetimes (out 30 d, in 7 d), gc, clear, take/restore');

    {
        const t0 = MANIFEST.pinnedNowMs;
        const tc = new TestClock(t0, { timers: 'virtual' });
        setClock(tc);

        const dir = mkTempDir('nws-gc-undo');
        const cachePath = GLib.build_filenamev([dir, 'cache.json']);
        const store = new CacheStore({ path: cachePath });

        const tokyoData = makeForecast(rawTokyo, TOKYO, t0);
        const sfData = makeForecast(rawSf, SF, t0);
        const londonData = makeForecast(rawLondon, LONDON, t0);
        const tokyoEntry = makeEntry(tokyoData, TOKYO);
        const sfEntry = makeEntry(sfData, SF);
        const londonEntry = makeEntry(londonData, LONDON);

        store.put(TOKYO.id, tokyoEntry);
        store.put(SF.id, sfEntry);
        store.put(LONDON.id, londonEntry);

        const sfKey = cityKey(SF.latitude, SF.longitude);
        const tokyoKey = cityKey(TOKYO.latitude, TOKYO.longitude);
        const inPoint = {
            cityKey: sfKey,
            verdict: 'in',
            forecastUrl: 'https://api.weather.gov/gridpoints/MTR/85,105/forecast',
            forecastHourlyUrl: 'https://api.weather.gov/gridpoints/MTR/85,105/forecast/hourly',
            stationsUrl: 'https://api.weather.gov/gridpoints/MTR/85,105/stations',
            stationId: 'KSFO',
            timeZone: 'America/Los_Angeles',
            checkedAtWallMs: t0,
        };
        const outPoint = {
            cityKey: tokyoKey,
            verdict: 'out',
            checkedAtWallMs: t0,
        };
        store.setNwsPoint(SF.id, inPoint);
        store.setNwsPoint(TOKYO.id, outPoint);
        store.setMyLocation({
            latitude: 37.7749, longitude: -122.4194,
            name: 'San Francisco', timezone: 'America/Los_Angeles', source: 'ip',
        });

        // Reject unsafe NWS point URLs in setNwsPoint too
        store.setNwsPoint('evil', {
            cityKey: '0,0', verdict: 'in', checkedAtWallMs: t0,
            forecastUrl: 'http://insecure.example/forecast',
            forecastHourlyUrl: 'https://api.weather.gov/gridpoints/MTR/1,1/forecast/hourly',
        });
        check('setNwsPoint refuses non-api.weather.gov URLs', store.getNwsPoint('evil') === null);

        // Lifetimes: in = 7 d, out = 30 d
        check('in NWS point usable at 7 d, expired at 7 d + 1 ms, rejects wrong cityKey',
            store.getNwsPoint(SF.id, { nowMs: t0 + NWS_POINT_IN_TTL_MS, cityKey: sfKey }) !== null
            && store.getNwsPoint(SF.id, { nowMs: t0 + NWS_POINT_IN_TTL_MS + 1, cityKey: sfKey }) === null
            && store.getNwsPoint(SF.id, { nowMs: t0 + 1000, cityKey: '0,0' }) === null
            && !nwsPointIsUsable(inPoint, { nowMs: t0 - 1 }).ok);

        check('out NWS point survives > 48 h forecast expiry, usable at 30 d, expired at 30 d + 1 ms',
            !entryIsUsable(tokyoEntry, { nowMs: t0 + 5 * 24 * 3600e3, provider: 'open-meteo', omModel: 'best_match', cityKey: tokyoKey }).ok
            && store.getNwsPoint(TOKYO.id, { nowMs: t0 + 5 * 24 * 3600e3, cityKey: tokyoKey })?.verdict === 'out'
            && store.getNwsPoint(TOKYO.id, { nowMs: t0 + NWS_POINT_OUT_TTL_MS, cityKey: tokyoKey })?.verdict === 'out'
            && store.getNwsPoint(TOKYO.id, { nowMs: t0 + NWS_POINT_OUT_TTL_MS + 1, cityKey: tokyoKey }) === null);

        // take / restore for Undo
        const taken = store.take(LONDON.id);
        check('take removes entry and returns exact reference',
            taken === londonEntry && store.get(LONDON.id) === null && store.take(LONDON.id) === null);
        store.restore(LONDON.id, taken);
        store.flushSync();

        const reloaded1 = new CacheStore({ path: cachePath });
        reloaded1.load();
        check('restore puts entry back and survives flush + reload',
            reloaded1.get(LONDON.id)?.cityKey === londonEntry.cityKey
            && reloaded1.getNwsPoint(TOKYO.id, { nowMs: t0 })?.verdict === 'out'
            && reloaded1.getNwsPoint(SF.id, { nowMs: t0 })?.stationId === 'KSFO'
            && reloaded1.getMyLocation()?.name === 'San Francisco');

        // gc(validIds) drops removed cities from both entries and nwsPoints, preserves valid + myLocation
        const removed = reloaded1.gc([TOKYO.id]);
        reloaded1.flushSync();
        const reloaded2 = new CacheStore({ path: cachePath });
        reloaded2.load();
        check('gc drops orphaned entries and nwsPoints while keeping validIds and myLocation',
            removed === 3 // SF entry, LONDON entry, SF nwsPoint
            && reloaded2.get(TOKYO.id) !== null
            && reloaded2.get(SF.id) === null
            && reloaded2.get(LONDON.id) === null
            && reloaded2.getNwsPoint(TOKYO.id, { nowMs: t0 })?.verdict === 'out'
            && reloaded2.getNwsPoint(SF.id, { nowMs: t0 }) === null
            && reloaded2.getMyLocation()?.name === 'San Francisco',
            `removed=${removed}`);

        // clear() empties entries and nwsPoints, keeps myLocation across reload
        reloaded2.clear();
        reloaded2.flushSync();
        const reloaded3 = new CacheStore({ path: cachePath });
        reloaded3.load();
        check('clear() empties entries and nwsPoints while keeping myLocation across reload',
            reloaded3.get(TOKYO.id) === null
            && reloaded3.getNwsPoint(TOKYO.id, { nowMs: t0 }) === null
            && reloaded3.getMyLocation()?.name === 'San Francisco'
            && tc.pendingTimers() === 0);

        tc.clearAll();
        resetClock();
    }
} finally {
    resetClock();
    rmrf(rootTmp);
}

finish('CACHE TESTS');
