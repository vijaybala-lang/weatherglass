// t0-config.js — hermetic T0 suite for Config v2 schema, migration,
// sanitization, backups, city CRUD/dedupe, geometry clamp, and persistence.
// Runs with no display in private temp directories; never touches ~/.config.

import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import * as Store from '../src/store.js';
import { Bus } from '../src/weather.js';
import { setClock, resetClock } from '../src/clock.js';
import { TestClock } from './lib/fake-clock.js';

const {
    CONFIG_VERSION,
    ENUMS,
    RANGES,
    DEFAULTS,
    migrate,
    sanitize,
    cityKey,
    Config,
} = Store;

let failures = 0;
function check(name, cond, extra = '') {
    if (cond) {
        print(`PASS ${name}`);
    } else {
        failures++;
        print(`FAIL ${name}${extra ? ` (${extra})` : ''}`);
    }
}

function section(title) {
    print(`--- ${title} ---`);
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function bytesEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++)
        if (a[i] !== b[i]) return false;
    return true;
}

function writeRaw(path, data) {
    const f = Gio.File.new_for_path(path);
    GLib.mkdir_with_parents(f.get_parent().get_path(), 0o700);
    const bytes = typeof data === 'string' ? enc.encode(data) : data;
    f.replace_contents(bytes, null, false, Gio.FileCreateFlags.NONE, null);
}

function readBytes(path) {
    const [ok, bytes] = GLib.file_get_contents(path);
    if (!ok) throw new Error(`failed to read ${path}`);
    return bytes;
}

function readJson(path) {
    return JSON.parse(dec.decode(readBytes(path)));
}

function chmodRecursive(path, dirMode, fileMode) {
    const f = Gio.File.new_for_path(path);
    if (!f.query_exists(null)) return;
    const info = f.query_info('standard::type', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    if (info.get_file_type() === Gio.FileType.DIRECTORY) {
        GLib.chmod(path, dirMode);
        const en = f.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        let child;
        while ((child = en.next_file(null)) !== null)
            chmodRecursive(GLib.build_filenamev([path, child.get_name()]), dirMode, fileMode);
        en.close(null);
    } else {
        GLib.chmod(path, fileMode);
    }
}

function rmrf(path) {
    const f = Gio.File.new_for_path(path);
    if (!f.query_exists(null)) return;
    chmodRecursive(path, 0o700, 0o600);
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

const rootTmp = GLib.dir_make_tmp('wg-t0-config-XXXXXX');
// Isolate XDG_CONFIG_HOME immediately so even baseline f7f1e2f never touches ~/.config.
GLib.setenv('XDG_CONFIG_HOME', rootTmp, true);

let subIdx = 0;
function mkTempDir(label) {
    const d = GLib.build_filenamev([rootTmp, `${++subIdx}-${label}`]);
    GLib.mkdir_with_parents(d, 0o700);
    return d;
}

function makeUuidSeq(prefix = 'id') {
    let n = 0;
    return () => `${prefix}-${++n}`;
}

try {
    // =========================================================================
    // 1. Regression Locks (all 3 MUST be RED on f7f1e2f, GREEN after rewrite)
    // =========================================================================
    section('regression locks (f7f1e2f)');

    // Lock 1: sanitize() drops sky / animate across reload
    {
        const dir = mkTempDir('lock-sanitize-drops');
        GLib.setenv('XDG_CONFIG_HOME', dir, true);
        const cfgPath = GLib.build_filenamev([dir, 'weatherglass', 'config.json']);
        writeRaw(cfgPath, JSON.stringify({
            version: 1,
            cities: [
                { id: 'c1', name: 'Bengaluru', admin1: 'Karnataka', country: 'India', countryCode: 'IN', latitude: 12.9716, longitude: 77.5946 },
            ],
            activeCityId: 'c1',
            units: 'imperial',
            refreshMinutes: 30,
            sky: false,
            animate: false,
        }, null, 2));
        const cfg = new Config(new Bus(), { path: cfgPath });
        check('lock: v1 sky=false survives reload as backdropStyle=accent',
            cfg.backdropStyle === 'accent',
            `backdropStyle=${cfg.backdropStyle}`);
        check('lock: v1 animate=false survives reload as animateSky=false & animateIcons=false',
            cfg.animateSky === false && cfg.animateIcons === false,
            `animateSky=${cfg.animateSky} animateIcons=${cfg.animateIcons}`);
    }

    // Lock 2: corrupt config overwritten without byte-for-byte backup
    {
        const dir = mkTempDir('lock-corrupt-backup');
        GLib.setenv('XDG_CONFIG_HOME', dir, true);
        const cfgDir = GLib.build_filenamev([dir, 'weatherglass']);
        const cfgPath = GLib.build_filenamev([cfgDir, 'config.json']);
        const corruptBytes = enc.encode('{ "cities": [broken json !!!\n');
        writeRaw(cfgPath, corruptBytes);
        const fixedNow = Date.UTC(2026, 9, 14, 11, 45, 9); // 20261014T114509Z
        const cfg = new Config(new Bus(), { path: cfgPath, now: () => fixedNow });
        const expectedBackup = `${cfgPath}.corrupt.20261014T114509Z`;
        const files = listDir(cfgDir);
        const backupExists = GLib.file_test(expectedBackup, GLib.FileTest.EXISTS);
        check('lock: corrupt config backed up with UTC stamp',
            backupExists,
            `files=${JSON.stringify(files)}`);
        check('lock: corrupt backup preserves original bytes verbatim',
            backupExists && bytesEqual(readBytes(expectedBackup), corruptBytes));
        check('lock: corrupt loadNotice populated',
            cfg.loadNotice?.kind === 'corrupt-backup' && cfg.loadNotice?.backupPath === expectedBackup,
            JSON.stringify(cfg.loadNotice));
        check('lock: corrupt config seeds 4 default cities',
            cfg.cities.length === 4 && readJson(cfgPath).cities.length === 4,
            `len=${cfg.cities.length}`);
    }

    // Lock 3: duplicate cities added silently
    {
        const dir = mkTempDir('lock-duplicate-cities');
        GLib.setenv('XDG_CONFIG_HOME', dir, true);
        const cfgPath = GLib.build_filenamev([dir, 'weatherglass', 'config.json']);
        const bus = new Bus();
        const cfg = new Config(bus, { path: cfgPath });
        const initialCount = cfg.cities.length;
        const loc = {
            name: 'Paris',
            admin1: 'Île-de-France',
            country: 'France',
            countryCode: 'FR',
            latitude: 48.8566,
            longitude: 2.3522,
            timezone: 'Europe/Paris',
        };
        const first = cfg.addCity(loc);
        let dupEvents = 0;
        bus.on('cities-changed', () => dupEvents++);
        bus.on('config-changed', () => dupEvents++);
        // Slightly different float that rounds to the same 3-decimal cityKey
        const second = cfg.addCity({ ...loc, name: 'Paris Center', latitude: 48.85661, longitude: 2.35219 });
        check('lock: duplicate add returns existing id with created=false and keeps list unchanged',
            first?.created === true
            && second?.created === false
            && second?.id === first?.id
            && cfg.cities.length === initialCount + 1
            && dupEvents === 0,
            `first=${JSON.stringify(first)} second=${JSON.stringify(second)} len=${cfg.cities.length} dupEvents=${dupEvents}`);
    }

    // =========================================================================
    // 2. Schema Exports, Frozen Constants & cityKey
    // =========================================================================
    section('schema exports and cityKey');

    check('CONFIG_VERSION is 2', CONFIG_VERSION === 2, `got=${CONFIG_VERSION}`);
    check('ENUMS, RANGES, DEFAULTS are frozen objects',
        ENUMS && typeof ENUMS === 'object' && Object.isFrozen(ENUMS)
        && RANGES && typeof RANGES === 'object' && Object.isFrozen(RANGES)
        && DEFAULTS && typeof DEFAULTS === 'object' && Object.isFrozen(DEFAULTS));
    check('all ENUMS arrays and RANGES entries and DEFAULTS.window are frozen',
        !!ENUMS && !!RANGES && !!DEFAULTS
        && Object.values(ENUMS).every(a => Array.isArray(a) && Object.isFrozen(a))
        && Object.values(RANGES).every(r => r && Object.isFrozen(r))
        && Object.isFrozen(DEFAULTS.window));

    if (ENUMS && RANGES && DEFAULTS) {
        const expectedEnums = {
            units: ['metric', 'imperial'],
            hourFormat: ['auto', '12h', '24h'],
            refreshMinutes: [5, 10, 15, 30, 60],
            backdropStyle: ['animated', 'solid', 'accent'],
            skyFloorScene: ['auto', 'hills', 'beach', 'chalet', 'koi', 'frogs'],
            hourlyView: ['chart', 'rich-pills', 'gauge-pills'],
            conditionStrip: ['icons', 'pills', 'off'],
            textEmphasis: ['normal', 'bold', 'large', 'both'],
            provider: ['open-meteo', 'met-norway', 'noaa-nws'],
            omModel: [
                'best_match', 'ecmwf_ifs', 'ecmwf_ifs025', 'icon_seamless',
                'gfs_seamless', 'gem_global', 'jma_seamless', 'ukmo_global_deterministic_10km',
            ],
        };
        for (const [k, vals] of Object.entries(expectedEnums)) {
            check(`ENUMS.${k} matches PRD 7.1`,
                Array.isArray(ENUMS[k]) && JSON.stringify(ENUMS[k]) === JSON.stringify(vals),
                JSON.stringify(ENUMS[k]));
            check(`DEFAULTS.${k} is valid member of ENUMS.${k}`,
                ENUMS[k]?.includes(DEFAULTS[k]),
                `default=${DEFAULTS[k]}`);
        }
        check('RANGES.windyThresholdKmh is 0..120',
            RANGES.windyThresholdKmh?.min === 0 && RANGES.windyThresholdKmh?.max === 120,
            JSON.stringify(RANGES.windyThresholdKmh));
        check('PRD 7.1 & DEC-1 defaults exact',
            DEFAULTS.autoLocation === false
            && DEFAULTS.units === 'metric'
            && DEFAULTS.hourFormat === 'auto'
            && DEFAULTS.refreshMinutes === 15
            && DEFAULTS.windyThresholdKmh === 30
            && DEFAULTS.backdropStyle === 'animated'
            && DEFAULTS.animateSky === true
            && DEFAULTS.animateIcons === true
            && DEFAULTS.skyFloor === false
            && DEFAULTS.skyFloorScene === 'auto'
            && DEFAULTS.hourlyView === 'chart'
            && DEFAULTS.conditionStrip === 'icons'
            && DEFAULTS.textEmphasis === 'normal'
            && DEFAULTS.textEmboss === true
            && DEFAULTS.provider === 'open-meteo'
            && DEFAULTS.omModel === 'best_match'
            && DEFAULTS.window?.width === 1040
            && DEFAULTS.window?.height === 740
            && DEFAULTS.window?.maximized === false,
            JSON.stringify(DEFAULTS));
    }

    check('cityKey matches design-doc examples and avoids -0',
        typeof cityKey === 'function'
        && cityKey(51.5072, -0.1276) === '51507,-128'
        && cityKey(37.7749, -122.4194) === '37775,-122419'
        && cityKey(-0.0001, 0.0001) === '0,0'
        && cityKey(NaN, 10) === '',
        typeof cityKey === 'function'
            ? `${cityKey(51.5072, -0.1276)} | ${cityKey(37.7749, -122.4194)} | ${cityKey(-0.0001, 0.0001)}`
            : 'missing');

    // =========================================================================
    // 3. Table-Driven Round-Trip of EVERY ENUMS / RANGES / DEFAULTS Key
    // =========================================================================
    section('table-driven round-trip of all v2 keys');

    if (ENUMS && RANGES && DEFAULTS && typeof sanitize === 'function') {
        const nonDefaults = {};
        for (const [k, defVal] of Object.entries(DEFAULTS)) {
            if (k in ENUMS) {
                const alt = ENUMS[k].find(v => v !== defVal);
                if (alt === undefined) throw new Error(`no non-default enum value for ${k}`);
                nonDefaults[k] = alt;
            } else if (k in RANGES) {
                const { min, max } = RANGES[k];
                nonDefaults[k] = defVal === max ? min : max;
            } else if (typeof defVal === 'boolean') {
                nonDefaults[k] = !defVal;
            } else if (k === 'window') {
                nonDefaults[k] = { width: 1280, height: 820, maximized: true };
            }
        }

        // Pure sanitize() round-trip for every key
        const pure = sanitize({ version: CONFIG_VERSION, ...nonDefaults }, { uuid: makeUuidSeq('rt') });
        for (const [k, expected] of Object.entries(nonDefaults)) {
            const actual = pure[k];
            const ok = k === 'window'
                ? actual?.width === expected.width
                    && actual?.height === expected.height
                    && actual?.maximized === expected.maximized
                : actual === expected;
            check(`sanitize round-trips non-default ${k}`, ok,
                `expected=${JSON.stringify(expected)} got=${JSON.stringify(actual)}`);
        }

        // Live Config set -> flushSync -> reload round-trip + event count check
        const dir = mkTempDir('roundtrip-live');
        const cfgPath = GLib.build_filenamev([dir, 'config.json']);
        const bus = new Bus();
        const cfg = new Config(bus, { path: cfgPath, uuid: makeUuidSeq('live') });

        for (const [k, val] of Object.entries(nonDefaults)) {
            const changedKeys = [];
            let unitsEvents = 0;
            const off1 = bus.on('config-changed', key => changedKeys.push(key));
            const off2 = bus.on('units-changed', () => unitsEvents++);

            const changed = cfg.set(k, val);
            // Calling set again with identical value must emit 0 events
            const changedAgain = cfg.set(k, val);

            off1();
            off2();

            check(`set(${k}) mutates and emits exactly 1 config-changed(${k})`,
                changed === true
                && changedAgain === false
                && changedKeys.length === 1
                && changedKeys[0] === k
                && (k === 'units' ? unitsEvents === 1 : unitsEvents === 0),
                `changed=${changed}/${changedAgain} keys=${JSON.stringify(changedKeys)} unitsEv=${unitsEvents}`);
        }

        // Also test every single enum option for provider and omModel
        for (const m of ENUMS.omModel) {
            cfg.set('omModel', m);
            check(`omModel accepts ${m}`, cfg.omModel === m && cfg.get('omModel') === m);
        }
        cfg.set('omModel', nonDefaults.omModel);

        cfg.flushSync();

        const reloaded = new Config(new Bus(), { path: cfgPath });
        for (const [k, expected] of Object.entries(nonDefaults)) {
            const viaGet = reloaded.get(k);
            const viaGetter = reloaded[k];
            const ok = k === 'window'
                ? viaGet?.width === expected.width
                    && viaGet?.height === expected.height
                    && viaGet?.maximized === expected.maximized
                    && viaGetter?.width === expected.width
                : viaGet === expected && viaGetter === expected;
            check(`disk round-trip preserves ${k} via get() and getter`, ok,
                `expected=${JSON.stringify(expected)} get=${JSON.stringify(viaGet)} prop=${JSON.stringify(viaGetter)}`);
        }
    }

    // =========================================================================
    // 4. v1 -> v2 Migration & One-Time .v1.bak Backup
    // =========================================================================
    section('v1 -> v2 migration and .v1.bak');

    if (typeof migrate === 'function' && typeof sanitize === 'function') {
        const v1Off = {
            version: 1,
            cities: [
                { id: 'u1', name: 'London', admin1: 'England', country: 'UK', countryCode: 'GB', latitude: 51.5072, longitude: -0.1276 },
            ],
            activeCityId: 'u1',
            units: 'imperial',
            refreshMinutes: 60,
            sky: false,
            animate: false,
        };
        const snap = JSON.stringify(v1Off);
        const mOff = migrate(v1Off);
        check('migrate does not mutate input', JSON.stringify(v1Off) === snap);
        check('migrate v1 sky=false, animate=false -> v2 fields + city timezone=""',
            mOff.version === 2
            && mOff.backdropStyle === 'accent'
            && mOff.animateSky === false
            && mOff.animateIcons === false
            && !('sky' in mOff)
            && !('animate' in mOff)
            && mOff.cities[0].timezone === ''
            && mOff.units === 'imperial'
            && mOff.refreshMinutes === 60
            && mOff.textEmboss === true
            && mOff.autoLocation === false,
            JSON.stringify(mOff));

        const mOn = migrate({ version: 1, cities: [], sky: true, animate: true });
        check('migrate v1 sky=true, animate=true -> animated, true, true, cities=[]',
            mOn.version === 2
            && mOn.backdropStyle === 'animated'
            && mOn.animateSky === true
            && mOn.animateIcons === true
            && Array.isArray(mOn.cities) && mOn.cities.length === 0,
            JSON.stringify(mOn));

        const mAbsent = migrate({ version: 1, cities: [] });
        check('migrate v1 absent sky/animate -> animated, true, true',
            mAbsent.backdropStyle === 'animated'
            && mAbsent.animateSky === true
            && mAbsent.animateIcons === true);

        const mV2 = migrate({ version: 2, backdropStyle: 'solid', animateSky: false, animateIcons: true, sky: false });
        check('migrate is idempotent on v2 and ignores stray legacy sky key',
            mV2.version === 2 && mV2.backdropStyle === 'solid' && mV2.animateSky === false && mV2.animateIcons === true,
            JSON.stringify(mV2));

        // First v1 -> v2 save writes config.json.v1.bak ONCE
        const dir = mkTempDir('v1-bak-once');
        const cfgPath = GLib.build_filenamev([dir, 'config.json']);
        const v1Raw = enc.encode(JSON.stringify(v1Off, null, 2) + '\n');
        writeRaw(cfgPath, v1Raw);
        const cfg = new Config(new Bus(), { path: cfgPath });
        const bakPath = `${cfgPath}.v1.bak`;

        check('v1 load migrates in memory cleanly',
            cfg.backdropStyle === 'accent' && cfg.animateSky === false && cfg.animateIcons === false
            && cfg.cities.length === 1 && cfg.cities[0].timezone === '');

        cfg.set('units', 'metric');
        cfg.flushSync();
        check('first v1->v2 save writes config.json.v1.bak verbatim',
            GLib.file_test(bakPath, GLib.FileTest.EXISTS) && bytesEqual(readBytes(bakPath), v1Raw));
        const diskV2 = readJson(cfgPath);
        check('first v1->v2 save writes version 2 without legacy sky/animate keys',
            diskV2.version === 2 && diskV2.backdropStyle === 'accent'
            && !('sky' in diskV2) && !('animate' in diskV2));

        // Modify backup sentinel and save again — .v1.bak MUST NOT be rewritten
        const sentinel = enc.encode('sentinel-do-not-overwrite');
        writeRaw(bakPath, sentinel);
        cfg.set('hourFormat', '24h');
        cfg.flushSync();
        check('subsequent saves do NOT overwrite config.json.v1.bak',
            bytesEqual(readBytes(bakPath), sentinel));
    }

    // =========================================================================
    // 5. Missing File vs cities: [] Preserved
    // =========================================================================
    section('missing file vs empty cities');

    {
        const dir = mkTempDir('missing-file');
        const cfgPath = GLib.build_filenamev([dir, 'config.json']);
        const cfg = new Config(new Bus(), { path: cfgPath });
        check('missing file seeds 4 default cities and writes v2 file',
            cfg.cities.length === 4
            && cfg.activeCityId === cfg.cities[0].id
            && cfg.loadNotice === null
            && readJson(cfgPath).version === 2);
        check('default cities carry non-empty IANA timezones',
            cfg.cities.every(c => typeof c.timezone === 'string' && c.timezone.includes('/')),
            cfg.cities.map(c => c.timezone).join(','));
    }

    {
        const dir = mkTempDir('empty-cities');
        const cfgPath = GLib.build_filenamev([dir, 'config.json']);
        writeRaw(cfgPath, JSON.stringify({
            version: 2,
            cities: [],
            activeCityId: 'dangling',
            units: 'imperial',
        }));
        const cfg = new Config(new Bus(), { path: cfgPath });
        check('existing cities: [] stays empty and is never re-seeded',
            cfg.cities.length === 0 && cfg.activeCityId === '' && cfg.units === 'imperial',
            `len=${cfg.cities.length} active=${cfg.activeCityId}`);
    }

    // =========================================================================
    // 6. Defensive sanitize(): Wrong Types, Dangling ID, Duplicate IDs, Bad Coords
    // =========================================================================
    section('defensive sanitize edge cases');

    if (typeof sanitize === 'function') {
        const weirdInputs = [null, undefined, 0, 42, 'hello', true, false, [], [1, 2, 3]];
        let allSafe = true;
        for (const w of weirdInputs) {
            try {
                const res = sanitize(w, { uuid: makeUuidSeq('w') });
                if (res.version !== 2 || res.cities.length !== 4) allSafe = false;
            } catch {
                allSafe = false;
            }
        }
        check('sanitize is total on non-object inputs and never throws', allSafe);

        const wrongTypes = {
            version: 'two',
            autoLocation: 'true',
            units: 123,
            hourFormat: null,
            refreshMinutes: '15',
            windyThresholdKmh: 'fast',
            backdropStyle: ['animated'],
            animateSky: 0,
            animateIcons: 'false',
            skyFloor: 1,
            skyFloorScene: 'volcano',
            hourlyView: 'table',
            conditionStrip: true,
            textEmphasis: 'huge',
            textEmboss: null,
            provider: 'accuweather',
            omModel: 'nonexistent',
            window: { width: 'wide', height: NaN, maximized: 'yes' },
            cities: [
                null,
                'not-an-object',
                { id: 'bad-lat-hi', name: 'North', latitude: 90.1, longitude: 0 },
                { id: 'bad-lat-lo', name: 'South', latitude: -91, longitude: 0 },
                { id: 'bad-lon-hi', name: 'East', latitude: 0, longitude: 180.5 },
                { id: 'bad-lon-lo', name: 'West', latitude: 0, longitude: -181 },
                { id: 'bad-lat-null', name: 'NullLat', latitude: null, longitude: 10 },
                { id: 'bad-lat-str', name: 'StrLat', latitude: '12.3', longitude: 10 },
                { id: 'bad-lat-nan', name: 'NanLat', latitude: NaN, longitude: 10 },
                { id: 'bad-name', name: 42, latitude: 10, longitude: 20 },
                { id: 'dup', name: 'London', admin1: 99, country: null, countryCode: 'GB', latitude: 51.5072, longitude: -0.1276, timezone: 'Europe/London' },
                { id: 'dup', name: 'Tokyo', latitude: 35.6895, longitude: 139.6917, timezone: 123 },
                { id: 'dup-coords', name: 'London Duplicate', latitude: 51.50721, longitude: -0.12759 },
                { id: '@me', name: 'ReservedId', latitude: 40.7128, longitude: -74.0060 },
            ],
            activeCityId: 'does-not-exist',
        };
        const s = sanitize(wrongTypes, { uuid: makeUuidSeq('fix') });
        check('wrong types fall back to DEFAULTS',
            s.version === 2
            && s.autoLocation === DEFAULTS.autoLocation
            && s.units === DEFAULTS.units
            && s.hourFormat === DEFAULTS.hourFormat
            && s.refreshMinutes === DEFAULTS.refreshMinutes
            && s.windyThresholdKmh === DEFAULTS.windyThresholdKmh
            && s.backdropStyle === DEFAULTS.backdropStyle
            && s.animateSky === DEFAULTS.animateSky
            && s.animateIcons === DEFAULTS.animateIcons
            && s.skyFloor === DEFAULTS.skyFloor
            && s.skyFloorScene === DEFAULTS.skyFloorScene
            && s.hourlyView === DEFAULTS.hourlyView
            && s.conditionStrip === DEFAULTS.conditionStrip
            && s.textEmphasis === DEFAULTS.textEmphasis
            && s.textEmboss === DEFAULTS.textEmboss
            && s.provider === DEFAULTS.provider
            && s.omModel === DEFAULTS.omModel
            && s.window.width === DEFAULTS.window.width
            && s.window.height === DEFAULTS.window.height
            && s.window.maximized === DEFAULTS.window.maximized,
            JSON.stringify(s));
        check('out-of-range / wrong-type coordinates filtered out and duplicate coords deduped',
            s.cities.length === 3
            && s.cities.map(c => c.name).join(',') === 'London,Tokyo,ReservedId',
            s.cities.map(c => `${c.id}:${c.name}`).join(','));
        check('duplicate city ids and @me id reassigned uniquely',
            new Set(s.cities.map(c => c.id)).size === 3
            && s.cities[0].id === 'dup'
            && s.cities[1].id !== 'dup'
            && s.cities[2].id !== '@me',
            s.cities.map(c => c.id).join(','));
        check('non-string city metadata normalized to empty string',
            s.cities[0].admin1 === '' && s.cities[0].country === ''
            && s.cities[0].timezone === 'Europe/London' && s.cities[1].timezone === '');
        check('dangling activeCityId falls back to first city',
            s.activeCityId === s.cities[0].id,
            `active=${s.activeCityId}`);

        // Range clamping in sanitize
        const low = sanitize({ version: 2, windyThresholdKmh: -25, window: { width: 100, height: 150, maximized: false } });
        const high = sanitize({ version: 2, windyThresholdKmh: 999, window: { width: 20000, height: 30000, maximized: true } });
        check('sanitize clamps windyThresholdKmh and window bounds',
            low.windyThresholdKmh === 0 && low.window.width === 360 && low.window.height === 480
            && high.windyThresholdKmh === 120 && high.window.width === 8192 && high.window.height === 8192);

        // Symbol values must not throw inside sanitize
        let symbolSafe = true;
        try {
            const sym = Symbol('x');
            sanitize({ version: 2, units: sym, windyThresholdKmh: sym, cities: [{ id: sym, name: sym, latitude: sym, longitude: sym }] });
        } catch {
            symbolSafe = false;
        }
        check('sanitize handles Symbol values without throwing', symbolSafe);

        // @me activeCityId only allowed when autoLocation is true
        const meOff = sanitize({ version: 2, autoLocation: false, activeCityId: '@me', cities: [{ id: 'a', name: 'A', latitude: 1, longitude: 1 }] });
        const meOn = sanitize({ version: 2, autoLocation: true, activeCityId: '@me', cities: [{ id: 'a', name: 'A', latitude: 1, longitude: 1 }] });
        check('activeCityId @me rejected when autoLocation=false, accepted when true',
            meOff.activeCityId === 'a' && meOn.activeCityId === '@me');
    }

    // =========================================================================
    // 7. Corrupt Non-Object & Binary File Backup + Future Version Backup
    // =========================================================================
    section('corrupt binary & future version backups');

    {
        const dir = mkTempDir('corrupt-binary');
        const cfgPath = GLib.build_filenamev([dir, 'config.json']);
        const rawBin = new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0x7b, 0x21]);
        writeRaw(cfgPath, rawBin);
        const ts = Date.UTC(2026, 0, 2, 3, 4, 5); // 20260102T030405Z
        const cfg = new Config(new Bus(), { path: cfgPath, now: () => ts });
        const expected = `${cfgPath}.corrupt.20260102T030405Z`;
        check('binary corrupt file backed up byte-for-byte',
            GLib.file_test(expected, GLib.FileTest.EXISTS)
            && bytesEqual(readBytes(expected), rawBin)
            && cfg.loadNotice?.backupPath === expected
            && cfg.cities.length === 4);
    }

    {
        const dir = mkTempDir('corrupt-array');
        const cfgPath = GLib.build_filenamev([dir, 'config.json']);
        const rawArr = enc.encode('[1, 2, 3]\n');
        writeRaw(cfgPath, rawArr);
        const ts = Date.UTC(2026, 5, 1, 0, 0, 0);
        const cfg = new Config(new Bus(), { path: cfgPath, now: () => ts });
        const expected = `${cfgPath}.corrupt.20260601T000000Z`;
        check('non-object JSON array treated as corrupt and backed up',
            GLib.file_test(expected, GLib.FileTest.EXISTS)
            && bytesEqual(readBytes(expected), rawArr)
            && cfg.loadNotice?.kind === 'corrupt-backup');
    }

    {
        const dir = mkTempDir('future-version');
        const cfgPath = GLib.build_filenamev([dir, 'config.json']);
        const futureObj = {
            version: 5,
            cities: [
                { id: 'f1', name: 'Oslo', admin1: 'Oslo', country: 'Norway', countryCode: 'NO', latitude: 59.9139, longitude: 10.7522, timezone: 'Europe/Oslo' },
            ],
            activeCityId: 'f1',
            units: 'imperial',
            backdropStyle: 'solid',
            provider: 'met-norway',
            brandNewV5Setting: { nested: true },
        };
        const futureBytes = enc.encode(JSON.stringify(futureObj, null, 2) + '\n');
        writeRaw(cfgPath, futureBytes);
        const cfg = new Config(new Bus(), { path: cfgPath });
        const bakPath = `${cfgPath}.v5.bak`;
        check('future version (>2) copied to config.json.v<N>.bak verbatim',
            GLib.file_test(bakPath, GLib.FileTest.EXISTS)
            && bytesEqual(readBytes(bakPath), futureBytes));
        check('future version sanitized best-effort to v2',
            cfg.version === 2
            && cfg.units === 'imperial'
            && cfg.backdropStyle === 'solid'
            && cfg.provider === 'met-norway'
            && cfg.cities.length === 1 && cfg.cities[0].name === 'Oslo');
    }

    // =========================================================================
    // 8. City CRUD: addCity, findCityByCoords, removeCity, restoreCity,
    //    setCityTimezone, moveCity, moveCityTo
    // =========================================================================
    section('city CRUD, undo restore, timezone, reorder');

    {
        const dir = mkTempDir('city-crud');
        const cfgPath = GLib.build_filenamev([dir, 'config.json']);
        const bus = new Bus();
        const events = [];
        bus.on('cities-changed', e => events.push(['cities', e]));
        bus.on('config-changed', k => events.push(['config', k]));

        const cfg = new Config(bus, { path: cfgPath, uuid: makeUuidSeq('city') });
        const origIds = cfg.cities.map(c => c.id);

        // findCityByCoords
        const foundSF = cfg.findCityByCoords(37.7749, -122.4194);
        check('findCityByCoords finds seeded city',
            foundSF?.name === 'San Francisco' && cfg.findCityByCoords(0, 0) === null);

        // addCity with timezone and without timezone
        const added1 = cfg.addCity({
            name: 'Kathmandu', admin1: 'Bagmati', country: 'Nepal', countryCode: 'NP',
            latitude: 27.7172, longitude: 85.324, timezone: 'Asia/Kathmandu',
        });
        const added2 = cfg.addCity({
            name: 'Reykjavik', latitude: 64.1466, longitude: -21.9426,
        });
        check('addCity stores timezone or "" and activates city',
            added1.created === true && added1.city.timezone === 'Asia/Kathmandu'
            && added2.created === true && added2.city.timezone === ''
            && cfg.activeCityId === added2.id);

        // setCityTimezone
        events.length = 0;
        const tzChanged = cfg.setCityTimezone(added2.id, 'Atlantic/Reykjavik');
        const tzAgain = cfg.setCityTimezone(added2.id, 'Atlantic/Reykjavik');
        check('setCityTimezone updates timezone once and emits cities-changed{timezone}',
            tzChanged === true && tzAgain === false
            && cfg.cityById(added2.id)?.timezone === 'Atlantic/Reykjavik'
            && events.some(([t, e]) => t === 'cities' && e?.timezone === added2.id));

        // removeCity / restoreCity on inactive middle city
        const beforeOrder = cfg.cities.map(c => c.id);
        const activeBefore = cfg.activeCityId;
        const targetId = beforeOrder[2];
        const remInactive = cfg.removeCity(targetId);
        check('removeCity inactive returns {city, index, wasActive:false} and keeps activeCityId',
            remInactive !== null
            && remInactive.city.id === targetId
            && remInactive.index === 2
            && remInactive.wasActive === false
            && cfg.activeCityId === activeBefore
            && cfg.cities.length === beforeOrder.length - 1);

        events.length = 0;
        cfg.restoreCity(remInactive.city, remInactive.index, { activate: false });
        check('restoreCity restores exact index and preserves activeCityId',
            cfg.cities.map(c => c.id).join(',') === beforeOrder.join(',')
            && cfg.activeCityId === activeBefore
            && events.some(([t, e]) => t === 'cities' && e?.restored === targetId));

        // removeCity / restoreCity on active city
        cfg.setActiveCity(beforeOrder[1]);
        const remActive = cfg.removeCity(beforeOrder[1]);
        check('removeCity active returns wasActive:true and selects neighbor',
            remActive?.wasActive === true
            && remActive?.index === 1
            && cfg.activeCityId === beforeOrder[0]);
        cfg.restoreCity(remActive.city, remActive.index, { activate: true });
        check('restoreCity with activate:true restores exact index AND active selection',
            cfg.cities.map(c => c.id).join(',') === beforeOrder.join(',')
            && cfg.activeCityId === beforeOrder[1]);

        // removeCity nonexistent returns null
        check('removeCity unknown id returns null', cfg.removeCity('no-such-id') === null);

        // moveCity and moveCityTo
        const order0 = cfg.cities.map(c => c.id);
        cfg.moveCity(order0[2], -2);
        check('moveCity shifts city to index 0', cfg.cities[0].id === order0[2]);
        cfg.moveCityTo(order0[2], 2);
        check('moveCityTo restores original order', cfg.cities.map(c => c.id).join(',') === order0.join(','));

        // Persist and reload timezone + order
        cfg.flushSync();
        const reloaded = new Config(new Bus(), { path: cfgPath });
        check('reloaded cities preserve exact order and timezones',
            reloaded.cities.map(c => c.id).join(',') === order0.join(',')
            && reloaded.cityById(added2.id)?.timezone === 'Atlantic/Reykjavik'
            && origIds.length === 4);

        // Removing ALL cities and restoring last city reactivates it
        for (const c of reloaded.cities.slice(0, -1))
            reloaded.removeCity(c.id);
        const lastRem = reloaded.removeCity(reloaded.cities[0].id);
        check('removing last city leaves empty list and empty activeCityId',
            reloaded.cities.length === 0 && reloaded.activeCityId === '' && lastRem?.wasActive === true);
        reloaded.restoreCity(lastRem.city, lastRem.index, { activate: true });
        check('restoring last city restores city and activeCityId',
            reloaded.cities.length === 1 && reloaded.activeCityId === lastRem.city.id);
    }

    // =========================================================================
    // 9. Window Geometry Clamp & Persistence
    // =========================================================================
    section('window geometry clamp');

    {
        const dir = mkTempDir('geometry');
        const cfgPath = GLib.build_filenamev([dir, 'config.json']);
        const bus = new Bus();
        const cfg = new Config(bus, { path: cfgPath });
        const winEvents = [];
        bus.on('config-changed', k => winEvents.push(k));

        cfg.setWindowGeometry({ width: 100, height: 200, maximized: false });
        check('setWindowGeometry clamps lower bound to 360x480',
            cfg.window.width === 360 && cfg.window.height === 480 && cfg.window.maximized === false,
            JSON.stringify(cfg.window));

        cfg.setWindowGeometry({ width: 20000, height: 15000, maximized: true });
        check('setWindowGeometry clamps upper bound to 8192x8192',
            cfg.window.width === 8192 && cfg.window.height === 8192 && cfg.window.maximized === true,
            JSON.stringify(cfg.window));

        // Same values emit nothing
        const beforeCount = winEvents.length;
        cfg.setWindowGeometry({ width: 99999, height: 99999, maximized: true });
        check('setWindowGeometry no-op emits 0 events',
            winEvents.length === beforeCount && winEvents.every(k => k === 'window'));

        cfg.flushSync();
        const reloaded = new Config(new Bus(), { path: cfgPath });
        check('clamped window geometry persists across reload',
            reloaded.window.width === 8192 && reloaded.window.height === 8192 && reloaded.window.maximized === true);
    }

    // =========================================================================
    // 10. Invalid set() Rejections, Deprecated Wrappers, Write Failure & Path Isolation
    // =========================================================================
    section('validation, deprecated wrappers, write failure, path isolation');

    {
        const dir = mkTempDir('validation-and-wrappers');
        const cfgPath = GLib.build_filenamev([dir, 'config.json']);
        const bus = new Bus();
        const cfg = new Config(bus, { path: cfgPath });
        let badEvents = 0;
        bus.on('config-changed', () => badEvents++);
        bus.on('units-changed', () => badEvents++);

        check('set() rejects invalid enum, wrong type, unknown key with 0 events',
            cfg.set('units', 'kelvin') === false
            && cfg.set('refreshMinutes', 12) === false
            && cfg.set('animateSky', 'no') === false
            && cfg.set('windyThresholdKmh', 'fast') === false
            && cfg.set('unknownKey', 123) === false
            && badEvents === 0);

        // Range clamping on set()
        cfg.set('windyThresholdKmh', 200);
        check('set(windyThresholdKmh, 200) clamps to 120', cfg.windyThresholdKmh === 120);
        cfg.set('windyThresholdKmh', -5);
        check('set(windyThresholdKmh, -5) clamps to 0', cfg.windyThresholdKmh === 0);

        // Deprecated v1 wrappers removed in integration
        check('deprecated v1 Config shims (sky/animate/setSky/setAnimate) are removed',
            !('sky' in cfg) && !('animate' in cfg)
            && typeof cfg.setSky === 'undefined' && typeof cfg.setAnimate === 'undefined');

        // setUnits / setRefreshMinutes / refreshChoices
        cfg.setUnits('imperial');
        cfg.setRefreshMinutes(30);
        check('setUnits, setRefreshMinutes, refreshChoices work',
            cfg.units === 'imperial' && cfg.refreshMinutes === 30
            && JSON.stringify(cfg.refreshChoices) === JSON.stringify([5, 10, 15, 30, 60]));
        cfg.flushSync();
    }

    // Write failure sets saveError and emits config-save-failed ONCE
    {
        const dir = mkTempDir('readonly-save');
        const cfgPath = GLib.build_filenamev([dir, 'config.json']);
        const bus = new Bus();
        const cfg = new Config(bus, { path: cfgPath });
        cfg.flushSync();

        let saveFailedCount = 0;
        bus.on('config-save-failed', () => saveFailedCount++);

        GLib.chmod(dir, 0o500);
        try {
            cfg.set('units', 'imperial');
            cfg.flushSync();
            check('failed write sets saveError and emits config-save-failed once',
                cfg.saveError !== null && saveFailedCount === 1,
                `saveError=${cfg.saveError} count=${saveFailedCount}`);

            cfg.set('hourFormat', '12h');
            cfg.flushSync();
            check('second failed write does NOT re-emit config-save-failed',
                cfg.saveError !== null && saveFailedCount === 1,
                `count=${saveFailedCount}`);
        } finally {
            GLib.chmod(dir, 0o700);
        }

        cfg.set('hourFormat', '24h');
        cfg.flushSync();
        check('subsequent successful write clears saveError and persists',
            cfg.saveError === null && readJson(cfgPath).hourFormat === '24h');
    }

    // Explicit path option ignores XDG_CONFIG_HOME
    {
        const decoyXdg = mkTempDir('decoy-xdg');
        const explicitDir = mkTempDir('explicit-path');
        GLib.setenv('XDG_CONFIG_HOME', decoyXdg, true);
        const explicitPath = GLib.build_filenamev([explicitDir, 'custom.json']);
        const cfg = new Config(new Bus(), { path: explicitPath });
        cfg.set('units', 'imperial');
        cfg.flushSync();
        check('explicit path overrides XDG_CONFIG_HOME completely',
            GLib.file_test(explicitPath, GLib.FileTest.EXISTS)
            && readJson(explicitPath).units === 'imperial'
            && !GLib.file_test(GLib.build_filenamev([decoyXdg, 'weatherglass']), GLib.FileTest.EXISTS));
    }

    // Debounced auto-save fires through GLib MainLoop without flushSync()
    {
        const dir = mkTempDir('debounce-save');
        const cfgPath = GLib.build_filenamev([dir, 'config.json']);
        const cfg = new Config(new Bus(), { path: cfgPath });
        cfg.set('units', 'imperial');
        cfg.set('backdropStyle', 'solid');
        cfg.set('hourlyView', 'gauge-pills');
        const loop = new GLib.MainLoop(null, false);
        const watchdog = GLib.timeout_source_new(600);
        watchdog.set_callback(() => {
            loop.quit();
            return GLib.SOURCE_REMOVE;
        });
        watchdog.attach(null);
        loop.run();
        const disk = readJson(cfgPath);
        check('debounced save coalesces mutations and writes to disk',
            disk.units === 'imperial'
            && disk.backdropStyle === 'solid'
            && disk.hourlyView === 'gauge-pills',
            JSON.stringify({ units: disk.units, backdropStyle: disk.backdropStyle, hourlyView: disk.hourlyView }));
    }

    // H1: Debounced save routes through S2 clock seam (deterministic under TestClock)
    {
        const tc = new TestClock(Date.UTC(2026, 10, 28, 8, 0, 0), { timers: 'virtual' });
        setClock(tc);
        try {
            const dir = mkTempDir('debounce-s2-clock');
            const cfgPath = GLib.build_filenamev([dir, 'config.json']);
            const cfg = new Config(new Bus(), { path: cfgPath });
            check('initial Config boot schedules zero pending save timers', tc.pendingTimers() === 0);
            cfg.set('units', 'imperial');
            check('Config.set arms 1 S2 clock timer without writing immediately',
                tc.pendingTimers() === 1 && readJson(cfgPath).units === 'metric');
            tc.advance(399);
            check('debounced save does not fire before 400 ms',
                tc.pendingTimers() === 1 && readJson(cfgPath).units === 'metric');
            tc.advance(1);
            check('debounced save fires at 400 ms via TestClock and drains timer',
                tc.pendingTimers() === 0 && readJson(cfgPath).units === 'imperial');

            cfg.set('backdropStyle', 'solid');
            check('second mutation arms timer before flushSync', tc.pendingTimers() === 1);
            cfg.flushSync();
            check('flushSync clears S2 timer via clock.clearTimeout and writes synchronously',
                tc.pendingTimers() === 0 && readJson(cfgPath).backdropStyle === 'solid');
        } finally {
            tc.clearAll();
            resetClock();
        }
    }
} finally {
    rmrf(rootTmp);
}

print(failures ? `${failures} FAILURE(S)` : 'CONFIG TESTS PASSED');
imports.system.exit(failures ? 1 : 0);
