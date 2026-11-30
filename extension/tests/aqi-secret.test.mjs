/* tests/aqi-secret.test.mjs -- Unit and source locks for extension/aqi-secret.js.
 * Always injects a fake Secret namespace through loadSecret (never touches the
 * real keyring).
 */
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {file, test, eq, ok, report} from './harness.mjs';
import {AqiSecretStore} from '../aqi-secret.js';

file('aqi-secret');

const AIRNOW_CANARY = 'QA0AIRNOW0CANARY0KEY0c3f1a9e27b54';
const OPENAQ_CANARY = 'QA0OPENAQ0CANARY0KEY0e8d2b6f41a07';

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

function makeItem({locked = false, text = AIRNOW_CANARY, nullSecret = false} = {}) {
    return {
        get_locked: () => locked,
        get_secret: () => {
            if (locked || nullSecret)
                return null;
            return {get_text: () => text};
        },
    };
}

function createFakeSecret(handlers = {}) {
    const schemas = [];
    const calls = {
        search: [],
        store: [],
        clear: [],
    };

    class FakeSchema {
        constructor(name, flags, attributes) {
            this.name = name;
            this.flags = flags;
            this.attributes = attributes;
            schemas.push(this);
        }
    }

    const fake = {
        Schema: FakeSchema,
        SchemaFlags: {
            NONE: 0,
            DONT_MATCH_NAME: 2,
        },
        SchemaAttributeType: {
            STRING: 0,
            INTEGER: 1,
            BOOLEAN: 2,
        },
        SearchFlags: {
            NONE: 0,
            ALL: 2,
            UNLOCK: 4,
            LOAD_SECRETS: 8,
        },
        COLLECTION_DEFAULT: 'default',

        password_search(schema, attrs, flags, cancellable, cb) {
            const call = {schema, attrs, flags, cancellable};
            calls.search.push(call);
            if (handlers.onSearch) {
                handlers.onSearch(call, cb);
                return;
            }
            const token = handlers.searchResult
                ? handlers.searchResult(call)
                : {items: []};
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                cb(null, token);
                return GLib.SOURCE_REMOVE;
            });
        },

        password_search_finish(token) {
            if (token.error)
                throw token.error;
            return token.items;
        },

        password_store(schema, attrs, collection, label, password, cancellable, cb) {
            const call = {schema, attrs, collection, label, password, cancellable};
            calls.store.push(call);
            if (handlers.onStore) {
                handlers.onStore(call, cb);
                return;
            }
            const token = handlers.storeResult
                ? handlers.storeResult(call)
                : {value: true};
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                cb(null, token);
                return GLib.SOURCE_REMOVE;
            });
        },

        password_store_finish(token) {
            if (token.error)
                throw token.error;
            return token.value;
        },

        password_clear(schema, attrs, cancellable, cb) {
            const call = {schema, attrs, cancellable};
            calls.clear.push(call);
            if (handlers.onClear) {
                handlers.onClear(call, cb);
                return;
            }
            const token = handlers.clearResult
                ? handlers.clearResult(call)
                : {value: true};
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                cb(null, token);
                return GLib.SOURCE_REMOVE;
            });
        },

        password_clear_finish(token) {
            if (token.error)
                throw token.error;
            return token.value;
        },
    };

    return {fake, schemas, calls};
}

const origPrint = globalThis.print;
const origPrinterr = globalThis.printerr;
let activeLogCapture = null;

GLib.log_set_writer_func((level, fields) => {
    const msg = fields.MESSAGE ? new TextDecoder().decode(fields.MESSAGE) : '';
    if (activeLogCapture) {
        activeLogCapture.push(`glib(${level}): ${msg}`);
        return GLib.LogWriterOutput.HANDLED;
    }
    const isErr = (level & (GLib.LogLevelFlags.LEVEL_ERROR |
        GLib.LogLevelFlags.LEVEL_CRITICAL |
        GLib.LogLevelFlags.LEVEL_WARNING)) !== 0;
    if (isErr)
        origPrinterr(msg);
    else
        origPrint(msg);
    return GLib.LogWriterOutput.HANDLED;
});

function captureLogs(fn) {
    const records = [];
    const saved = {
        log: globalThis.log,
        logError: globalThis.logError,
        print: globalThis.print,
        printerr: globalThis.printerr,
    };
    const record = kind => (...args) => records.push(`${kind}: ${args.map(String).join(' ')}`);
    activeLogCapture = records;
    globalThis.log = record('log');
    globalThis.logError = record('logError');
    globalThis.print = record('print');
    globalThis.printerr = record('printerr');

    return Promise.resolve().then(fn).finally(() => {
        activeLogCapture = null;
        globalThis.log = saved.log;
        globalThis.logError = saved.logError;
        globalThis.print = saved.print;
        globalThis.printerr = saved.printerr;
    }).then(result => ({result, records}));
}

/* -- (a) lookup flags: default LOAD_SECRETS vs interactive LOAD_SECRETS|UNLOCK */

await testAsync('(a) default lookup passes LOAD_SECRETS; interactive passes LOAD_SECRETS | UNLOCK', async () => {
    const {fake, calls} = createFakeSecret({
        searchResult: () => ({items: [makeItem({text: AIRNOW_CANARY})]}),
    });
    const store = new AqiSecretStore({loadSecret: async () => fake});

    await store.lookup('airnow');
    await store.lookup('airnow', {interactive: false});
    await store.lookup('openaq', {interactive: true});

    eq(calls.search.length, 3);
    eq(calls.search[0].flags, fake.SearchFlags.LOAD_SECRETS, 'default lookup flags: ');
    eq(calls.search[0].flags & fake.SearchFlags.UNLOCK, 0, 'default lookup must not set UNLOCK: ');
    eq(calls.search[1].flags, fake.SearchFlags.LOAD_SECRETS, 'explicit interactive:false flags: ');
    eq(calls.search[2].flags, fake.SearchFlags.LOAD_SECRETS | fake.SearchFlags.UNLOCK,
        'interactive lookup flags: ');
    ok(calls.search[0].cancellable instanceof Gio.Cancellable, 'search passes Gio.Cancellable');
});

/* -- (b) the four lookup statuses -------------------------------------- */

await testAsync('(b) lookup maps unlocked item, empty, locked item, and error to ok/missing/locked/unavailable', async () => {
    let mode = 'ok';
    const {fake} = createFakeSecret({
        searchResult: () => {
            if (mode === 'ok')
                return {items: [makeItem({locked: false, text: OPENAQ_CANARY})]};
            if (mode === 'missing')
                return {items: []};
            if (mode === 'locked')
                return {items: [makeItem({locked: true})]};
            if (mode === 'null-secret')
                return {items: [makeItem({locked: false, nullSecret: true})]};
            if (mode === 'binary-secret')
                return {items: [makeItem({locked: false, text: null})]};
            return {error: new Error('D-Bus org.freedesktop.secrets unavailable')};
        },
    });
    const store = new AqiSecretStore({loadSecret: async () => fake});

    mode = 'ok';
    const rOk = await store.lookup('openaq');
    eq(rOk.status, 'ok');
    eq(rOk.key, OPENAQ_CANARY);

    mode = 'missing';
    const rMissing = await store.lookup('openaq');
    eq(rMissing.status, 'missing');
    eq(rMissing.key, null);

    mode = 'locked';
    const rLocked = await store.lookup('openaq');
    eq(rLocked.status, 'locked');
    eq(rLocked.key, null);

    mode = 'error';
    const rUnavail = await store.lookup('openaq');
    eq(rUnavail.status, 'unavailable');
    eq(rUnavail.key, null);

    mode = 'null-secret';
    const rNullSecret = await store.lookup('openaq');
    eq(rNullSecret.status, 'unavailable');
    eq(rNullSecret.key, null);

    mode = 'binary-secret';
    const rBinary = await store.lookup('openaq');
    eq(rBinary.status, 'unavailable');
    eq(rBinary.key, null);
});

/* -- (c) attributes, schema name, lazy caching, and store labels ------- */

await testAsync('(c) schema name, attributes, lazy caching, and store labels match contract', async () => {
    let loadCalls = 0;
    const {fake, schemas, calls} = createFakeSecret();
    const store = new AqiSecretStore({
        loadSecret: async () => {
            loadCalls++;
            return fake;
        },
    });

    // construction must not import Secret or construct Schema eagerly
    eq(loadCalls, 0, 'constructor must not call loadSecret: ');
    eq(schemas.length, 0, 'constructor must not create Secret.Schema: ');

    await store.lookup('airnow');
    await store.store('airnow', AIRNOW_CANARY);
    await store.store('openaq', OPENAQ_CANARY);
    await store.clear('openaq');

    eq(loadCalls, 1, 'loadSecret must be cached after first success: ');
    eq(schemas.length, 1, 'Secret.Schema must be constructed once and cached: ');
    eq(schemas[0].name, 'dev.vijaybala.weatherglass.AirQualityKey');
    eq(schemas[0].flags, fake.SchemaFlags.NONE);
    eq(JSON.stringify(schemas[0].attributes), JSON.stringify({
        application: fake.SchemaAttributeType.STRING,
        provider: fake.SchemaAttributeType.STRING,
    }));

    eq(JSON.stringify(calls.search[0].attrs), JSON.stringify({
        application: 'weatherglass@vijaybala.dev',
        provider: 'airnow',
    }));
    eq(calls.search[0].schema, schemas[0]);

    eq(calls.store.length, 2);
    eq(calls.store[0].schema, schemas[0]);
    eq(calls.store[0].collection, fake.COLLECTION_DEFAULT);
    eq(calls.store[0].label, 'Weatherglass AirNow API key');
    eq(calls.store[0].password, AIRNOW_CANARY);
    eq(JSON.stringify(calls.store[0].attrs), JSON.stringify({
        application: 'weatherglass@vijaybala.dev',
        provider: 'airnow',
    }));

    eq(calls.store[1].collection, fake.COLLECTION_DEFAULT);
    eq(calls.store[1].label, 'Weatherglass OpenAQ API key');
    eq(calls.store[1].password, OPENAQ_CANARY);
    eq(JSON.stringify(calls.store[1].attrs), JSON.stringify({
        application: 'weatherglass@vijaybala.dev',
        provider: 'openaq',
    }));

    eq(calls.clear.length, 1);
    eq(calls.clear[0].schema, schemas[0]);
    eq(JSON.stringify(calls.clear[0].attrs), JSON.stringify({
        application: 'weatherglass@vijaybala.dev',
        provider: 'openaq',
    }));
});

/* -- (d) store and clear status mapping -------------------------------- */

await testAsync('(d) store and clear status mapping including rejecting fakes', async () => {
    let storeMode = 'ok';
    let clearMode = 'ok';
    const {fake} = createFakeSecret({
        storeResult: () => {
            if (storeMode === 'ok')
                return {value: true};
            if (storeMode === 'false')
                return {value: false};
            return {error: new Error('keyring locked or unavailable')};
        },
        clearResult: () => {
            if (clearMode === 'ok')
                return {value: true};
            if (clearMode === 'missing')
                return {value: false};
            return {error: new Error('keyring unavailable')};
        },
    });
    const store = new AqiSecretStore({loadSecret: async () => fake});

    storeMode = 'ok';
    eq((await store.store('airnow', AIRNOW_CANARY)).status, 'ok');
    storeMode = 'false';
    eq((await store.store('airnow', AIRNOW_CANARY)).status, 'unavailable');
    storeMode = 'error';
    eq((await store.store('airnow', AIRNOW_CANARY)).status, 'unavailable');

    clearMode = 'ok';
    eq((await store.clear('airnow')).status, 'ok');
    clearMode = 'missing';
    eq((await store.clear('airnow')).status, 'missing');
    clearMode = 'error';
    eq((await store.clear('airnow')).status, 'unavailable');

    // synchronous throw inside invoke also maps cleanly to unavailable
    const throwingFake = createFakeSecret({
        onStore: () => {
            throw new Error('sync store throw');
        },
        onClear: () => {
            throw new Error('sync clear throw');
        },
    }).fake;
    const syncStore = new AqiSecretStore({loadSecret: async () => throwingFake});
    eq((await syncStore.store('openaq', OPENAQ_CANARY)).status, 'unavailable');
    eq((await syncStore.clear('openaq')).status, 'unavailable');
});

/* -- (e) rejecting loadSecret -> unavailable, nothing logged ----------- */

await testAsync('(e) rejecting loadSecret returns unavailable for lookup/store/clear with nothing logged', async () => {
    const store = new AqiSecretStore({
        loadSecret: () => Promise.reject(new Error('Typelib file for namespace Secret not found')),
    });

    const {result, records} = await captureLogs(async () => {
        const l = await store.lookup('airnow');
        const li = await store.lookup('openaq', {interactive: true});
        const s = await store.store('airnow', AIRNOW_CANARY);
        const c = await store.clear('airnow');
        return {l, li, s, c};
    });

    eq(result.l.status, 'unavailable');
    eq(result.l.key, null);
    eq(result.li.status, 'unavailable');
    eq(result.li.key, null);
    eq(result.s.status, 'unavailable');
    eq(result.c.status, 'unavailable');
    eq(records.length, 0, `expected nothing logged, got: ${records.join('; ')}`);
});

await testAsync('(e2) failed libsecret calls log nothing and never echo canary keys', async () => {
    const {fake} = createFakeSecret({
        searchResult: () => ({error: new Error(`search failed for ${AIRNOW_CANARY}`)}),
        storeResult: () => ({error: new Error(`store failed for ${OPENAQ_CANARY}`)}),
        clearResult: () => ({error: new Error('clear failed')}),
    });
    const store = new AqiSecretStore({loadSecret: async () => fake});

    const {result, records} = await captureLogs(async () => ({
        l: await store.lookup('airnow'),
        s: await store.store('openaq', OPENAQ_CANARY),
        c: await store.clear('openaq'),
    }));

    eq(result.l.status, 'unavailable');
    eq(result.s.status, 'unavailable');
    eq(result.c.status, 'unavailable');
    eq(records.length, 0, `expected nothing logged, got: ${records.join('; ')}`);
});

/* -- (f) source lock on extension/aqi-secret.js ------------------------ */

test('(f) source lock: no _sync(, _promisify, Secret.Service, Collection; UNLOCK once behind interactive', () => {
    const root = Gio.File.new_for_uri(import.meta.url).get_parent().get_parent().get_path();
    const [okRead, bytes] = Gio.File.new_for_path(`${root}/aqi-secret.js`).load_contents(null);
    ok(okRead, 'must read extension/aqi-secret.js');
    const src = new TextDecoder().decode(bytes);

    ok(!src.includes('_sync('), 'aqi-secret.js must never call *_sync(');
    ok(!src.includes('_promisify'), 'aqi-secret.js must never call Gio._promisify');
    ok(!src.includes('Secret.Service'), 'aqi-secret.js must never use Secret.Service');
    ok(!src.includes('Collection'), 'aqi-secret.js must never reference Secret.Collection');
    ok(!src.includes('password_lookup'), 'aqi-secret.js must use password_search, not password_lookup');

    const unlockMatches = src.match(/\bUNLOCK\b/g) || [];
    eq(unlockMatches.length, 1, 'token UNLOCK must appear exactly once in aqi-secret.js: ');
    ok(/interactive[\s\S]{0,120}SearchFlags\.UNLOCK/.test(src),
        'UNLOCK must be gated behind interactive');

    ok(!/^\s*import\s+[^;]*['"]gi:\/\/Secret/m.test(src),
        'gi://Secret must be imported dynamically, never at module top level');
    ok(!/\b(?:logError|log\(|console\.)/.test(src),
        'aqi-secret.js must log nothing');
});

/* -- (g) cancel() twice is safe and cancels pending operations --------- */

await testAsync('(g) cancel() twice is safe when idle and aborts pending calls cleanly', async () => {
    const idleStore = new AqiSecretStore({loadSecret: async () => createFakeSecret().fake});
    idleStore.cancel();
    idleStore.cancel();

    let searchStarted;
    const searchReady = new Promise(resolve => {
        searchStarted = resolve;
    });
    let seenCancellable = null;

    const {fake} = createFakeSecret({
        onSearch(call, cb) {
            seenCancellable = call.cancellable;
            call.cancellable.connect(() => {
                GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                    cb(null, {
                        error: new GLib.Error(
                            Gio.io_error_quark(),
                            Gio.IOErrorEnum.CANCELLED,
                            'Operation was cancelled',
                        ),
                    });
                    return GLib.SOURCE_REMOVE;
                });
            });
            searchStarted();
        },
    });
    const store = new AqiSecretStore({loadSecret: async () => fake});

    const pending = store.lookup('airnow');
    await searchReady;
    ok(seenCancellable instanceof Gio.Cancellable, 'in-flight search received Gio.Cancellable');
    ok(!seenCancellable.is_cancelled(), 'cancellable starts active');

    store.cancel();
    ok(seenCancellable.is_cancelled(), 'first cancel() cancels pending Gio.Cancellable');
    store.cancel();
    ok(seenCancellable.is_cancelled(), 'second cancel() is safe and idempotent');

    const res = await pending;
    eq(res.status, 'unavailable');
    eq(res.key, null);

    // cancel() while loadSecret is still pending skips invoking password_search
    let resolveLoad = null;
    let loadStarted;
    const loadReady = new Promise(resolve => {
        loadStarted = resolve;
    });
    const {fake: lateFake, calls: lateCalls} = createFakeSecret({
        searchResult: () => ({items: [makeItem({text: OPENAQ_CANARY})]}),
    });
    const loadingStore = new AqiSecretStore({
        loadSecret: () => new Promise(resolve => {
            resolveLoad = () => resolve(lateFake);
            loadStarted();
        }),
    });
    const pendingLoad = loadingStore.lookup('openaq');
    await loadReady;
    loadingStore.cancel();
    loadingStore.cancel();
    resolveLoad();
    const lateRes = await pendingLoad;
    eq(lateRes.status, 'unavailable');
    eq(lateRes.key, null);
    eq(lateCalls.search.length, 0,
        'cancelled lookup must not start password_search after loadSecret resolves: ');

    // subsequent call after cancel() still succeeds cleanly
    const afterCancel = await loadingStore.lookup('openaq');
    eq(afterCancel.status, 'ok');
    eq(afterCancel.key, OPENAQ_CANARY);
});

report('aqi-secret');
