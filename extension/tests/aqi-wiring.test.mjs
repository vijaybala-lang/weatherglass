/* tests/aqi-wiring.test.mjs -- Source locks and shell-path integration locks
 * for wiring AQI into extension/extension.js (design-doc.md §3.2, §4.6, §6.2,
 * §6.3, §7.1).
 */
import { calls, route, reset } from './soup-mock.mjs';
import { file, test, eq, ok, report } from './harness.mjs';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import { aqiCoordBucket } from '../aqi.js';
import { AqiPanelState } from '../aqi-view.js';
import { AqiClient } from '../aqi-client.js';
import { AqiSecretStore } from '../aqi-secret.js';
import { PINNED_NOW_MS, CANARY_KEYS, LOCATIONS, AN_SEA_2P, AN_EMPTY } from './aqi-fixtures.mjs';

file('aqi-wiring');

const ROOT = Gio.File.new_for_uri(import.meta.url)
    .get_parent().get_parent().get_path();

const read = rel => {
    const path = `${ROOT}/${rel}`;
    const [success, bytes] = Gio.File.new_for_path(path).load_contents(null);
    ok(success, `unreadable: ${path}`);
    return new TextDecoder().decode(bytes);
};

const extSrc = read('extension.js');
const menuSrc = read('menu.js');
const aqiClientSrc = read('aqi-client.js');
const aqiSecretSrc = read('aqi-secret.js');
const aqiSrc = read('aqi.js');
const aqiViewSrc = read('aqi-view.js');

/* -- Source parsing helpers -------------------------------------------- */

// Strip line and block comments while keeping string/template literals intact.
function stripComments(src) {
    return src.replace(
        /(['"`])(?:\\.|(?!\1)[^\\\n])*\1|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
        (m, quote) => (quote ? m : ''),
    );
}

// Match balanced delimited block starting at openIndex, skipping quoted strings.
function matchedDelim(src, openIndex, openCh, closeCh) {
    let depth = 0;
    let quote = null;
    for (let i = openIndex; i < src.length; i++) {
        const ch = src[i];
        if (quote) {
            if (ch === '\\') {
                i++;
                continue;
            }
            if (ch === quote)
                quote = null;
            continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
            quote = ch;
            continue;
        }
        if (ch === openCh)
            depth++;
        else if (ch === closeCh && --depth === 0)
            return src.slice(openIndex + 1, i);
    }
    throw new Error(`unbalanced ${openCh}${closeCh}`);
}

const matchedBrace = (src, openIndex) => matchedDelim(src, openIndex, '{', '}');
const matchedParen = (src, openIndex) => matchedDelim(src, openIndex, '(', ')');

function extractClass(src, name) {
    const re = new RegExp(`\\bclass\\s+${name}\\b[^{]*\\{`);
    const m = re.exec(src);
    ok(m, `class ${name} not found`);
    return matchedBrace(src, m.index + m[0].length - 1);
}

function extractMethod(scopeSrc, signatureRe, label) {
    const m = signatureRe.exec(scopeSrc);
    ok(m, `method ${label} not found`);
    return matchedBrace(scopeSrc, m.index + m[0].length - 1);
}

const extClean = stripComments(extSrc);
const coordinatorBody = extractClass(extClean, 'WeatherCoordinator');
const indicatorBody = extractClass(extClean, 'WeatherIndicator');
const extClassBody = extractClass(extClean, 'AnimatedWeatherExtension');

/* -- Source locks on extension.js and the shell path ------------------- */

test('extension.js imports AqiClient and AqiSecretStore, never gi://Secret', () => {
    ok(/import\s*\{\s*AqiClient\s*\}\s*from\s*['"]\.\/aqi-client\.js['"]/.test(extClean),
        'extension.js must import AqiClient from ./aqi-client.js');
    ok(/import\s*\{\s*AqiSecretStore\s*\}\s*from\s*['"]\.\/aqi-secret\.js['"]/.test(extClean),
        'extension.js must import AqiSecretStore from ./aqi-secret.js');

    for (const [name, src] of [
        ['extension.js', extSrc],
        ['menu.js', menuSrc],
        ['aqi-client.js', aqiClientSrc],
    ]) {
        ok(!src.includes('gi://Secret'),
            `${name} must not import or reference gi://Secret`);
    }

    // Construction must happen inside WeatherCoordinator constructor, not module scope.
    const ctorBody = extractMethod(coordinatorBody, /\bconstructor\s*\([^)]*\)\s*\{/, 'WeatherCoordinator.constructor');
    ok(/this\._aqi\s*=\s*new\s+AqiClient\s*\(\s*\)/.test(ctorBody),
        'WeatherCoordinator constructor must instantiate this._aqi = new AqiClient()');
    ok(/this\._secrets\s*=\s*new\s+AqiSecretStore\s*\(\s*\)/.test(ctorBody),
        'WeatherCoordinator constructor must instantiate this._secrets = new AqiSecretStore()');
    const aqiNews = extClean.match(/\bnew\s+AqiClient\b/g) || [];
    const secretNews = extClean.match(/\bnew\s+AqiSecretStore\b/g) || [];
    eq(aqiNews.length, 1, 'AqiClient must be constructed only inside WeatherCoordinator: ');
    eq(secretNews.length, 1, 'AqiSecretStore must be constructed only inside WeatherCoordinator: ');
});

test('fetch() calls _resolveAqi after _onData without await, and catch block never mentions aqi', () => {
    const fetchBody = extractMethod(coordinatorBody, /\basync\s+fetch\s*\([^)]*\)\s*\{/, 'WeatherCoordinator.fetch');

    const onDataIdx = fetchBody.indexOf('this._onData(');
    const resolveIdx = fetchBody.indexOf('this._resolveAqi(');
    ok(onDataIdx !== -1, 'fetch() must invoke this._onData(...)');
    ok(resolveIdx !== -1, 'fetch() must invoke this._resolveAqi(...)');
    ok(resolveIdx > onDataIdx, '_resolveAqi must be called after _onData in fetch()');

    // Verify no `await` precedes the _resolveAqi call (even across whitespace/newlines).
    const beforeResolve = fetchBody.slice(0, resolveIdx);
    ok(!/\bawait\s*$/.test(beforeResolve),
        '_resolveAqi in fetch() must NOT be awaited');
    ok(/this\._resolveAqi\(\s*data\.latitude\s*,\s*data\.longitude\s*\)/.test(fetchBody),
        'fetch() must pass data.latitude and data.longitude to _resolveAqi');

    // Extract catch block inside fetch() and confirm zero AQI coupling.
    const catchMatch = /\bcatch\s*(?:\([^)]*\))?\s*\{/.exec(fetchBody);
    ok(catchMatch, 'fetch() must have a catch block');
    const catchBody = matchedBrace(fetchBody, catchMatch.index + catchMatch[0].length - 1);
    ok(!/aqi/i.test(catchBody),
        'the string "aqi" must not occur inside the catch block of fetch()');
    ok(resolveIdx < catchMatch.index,
        '_resolveAqi call must be before the catch block (on the success path)');
});

test('WeatherCoordinator AQI methods: onAqi, requestManualRefresh, refreshAqi, _resolveAqi', () => {
    const onAqiBody = extractMethod(coordinatorBody, /\bonAqi\s*\([^)]*\)\s*\{/, 'onAqi');
    ok(/this\._onAqi\s*=/.test(onAqiBody), 'onAqi must assign this._onAqi');

    const manualBody = extractMethod(coordinatorBody, /\brequestManualRefresh\s*\(\s*\)\s*\{/, 'requestManualRefresh');
    const forceIdx = manualBody.indexOf('this._aqiForce = true');
    const fetchIdx = manualBody.indexOf('this.fetch(true)');
    ok(forceIdx !== -1 && fetchIdx !== -1 && forceIdx < fetchIdx,
        'requestManualRefresh() must set this._aqiForce = true before calling this.fetch(true)');

    const refreshBody = extractMethod(coordinatorBody, /\brefreshAqi\s*\(\s*\)\s*\{/, 'refreshAqi');
    const invIdx = refreshBody.indexOf('this._aqi.invalidate()');
    const resIdx = refreshBody.indexOf('this._resolveAqi(');
    ok(invIdx !== -1 && resIdx !== -1 && invIdx < resIdx,
        'refreshAqi() must call this._aqi.invalidate() then this._resolveAqi(...)');
    ok(/if\s*\(\s*this\._data\s*\)/.test(refreshBody) &&
       /this\._resolveAqi\(\s*this\._data\.latitude\s*,\s*this\._data\.longitude\s*\)/.test(refreshBody),
        'refreshAqi() must guard on this._data and pass this._data.latitude, this._data.longitude');

    const resolveBody = extractMethod(
        coordinatorBody,
        /\basync\s+_resolveAqi\s*\([^)]*\)\s*\{/,
        '_resolveAqi',
    );
    ok(resolveBody.includes("this._settings.get_string('aqi-provider')"),
        '_resolveAqi must read aqi-provider from GSettings');
    ok(resolveBody.includes('this._aqiForce') && resolveBody.includes('this._aqiForce = false'),
        '_resolveAqi must consume _aqiForce');
    ok(/await\s+this\._aqi\.resolve\s*\(\s*\{/.test(resolveBody),
        '_resolveAqi must await this._aqi.resolve(...)');
    ok(/getKey\s*:\s*id\s*=>\s*this\._secrets\.lookup\(\s*id\s*\)/.test(resolveBody),
        '_resolveAqi must pass non-interactive getKey: id => this._secrets.lookup(id)');
    ok(/['"]superseded['"]/.test(resolveBody),
        '_resolveAqi must drop superseded results');
    ok(/Weatherglass:\s*air quality\s*\$\{/.test(resolveBody) && /log\s*\(/.test(resolveBody),
        '_resolveAqi must log "Weatherglass: air quality <status>" via log()');
    ok(resolveBody.includes('_lastAqiStatus'),
        '_resolveAqi must track previous status so it logs only on status change');
    ok(/this\._onAqi\s*\(/.test(resolveBody),
        '_resolveAqi must deliver non-superseded results to this._onAqi');
    ok(!resolveBody.includes('_onError') && !resolveBody.includes('scheduleRetry'),
        'nothing in _resolveAqi may reach _onError or scheduleRetry');
});

test('WeatherCoordinator.destroy() cleans up _aqi, _secrets, and _onAqi inline with no lifecycle flag', () => {
    const destroyBody = extractMethod(coordinatorBody, /\bdestroy\s*\(\s*\)\s*\{/, 'WeatherCoordinator.destroy');
    ok(destroyBody.includes('this._aqi.destroy()'),
        'WeatherCoordinator.destroy() must call this._aqi.destroy()');
    ok(destroyBody.includes('this._secrets.cancel()'),
        'WeatherCoordinator.destroy() must call this._secrets.cancel()');
    ok(/this\._onAqi\s*=\s*null/.test(destroyBody),
        'WeatherCoordinator.destroy() must null this._onAqi');
    ok(!/this\._(?:is?)?(?:destroyed|disposed|enabled)\s*=\s*(?:true|false)/.test(extClean),
        'extension.js must not introduce boolean lifecycle flags');
});

test('WeatherIndicator wires onAqi, requestManualRefresh, flushAqi, and both GSettings cases', () => {
    const initBody = extractMethod(indicatorBody, /\b_init\s*\([^)]*\)\s*\{/, 'WeatherIndicator._init');

    // onAqi callback routes off -> clearAqi(), else -> setAqi(aqi, { defer: this.menu.isOpen })
    const onAqiMatch = /this\._coordinator\.onAqi\s*\(/.exec(initBody);
    ok(onAqiMatch, 'WeatherIndicator._init must register this._coordinator.onAqi(...)');
    const onAqiCb = matchedParen(initBody, onAqiMatch.index + onAqiMatch[0].length - 1);
    ok(onAqiCb.includes("'off'") &&
       onAqiCb.includes('this._panel.clearAqi()') &&
       /this\._panel\.setAqi\(\s*aqi\s*,\s*\{\s*defer\s*:\s*this\.menu\.isOpen\s*\}\s*\)/.test(onAqiCb),
        'onAqi must call clearAqi() on status === off and setAqi(aqi, { defer: this.menu.isOpen }) otherwise');
    ok(!onAqiCb.includes('_icon') && !onAqiCb.includes('_alertIcon'),
        'onAqi must never alter panel icon or alert icon');

    // panel refresh hook uses requestManualRefresh()
    ok(/this\._panel\.onRefresh\(\s*\(\s*\)\s*=>\s*this\._coordinator\.requestManualRefresh\(\s*\)\s*\)/.test(initBody),
        'panel onRefresh hook must call this._coordinator.requestManualRefresh()');

    // open-state-changed calls flushAqi() first, on both open and close
    const openMatch = /this\.menu\.connect\(\s*'open-state-changed'\s*,\s*\([^)]*\)\s*=>\s*\{/.exec(initBody);
    ok(openMatch, 'WeatherIndicator._init must connect open-state-changed');
    const openBody = matchedBrace(initBody, openMatch.index + openMatch[0].length - 1);
    const flushIdx = openBody.indexOf('this._panel.flushAqi()');
    const staleIdx = openBody.indexOf('this._coordinator.isStale()');
    ok(flushIdx !== -1, 'open-state-changed handler must call this._panel.flushAqi()');
    ok(staleIdx !== -1 && flushIdx < staleIdx,
        'this._panel.flushAqi() must run before the open/isStale check (for both open and close)');
    ok(!/\bif\s*\([^)]*open[^)]*\)[\s\S]*this\._panel\.flushAqi\(\)/.test(openBody.slice(0, flushIdx + 25)),
        'flushAqi() must not be gated inside an if (open) branch');

    // _onSetting handles both aqi-provider and aqi-credentials-rev via refreshAqi()
    const onSettingBody = extractMethod(indicatorBody, /\b_onSetting\s*\([^)]*\)\s*\{/, 'WeatherIndicator._onSetting');
    const providerCase = /case\s+'aqi-provider'\s*:/.exec(onSettingBody);
    const revCase = /case\s+'aqi-credentials-rev'\s*:/.exec(onSettingBody);
    ok(providerCase, "_onSetting must handle case 'aqi-provider'");
    ok(revCase, "_onSetting must handle case 'aqi-credentials-rev'");
    // Confirm both cases execute this._coordinator.refreshAqi() before their break.
    for (const [label, match] of [['aqi-provider', providerCase], ['aqi-credentials-rev', revCase]]) {
        const after = onSettingBody.slice(match.index);
        const brk = after.indexOf('break;');
        ok(brk !== -1 && after.slice(0, brk).includes('this._coordinator.refreshAqi()'),
            `case '${label}' must call this._coordinator.refreshAqi()`);
    }

    // Panel icon scene (_update) never references AQI
    const updateBody = extractMethod(indicatorBody, /\b_update\s*\([^)]*\)\s*\{/, 'WeatherIndicator._update');
    ok(!/aqi/i.test(updateBody), 'WeatherIndicator._update must not change panel icon scene based on AQI');

    // enable() and disable() remain clean (no direct AQI wiring in entry point)
    ok(!/aqi/i.test(extClassBody),
        'enable() and disable() in AnimatedWeatherExtension must remain unchanged (cleanup lives in WeatherCoordinator)');
});

test('shell path (extension.js, menu.js, aqi-client.js) bans forbidden keyring tokens and sync calls', () => {
    const bannedTokens = [
        'password_lookup',
        'password_store',
        'password_clear',
        'UNLOCK',
        'Secret.Service',
        'interactive: true',
    ];
    for (const [name, src] of [
        ['extension.js', extSrc],
        ['menu.js', menuSrc],
        ['aqi-client.js', aqiClientSrc],
    ]) {
        for (const tok of bannedTokens) {
            ok(!src.includes(tok),
                `${name} must not contain forbidden shell-path token '${tok}'`);
        }
        ok(!/\binteractive\s*:\s*true\b/.test(src),
            `${name} must not pass interactive: true`);
    }

    for (const [name, src] of [
        ['extension.js', extSrc],
        ['aqi.js', aqiSrc],
        ['aqi-client.js', aqiClientSrc],
        ['aqi-secret.js', aqiSecretSrc],
        ['aqi-view.js', aqiViewSrc],
    ]) {
        ok(!src.includes('_sync('),
            `${name} must never call synchronous *_sync( APIs`);
    }
});

test('no logError call mentions air quality and AQI modules never call logError', () => {
    // Check every logError(...) call in extension.js and menu.js.
    for (const [name, src] of [
        ['extension.js', extSrc],
        ['menu.js', menuSrc],
    ]) {
        const clean = stripComments(src);
        const re = /\blogError\s*\(/g;
        let m;
        while ((m = re.exec(clean))) {
            const args = matchedParen(clean, m.index + m[0].length - 1);
            ok(!/air\s*quality|aqi/i.test(args),
                `${name} logError call must not mention air quality: logError(${args})`);
        }
    }

    // None of the four AQI modules may call logError at all.
    for (const [name, src] of [
        ['aqi.js', aqiSrc],
        ['aqi-client.js', aqiClientSrc],
        ['aqi-secret.js', aqiSecretSrc],
        ['aqi-view.js', aqiViewSrc],
    ]) {
        ok(!/\blogError\b/.test(stripComments(src)),
            `${name} must never call logError`);
    }
});

/* -- Live in-process integration tests (AqiClient + AqiSecretStore) ---- */

async function testAsync(name, fn) {
    let err = null;
    try {
        await fn();
    } catch (e) {
        err = e;
    }
    test(name, () => {
        if (err)
            throw err;
    });
}

function createFakeSecret(modeRef) {
    const searchFlagsSeen = [];
    const fake = {
        Schema: class FakeSchema {},
        SchemaFlags: { NONE: 0 },
        SchemaAttributeType: { STRING: 0 },
        SearchFlags: { NONE: 0, ALL: 2, UNLOCK: 4, LOAD_SECRETS: 8 },
        COLLECTION_DEFAULT: 'default',
        password_search(_schema, _attrs, flags, _cancellable, cb) {
            searchFlagsSeen.push(flags);
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                cb(null, modeRef.current);
                return GLib.SOURCE_REMOVE;
            });
        },
        password_search_finish(mode) {
            if (mode === 'error')
                throw new Error('org.freedesktop.secrets not provided by any .service files');
            if (mode === 'missing')
                return [];
            if (mode === 'locked') {
                return [{
                    get_locked: () => true,
                    get_secret: () => null,
                }];
            }
            return [{
                get_locked: () => false,
                get_secret: () => ({ get_text: () => CANARY_KEYS.airnow }),
            }];
        },
    };
    return { fake, searchFlagsSeen };
}

await testAsync('wiring integration: provider none touches neither Secret nor HTTP', async () => {
    reset();
    let secretLoads = 0;
    const secrets = new AqiSecretStore({
        loadSecret: async () => {
            secretLoads++;
            throw new Error('must not be called when provider is none');
        },
    });
    const client = new AqiClient({ now: () => PINNED_NOW_MS });

    const res = await client.resolve({
        providerId: 'none',
        latitude: LOCATIONS.seattle.lat,
        longitude: LOCATIONS.seattle.lon,
        force: false,
        getKey: id => secrets.lookup(id),
    });

    eq(res.status, 'off');
    eq(res.aqi, null);
    eq(secretLoads, 0, 'provider none must not load gi://Secret: ');
    eq(calls.length, 0, 'provider none must issue zero HTTP calls: ');

    client.destroy();
    secrets.cancel();
});

await testAsync('wiring integration: non-interactive lookup maps missing, locked, and absent keyring with zero HTTP', async () => {
    reset();
    const modeRef = { current: 'missing' };
    const { fake, searchFlagsSeen } = createFakeSecret(modeRef);
    const secrets = new AqiSecretStore({ loadSecret: async () => fake });
    const client = new AqiClient({ now: () => PINNED_NOW_MS });

    const rMissing = await client.resolve({
        providerId: 'airnow',
        latitude: LOCATIONS.seattle.lat,
        longitude: LOCATIONS.seattle.lon,
        force: false,
        getKey: id => secrets.lookup(id),
    });
    eq(rMissing.status, 'no-key');
    eq(rMissing.aqi, null);

    modeRef.current = 'locked';
    const rLocked = await client.resolve({
        providerId: 'airnow',
        latitude: LOCATIONS.seattle.lat,
        longitude: LOCATIONS.seattle.lon,
        force: false,
        getKey: id => secrets.lookup(id),
    });
    eq(rLocked.status, 'keyring-locked');
    eq(rLocked.aqi, null);

    modeRef.current = 'error';
    const rUnavail = await client.resolve({
        providerId: 'airnow',
        latitude: LOCATIONS.seattle.lat,
        longitude: LOCATIONS.seattle.lon,
        force: false,
        getKey: id => secrets.lookup(id),
    });
    eq(rUnavail.status, 'keyring-unavailable');
    eq(rUnavail.aqi, null);

    eq(searchFlagsSeen.length, 3);
    for (const flags of searchFlagsSeen) {
        eq(flags, fake.SearchFlags.LOAD_SECRETS, 'shell lookup must pass LOAD_SECRETS only: ');
        eq(flags & fake.SearchFlags.UNLOCK, 0, 'shell lookup must never set UNLOCK: ');
    }
    eq(calls.length, 0, 'missing/locked/unavailable keyring must issue zero HTTP requests: ');

    client.destroy();
    secrets.cancel();
});

await testAsync('wiring integration: AirNow happy path, invalidate + re-resolve, and destroy() supersession', async () => {
    reset();
    route(/www\.airnowapi\.org/, { status: 200, body: AN_SEA_2P });

    const modeRef = { current: 'ok' };
    const { fake } = createFakeSecret(modeRef);
    const secrets = new AqiSecretStore({ loadSecret: async () => fake });
    const client = new AqiClient({ now: () => PINNED_NOW_MS });

    const r1 = await client.resolve({
        providerId: 'airnow',
        latitude: LOCATIONS.seattle.lat,
        longitude: LOCATIONS.seattle.lon,
        force: false,
        getKey: id => secrets.lookup(id),
    });
    eq(r1.status, 'ok');
    ok(r1.aqi !== null && r1.aqi.providerId === 'airnow', 'expected normalized AirNow reading');
    eq(calls.length, 1);

    // invalidate() mimics settings change -> forces a clean re-fetch on next resolve
    client.invalidate();
    const r2 = await client.resolve({
        providerId: 'airnow',
        latitude: LOCATIONS.seattle.lat,
        longitude: LOCATIONS.seattle.lon,
        force: false,
        getKey: id => secrets.lookup(id),
    });
    eq(r2.status, 'ok');
    eq(calls.length, 2);

    // destroy() + cancel() during an in-flight hung fetch returns superseded cleanly
    reset();
    route(/www\.airnowapi\.org/, { hang: true });
    client.invalidate();
    const pending = client.resolve({
        providerId: 'airnow',
        latitude: LOCATIONS.seattle.lat,
        longitude: LOCATIONS.seattle.lon,
        force: false,
        getKey: id => secrets.lookup(id),
    });
    // Wait one idle turn so resolve() enters the HTTP fetch before destroy()
    await new Promise(resolve => {
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    });
    client.destroy();
    secrets.cancel();

    const r3 = await pending;
    eq(r3.status, 'superseded');
    eq(r3.aqi, null);
    reset();
});

/* -- Live WeatherCoordinator runtime tests (extracted from extension.js) */

function loadWeatherCoordinatorClass({
    WeatherClientCtor,
    AqiClientCtor,
    AqiSecretStoreCtor,
    logFn,
    logErrorFn,
}) {
    const src = `class WeatherCoordinator {${coordinatorBody}}\nreturn WeatherCoordinator;`;
    const factory = new Function(
        'GLib', 'WeatherClient', 'AqiClient', 'AqiSecretStore', 'aqiCoordBucket', 'log', 'logError',
        src,
    );
    return factory(
        GLib, WeatherClientCtor, AqiClientCtor, AqiSecretStoreCtor, aqiCoordBucket, logFn, logErrorFn,
    );
}

function makeFakeSettings(overrides = {}) {
    const map = {
        provider: 'open-meteo',
        'om-model': 'best_match',
        'auto-location': false,
        'location-latitude': LOCATIONS.seattle.lat,
        'location-longitude': LOCATIONS.seattle.lon,
        'location-country-code': 'US',
        'location-name': 'Seattle',
        'refresh-minutes': 15,
        'aqi-provider': 'airnow',
        'aqi-credentials-rev': 0,
        ...overrides,
    };
    return {
        map,
        get_string: k => String(map[k]),
        get_boolean: k => Boolean(map[k]),
        get_double: k => Number(map[k]),
        get_int: k => Number(map[k]),
    };
}

function waitMs(ms) {
    return new Promise(resolve => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    });
}

function makeCoordinatorHarness({
    settingsOverrides = {},
    weatherFetchImpl = null,
    secretMode = 'ok',
    clockStart = PINNED_NOW_MS,
} = {}) {
    let nowMs = clockStart;
    const modeRef = { current: secretMode };
    const { fake: fakeSecret } = createFakeSecret(modeRef);
    const logs = [];
    const errorLogs = [];
    const dataEvents = [];
    const errorEvents = [];
    const aqiEvents = [];

    class FakeWeatherClient {
        constructor(providerId, model) {
            this.providerId = providerId;
            this.model = model;
            this.destroyed = false;
        }

        async fetch(opts) {
            if (weatherFetchImpl)
                return weatherFetchImpl(opts);
            return {
                latitude: opts.latitude,
                longitude: opts.longitude,
                current: { temp: 14, code: 1, isDay: true, wind: 10, timeIso: '2026-11-27T14:00' },
                daily: [],
                hourly: {},
                alerts: [],
            };
        }

        destroy() {
            this.destroyed = true;
        }
    }

    class ClockedAqiClient extends AqiClient {
        constructor() {
            super({ now: () => nowMs, timeoutSec: 10 });
        }
    }

    class InjectedSecretStore extends AqiSecretStore {
        constructor() {
            super({ loadSecret: async () => fakeSecret });
        }
    }

    const WeatherCoordinator = loadWeatherCoordinatorClass({
        WeatherClientCtor: FakeWeatherClient,
        AqiClientCtor: ClockedAqiClient,
        AqiSecretStoreCtor: InjectedSecretStore,
        logFn: msg => logs.push(String(msg)),
        logErrorFn: (err, prefix) => errorLogs.push(`${prefix}: ${err}`),
    });

    const settings = makeFakeSettings(settingsOverrides);
    const coordinator = new WeatherCoordinator(settings);
    coordinator.onData((data, isAuto) => dataEvents.push({ data, isAuto }));
    coordinator.onError(err => errorEvents.push(err));
    coordinator.onAqi(res => aqiEvents.push(res));

    return {
        coordinator,
        settings,
        modeRef,
        logs,
        errorLogs,
        dataEvents,
        errorEvents,
        aqiEvents,
        advance(deltaMs) { nowMs += deltaMs; },
        setNow(ms) { nowMs = ms; },
    };
}

await testAsync('runtime WeatherCoordinator: fetch() delivers weather before hung AQI and weather failure never touches AQI', async () => {
    reset();
    route(/www\.airnowapi\.org/, { hang: true });

    const h = makeCoordinatorHarness();
    await h.coordinator.fetch(false);
    eq(h.dataEvents.length, 1, 'weather onData must resolve while AQI hangs: ');
    eq(h.aqiEvents.length, 0, 'hung AQI must not block fetch() completion: ');
    eq(h.errorEvents.length, 0);
    h.coordinator.destroy();

    // Weather failure fires onError without calling _resolveAqi or logging any AQI line
    reset();
    const hFail = makeCoordinatorHarness({
        weatherFetchImpl: async () => {
            throw new Error('weather upstream down');
        },
    });
    await hFail.coordinator.fetch(false);
    eq(hFail.dataEvents.length, 0);
    eq(hFail.errorEvents.length, 1);
    eq(hFail.aqiEvents.length, 0);
    eq(hFail.logs.length, 0);
    eq(calls.length, 0, 'weather failure must issue zero AQI HTTP calls: ');
    hFail.coordinator.destroy();
    reset();
});

await testAsync('runtime WeatherCoordinator: requestManualRefresh() sets single-shot _aqiForce and bypasses 30-min cache after 5 min', async () => {
    reset();
    route(/www\.airnowapi\.org/, { status: 200, body: AN_SEA_2P });

    const h = makeCoordinatorHarness();
    await h.coordinator.fetch(false);
    await waitMs(15);
    eq(h.aqiEvents.length, 1);
    eq(h.aqiEvents[0].status, 'ok');
    eq(calls.length, 1);

    // Periodic fetch at +10 min stays cached (force=false)
    h.advance(10 * 60 * 1000);
    await h.coordinator.fetch(false);
    await waitMs(15);
    eq(calls.length, 1, 'periodic fetch inside 30 min must use cache: ');
    eq(h.aqiEvents.length, 2);

    // requestManualRefresh() at +10 min sets single-shot _aqiForce=true -> refetches!
    h.coordinator.requestManualRefresh();
    await waitMs(20);
    eq(calls.length, 2, 'requestManualRefresh() after 5 min must force AQI refetch: ');
    eq(h.aqiEvents.length, 3);

    // Subsequent periodic fetch at +16 min does NOT inherit stale _aqiForce=true
    h.advance(6 * 60 * 1000);
    await h.coordinator.fetch(false);
    await waitMs(15);
    eq(calls.length, 2, '_aqiForce must be single-shot and reset to false after one resolve: ');

    // Status-change-only logging: repeated 'ok' emits exactly one log line and zero logError
    eq(h.logs.length, 1, 'identical ok statuses must log only once: ');
    eq(h.logs[0], 'Weatherglass: air quality ok');
    eq(h.errorLogs.length, 0);

    h.coordinator.destroy();
    reset();
});

await testAsync('runtime WeatherCoordinator: refreshAqi() invalidates auth pause and logs only on status transitions', async () => {
    reset();
    route(/www\.airnowapi\.org/, { status: 401, body: 'Unauthorized' });

    const h = makeCoordinatorHarness();
    // refreshAqi() before first weather fetch is a clean no-op
    h.coordinator.refreshAqi();
    await waitMs(15);
    eq(calls.length, 0);
    eq(h.aqiEvents.length, 0);

    // First weather fetch -> AQI hits 401 -> auth-failed pause
    await h.coordinator.fetch(false);
    await waitMs(15);
    eq(h.aqiEvents.length, 1);
    eq(h.aqiEvents[0].status, 'auth-failed');
    eq(h.logs.join('|'), 'Weatherglass: air quality auth-failed');
    eq(h.errorLogs.length, 0);

    // Credentials rev bumps -> refreshAqi() invalidates pause and recovers to 'ok'
    reset();
    route(/www\.airnowapi\.org/, { status: 200, body: AN_SEA_2P });
    h.coordinator.refreshAqi();
    await waitMs(15);
    eq(h.aqiEvents.length, 2);
    eq(h.aqiEvents[1].status, 'ok');
    eq(h.aqiEvents[1].aqi.aqi, 42);

    // Provider switched to 'none' -> refreshAqi() delivers 'off' with null aqi
    h.settings.map['aqi-provider'] = 'none';
    h.coordinator.refreshAqi();
    await waitMs(15);
    eq(h.aqiEvents.length, 3);
    eq(h.aqiEvents[2].status, 'off');
    eq(h.aqiEvents[2].aqi, null);
    eq(JSON.stringify(h.logs), JSON.stringify([
        'Weatherglass: air quality auth-failed',
        'Weatherglass: air quality ok',
        'Weatherglass: air quality off',
    ]));
    eq(h.errorLogs.length, 0);

    h.coordinator.destroy();
    reset();
});

await testAsync('runtime WeatherCoordinator + AqiPanelState (B-3): city switch clears SF AQI immediately and drops in-flight race', async () => {
    reset();
    const panel = new AqiPanelState({ now: () => PINNED_NOW_MS });
    let menuOpen = false;

    const h = makeCoordinatorHarness({
        settingsOverrides: {
            'location-latitude': 37.7749,
            'location-longitude': -122.4194,
            'location-name': 'San Francisco',
        },
    });
    h.coordinator.onData(data => {
        panel.setLocation(data.latitude, data.longitude);
    });
    h.coordinator.onAqi(({ status, aqi }) => {
        if (status === 'off')
            panel.clearAqi();
        else
            panel.setAqi(aqi, { defer: menuOpen });
    });

    // 1. Load San Francisco with AirNow AQI 42.
    route(c => c.url.includes('latitude=37.7749'), { status: 200, body: AN_SEA_2P });
    await h.coordinator.fetch(false);
    await waitMs(15);
    ok(panel.aqi !== null && panel.aqi.aqi === 42, 'San Francisco AQI must be shown');

    // 2. Open menu, switch city to Tokyo (AirNow returns [] -> no-coverage).
    menuOpen = true;
    panel.flushAqi();
    reset();
    route(c => c.url.includes('latitude=35.6762'), { status: 200, body: AN_EMPTY });
    h.settings.map['location-latitude'] = 35.6762;
    h.settings.map['location-longitude'] = 139.6503;
    h.settings.map['location-name'] = 'Tokyo';
    await h.coordinator.fetch(true);
    // Immediately after render (before AQI settles), SF AQI must already be gone!
    eq(panel.aqi, null, 'B-3: Tokyo render must clear San Francisco AQI immediately: ');
    eq(panel.pending, null);

    await waitMs(15);
    eq(panel.aqi, null, 'B-3: Tokyo no-coverage with menu open must never keep SF AQI: ');
    eq(panel.pending, null);

    // 3. Slow SF AQI in-flight when user switches to Tokyo -> SF late result must be dropped!
    reset();
    menuOpen = false;
    route(c => c.url.includes('latitude=37.7749'), { status: 200, body: AN_SEA_2P, delayMs: 60 });
    route(c => c.url.includes('latitude=35.6762'), { status: 200, body: AN_EMPTY, delayMs: 5 });
    h.settings.map['location-latitude'] = 37.7749;
    h.settings.map['location-longitude'] = -122.4194;
    await h.coordinator.fetch(true);
    await waitMs(10);
    h.settings.map['location-latitude'] = 35.6762;
    h.settings.map['location-longitude'] = 139.6503;
    await h.coordinator.fetch(true);
    await waitMs(80);
    eq(panel.aqi, null, 'B-3: late SF AQI must never land on Tokyo card: ');

    h.coordinator.destroy();
    reset();
});

await testAsync('runtime WeatherCoordinator: destroy() during hung AQI cancels client/store and ignores late result', async () => {
    reset();
    route(/www\.airnowapi\.org/, { hang: true });

    const h = makeCoordinatorHarness();
    await h.coordinator.fetch(false);
    await waitMs(15);
    eq(calls.length, 1);

    h.coordinator.destroy();
    await waitMs(20);
    eq(h.aqiEvents.length, 0, 'destroyed coordinator must not deliver late AQI callback: ');
    eq(h.errorLogs.length, 0);
    reset();
});

report('aqi-wiring');
