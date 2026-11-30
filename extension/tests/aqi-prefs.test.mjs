/* tests/aqi-prefs.test.mjs -- source locks and runtime behavioral tests for the
 * Preferences Air quality group and key lifecycle (design-doc.md §3.4, §4.7,
 * §6.3; Dev-B; Review B-2 & B-4).
 */
import { calls, route, reset } from './soup-mock.mjs';
import { file, test, eq, ok, report } from './harness.mjs';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import { AQI_KEY_MASK, stripAqiKey, AqiPrefsController } from '../aqi-view.js';
import { validateAqiKey } from '../aqi-client.js';
import { AqiSecretStore } from '../aqi-secret.js';
import {
    PINNED_NOW_MS, CANARY_KEYS, LOCATIONS,
    AN_SEA_2P, AN_EMPTY, OQ_LOC_BERLIN, OQ_EMPTY, OQ_429,
} from './aqi-fixtures.mjs';

file('aqi-prefs');

const ROOT = Gio.File.new_for_uri(import.meta.url)
    .get_parent().get_parent().get_path();

const read = rel => {
    const path = `${ROOT}/${rel}`;
    const [success, bytes] = Gio.File.new_for_path(path).load_contents(null);
    ok(success, `unreadable: ${path}`);
    return new TextDecoder().decode(bytes);
};

const prefsRaw = read('prefs.js');
const potRaw = read('po/weatherglass@vijaybala.dev.pot');

// Strip JS comments while keeping string literals intact.
const stripComments = src => src.replace(
    /(['"`])(?:\\.|(?!\1)[^\\\n])*\1|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (m, quote) => (quote ? m : ''),
);

const prefsClean = stripComments(prefsRaw);

const extractMethod = (src, name) => {
    const re = new RegExp(`^\\s{4}${name}\\s*\\(`, 'm');
    const match = re.exec(src);
    ok(match, `method ${name} not found in prefs.js`);
    const open = src.indexOf('{', match.index);
    ok(open !== -1, `opening brace for ${name} not found`);
    let depth = 0;
    for (let i = open; i < src.length; i++) {
        if (src[i] === '{')
            depth++;
        else if (src[i] === '}' && --depth === 0)
            return src.slice(match.index, i + 1);
    }
    throw new Error(`unbalanced braces in ${name}`);
};

const dataPageSrc = extractMethod(prefsClean, '_dataPage');
const aqGroupSrc = extractMethod(prefsClean, '_buildAirQualityGroup');

test('prefs.js imports shared AQI modules and does not redeclare provider ids', () => {
    ok(/import\s*\{[^}]*\bAQI_PROVIDER_IDS\b[^}]*\bAQI_PROVIDERS\b[^}]*\}\s*from\s*['"]\.\/aqi\.js['"]/.test(prefsClean) ||
       /import\s*\{[^}]*\bAQI_PROVIDERS\b[^}]*\bAQI_PROVIDER_IDS\b[^}]*\}\s*from\s*['"]\.\/aqi\.js['"]/.test(prefsClean),
        'prefs.js must import AQI_PROVIDER_IDS and AQI_PROVIDERS from ./aqi.js');
    ok(/import\s*\{[^}]*\baqiPrefsStrings\b[^}]*\}\s*from\s*['"]\.\/aqi-view\.js['"]/.test(prefsClean) &&
       /import\s*\{[^}]*\bAqiPrefsController\b[^}]*\}\s*from\s*['"]\.\/aqi-view\.js['"]/.test(prefsClean),
        'prefs.js must import aqiPrefsStrings and AqiPrefsController from ./aqi-view.js');
    ok(/import\s*\{[^}]*\bvalidateAqiKey\b[^}]*\}\s*from\s*['"]\.\/aqi-client\.js['"]/.test(prefsClean),
        'prefs.js must import validateAqiKey from ./aqi-client.js');
    ok(/import\s*\{[^}]*\bAqiSecretStore\b[^}]*\}\s*from\s*['"]\.\/aqi-secret\.js['"]/.test(prefsClean),
        'prefs.js must import AqiSecretStore from ./aqi-secret.js');
    ok(!/\[\s*['"]none['"]\s*,\s*['"]airnow['"]\s*,\s*['"]openaq['"]\s*\]/.test(prefsClean),
        'prefs.js must not redeclare the three AQI provider ids');
    ok(!/['"]airnow['"]|['"]openaq['"]/.test(prefsClean),
        'prefs.js must not hardcode airnow/openaq provider ids; read AQI_PROVIDER_IDS and AQI_PROVIDERS');
    ok(!/gi:\/\/Secret/.test(prefsClean),
        'prefs.js must access the keyring only through AqiSecretStore, not gi://Secret directly');
});

test('all twelve design-doc §4.7 GTK widget names are registered via set_name', () => {
    const names = [
        'aqi-group',
        'aqi-provider-row',
        'aqi-key-row',
        'aqi-key-apply',
        'aqi-status-row',
        'aqi-test-again',
        'aqi-remove-key',
        'aqi-confirm-row',
        'aqi-keep',
        'aqi-confirm-remove',
        'aqi-get-key-row',
        'aqi-credit',
    ];
    for (const name of names) {
        const re = new RegExp(`\\.set_name\\(\\s*['"]${name}['"]\\s*\\)`);
        ok(re.test(aqGroupSrc), `_buildAirQualityGroup must register widget name '${name}' via set_name`);
    }
});

test('prefs.js obeys GTK4, Dev-B apply button, and async keyring bans', () => {
    ok(!/\.destroy\s*\(/.test(prefsClean),
        'prefs.js must not call .destroy( (removed in GTK4)');
    ok(!/show[_-]apply[_-]button/.test(prefsClean),
        'prefs.js must not use show_apply_button (Dev-B owns a suffix Gtk.Button)');
    ok(!/_sync\s*\(/.test(prefsClean),
        'prefs.js must not call any *_sync( API');
    ok(aqGroupSrc.includes('new Adw.PasswordEntryRow('),
        '_buildAirQualityGroup must use Adw.PasswordEntryRow');
    ok(aqGroupSrc.includes("'entry-activated'"),
        '_buildAirQualityGroup must handle Enter via entry-activated');
});

test('GSettings writes stay strictly within the aqi-provider and aqi-credentials-rev contract', () => {
    const stringOrValueRe = /\.set_(?:string|value)\(\s*['"](aqi-[^'"]+)['"]/g;
    for (const m of prefsClean.matchAll(stringOrValueRe)) {
        eq(m[1], 'aqi-provider',
            `set_string/set_value on '${m[1]}' is forbidden; only 'aqi-provider' may use set_string`);
    }

    const revWrites = [...prefsClean.matchAll(/\.set_(\w+)\(\s*['"]aqi-credentials-rev['"]/g)];
    ok(revWrites.length >= 1, 'prefs.js must write aqi-credentials-rev');
    for (const m of revWrites)
        eq(m[1], 'int', `aqi-credentials-rev must be written only through set_int, found set_${m[1]}`);

    const anyAqiWrites = [...prefsClean.matchAll(
        /\.set_(?:string|value|int|int64|uint|uint64|boolean|double|strv|enum|flags)\(\s*['"](aqi-[^'"]+)['"]/g,
    )].map(m => m[1]);
    for (const key of anyAqiWrites) {
        ok(key === 'aqi-provider' || key === 'aqi-credentials-rev',
            `unexpected aqi-* GSettings write key: ${key}`);
    }

    ok(!/settings\.set_string\(\s*['"]provider['"]/.test(aqGroupSrc),
        '_buildAirQualityGroup must never touch the weather provider key');
});

test('_dataPage inserts _buildAirQualityGroup between _buildProviderGroup and _buildUpdatesGroup', () => {
    const provIdx = dataPageSrc.indexOf('this._buildProviderGroup(');
    const aqiIdx = dataPageSrc.indexOf('this._buildAirQualityGroup(');
    const updIdx = dataPageSrc.indexOf('this._buildUpdatesGroup(');
    ok(provIdx !== -1 && aqiIdx !== -1 && updIdx !== -1,
        '_dataPage must add provider, air quality, and updates groups');
    ok(provIdx < aqiIdx && aqiIdx < updIdx,
        '_buildAirQualityGroup must be added between _buildProviderGroup and _buildUpdatesGroup');
});

test('_buildAirQualityGroup adds no new literal msgids and never calls logError', () => {
    const potMsgids = new Set(
        [...potRaw.matchAll(/^msgid\s+"([^"]*)"/gm)].map(m => m[1]),
    );
    const literals = [...aqGroupSrc.matchAll(/\b(?:_|N_)\(\s*(['"])((?:\\.|(?!\1)[^\\\n])*)\1\s*\)/g)];
    for (const m of literals) {
        ok(potMsgids.has(m[2]),
            `_buildAirQualityGroup must not introduce new literal msgid '${m[2]}'`);
    }
    ok(!/\blogError\s*\(/.test(aqGroupSrc),
        '_buildAirQualityGroup must never call logError (AQI errors never log keys or causes)');
});

test('_buildAirQualityGroup wires cleanup, non-interactive load, interactive Test Again, and coverage gating', () => {
    ok(/close-request/.test(aqGroupSrc) && /store\.cancel\(\)/.test(aqGroupSrc),
        '_buildAirQualityGroup must cancel validation and call store.cancel() on close-request');
    ok(/store\.lookup\(\s*providerId\s*\)/.test(aqGroupSrc),
        'window open / provider switch must call non-interactive store.lookup(providerId)');
    ok(/store\.lookup\(\s*providerId\s*,\s*\{\s*interactive:\s*true\s*\}\s*\)/.test(aqGroupSrc),
        'Test Again must call store.lookup(providerId, { interactive: true })');
    ok(aqGroupSrc.includes("settings.get_boolean('auto-location')") &&
       aqGroupSrc.includes("settings.get_string('location-name')"),
        'coverage check must gate coords on auto-location and read location-name for {place}');
});

test('_buildAirQualityGroup adds a max-width 400sp Adw.Breakpoint moving status/confirm actions into narrow rows', () => {
    ok(/Adw\.BreakpointCondition\.parse\(\s*['"]max-width:\s*400sp['"]\s*\)/.test(aqGroupSrc),
        '_buildAirQualityGroup must configure an Adw.Breakpoint at max-width: 400sp');
    ok(/window\.add_breakpoint\s*\(/.test(aqGroupSrc),
        '_buildAirQualityGroup must register the narrow breakpoint on window');
    ok(/\.connect\(\s*['"]apply['"]/.test(aqGroupSrc) && /\.connect\(\s*['"]unapply['"]/.test(aqGroupSrc),
        'narrow breakpoint must connect both apply and unapply handlers');
    for (const name of ['aqi-status-actions-row', 'aqi-confirm-actions-row']) {
        ok(new RegExp(`['"]${name}['"]`).test(aqGroupSrc),
            `_buildAirQualityGroup must register narrow action row '${name}'`);
    }
    ok(/statusActions\.row\.visible\s*=\s*narrowLayout\s*&&\s*statusRow\.visible\s*&&\s*hasStatusBtns/.test(aqGroupSrc),
        'statusActions row must hide whenever narrowLayout is off, statusRow is hidden, or no status buttons are visible');
    ok(/confirmActions\.row\.visible\s*=\s*narrowLayout\s*&&\s*confirmRow\.visible/.test(aqGroupSrc),
        'confirmActions row must hide whenever narrowLayout is off or confirmRow is hidden');
});

/* -- Runtime behavioral tests for AqiPrefsController ------------------- */

async function testAsync(name, fn) {
    reset();
    let err = null;
    try {
        await fn();
    } catch (e) {
        err = e;
    } finally {
        reset();
    }
    test(name, () => {
        if (err)
            throw err;
    });
}

function createFakeSecretBackend() {
    const items = new Map();
    const state = {
        locked: false,
        unavailable: false,
        clearFails: false,
        storeFails: false,
        loadCalls: 0,
        searchFlags: [],
    };
    const fake = {
        Schema: class FakeSchema {},
        SchemaFlags: { NONE: 0 },
        SchemaAttributeType: { STRING: 0 },
        SearchFlags: { NONE: 0, ALL: 2, UNLOCK: 4, LOAD_SECRETS: 8 },
        COLLECTION_DEFAULT: 'default',
        password_search(_schema, attrs, flags, _cancellable, cb) {
            state.searchFlags.push(flags);
            const provider = attrs.provider;
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                cb(null, { provider, flags });
                return GLib.SOURCE_REMOVE;
            });
        },
        password_search_finish({ provider }) {
            if (state.unavailable)
                throw new Error('org.freedesktop.secrets unavailable');
            if (!items.has(provider))
                return [];
            if (state.locked) {
                return [{
                    get_locked: () => true,
                    get_secret: () => null,
                }];
            }
            const secret = items.get(provider);
            return [{
                get_locked: () => false,
                get_secret: () => ({ get_text: () => secret }),
            }];
        },
        password_store(_schema, attrs, _col, _label, password, _cancellable, cb) {
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                cb(null, { provider: attrs.provider, password });
                return GLib.SOURCE_REMOVE;
            });
        },
        password_store_finish({ provider, password }) {
            if (state.unavailable || state.storeFails)
                throw new Error('store failed');
            items.set(provider, password);
            return true;
        },
        password_clear(_schema, attrs, _cancellable, cb) {
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                cb(null, { provider: attrs.provider });
                return GLib.SOURCE_REMOVE;
            });
        },
        password_clear_finish({ provider }) {
            if (state.unavailable || state.clearFails)
                throw new Error('clear failed');
            return items.delete(provider);
        },
    };
    const store = new AqiSecretStore({
        loadSecret: async () => {
            state.loadCalls++;
            return fake;
        },
    });
    return { items, state, fake, store };
}

function createPrefsHarness({
    providerId = 'none',
    autoLocation = false,
    coords = { latitude: LOCATIONS.seattle.lat, longitude: LOCATIONS.seattle.lon },
    place = 'Seattle',
    nowMs = PINNED_NOW_MS,
} = {}) {
    const backend = createFakeSecretBackend();
    let currentProvider = providerId;
    let isAuto = autoLocation;
    let currentCoords = coords;
    let currentPlace = place;
    let rev = 0;
    let validationCancellable = null;

    const ui = {
        entryText: '',
        entryError: false,
        providerVisible: false,
        confirmVisible: false,
        busy: false,
        applyVisible: false,
        applySensitive: false,
        testVisible: false,
        testSensitive: false,
        removeVisible: false,
        removeSensitive: false,
        statusState: null,
        statusView: null,
        providerStrings: null,
        statusHistory: [],
    };

    const cancelValidation = () => {
        if (validationCancellable) {
            validationCancellable.cancel();
            validationCancellable = null;
        }
    };

    const controller = new AqiPrefsController({
        getProviderId: () => currentProvider,
        getPlace: () => currentPlace,
        getEntryText: () => ui.entryText,
        setEntryText: text => { ui.entryText = text; },
        setEntryError: hasError => { ui.entryError = hasError; },
        setProviderVisible: enabled => {
            ui.providerVisible = enabled;
            if (!enabled)
                ui.applyVisible = false;
        },
        setProviderStrings: strings => { ui.providerStrings = strings; },
        setConfirmVisible: visible => { ui.confirmVisible = visible; },
        setBusy: active => {
            ui.busy = active;
            if (active) {
                ui.testSensitive = false;
                ui.removeSensitive = false;
            }
        },
        setApplyState: ({ visible, sensitive }) => {
            ui.applyVisible = visible;
            ui.applySensitive = sensitive;
        },
        applyStatusView: (state, view, isBusy) => {
            ui.statusState = state;
            ui.statusView = view;
            ui.statusHistory.push(state);
            ui.entryError = view.entryError;
            ui.testVisible = view.canTest;
            ui.testSensitive = !isBusy && view.canTest;
            ui.removeVisible = view.canRemove;
            ui.removeSensitive = !isBusy && view.canRemove;
        },
        lookupKey: id => backend.store.lookup(id),
        lookupKeyInteractive: id => backend.store.lookup(id, { interactive: true }),
        storeKey: (id, key) => backend.store.store(id, key),
        clearKey: id => backend.store.clear(id),
        cancelStore: () => backend.store.cancel(),
        validateKey: async (id, key) => {
            cancelValidation();
            const cancellable = new Gio.Cancellable();
            validationCancellable = cancellable;
            try {
                return await validateAqiKey(id, key, {
                    coords: isAuto ? null : currentCoords,
                    cancellable,
                    nowMs,
                });
            } finally {
                if (validationCancellable === cancellable)
                    validationCancellable = null;
            }
        },
        cancelValidation,
        bumpRev: () => { rev++; },
        translate: s => s,
    });

    return {
        backend,
        controller,
        ui,
        get rev() { return rev; },
        setProvider(id) {
            currentProvider = id;
            return controller.loadProvider(id);
        },
        setAutoLocation(v) { isAuto = v; },
        setCoords(c, p) {
            currentCoords = c;
            if (p !== undefined)
                currentPlace = p;
        },
        typeText(text) {
            ui.entryText = text;
            controller.onEntryChanged();
        },
    };
}

await testAsync('runtime prefs: provider none stays hidden with zero Secret/HTTP calls; loadProvider maps all statuses', async () => {
    const h = createPrefsHarness({ providerId: 'none' });
    await h.controller.loadProvider('none');
    eq(h.ui.providerVisible, false);
    eq(h.backend.state.loadCalls, 0);
    eq(calls.length, 0);

    // Switching to AirNow with no stored key -> required, hasStoredKey=false
    await h.setProvider('airnow');
    eq(h.ui.providerVisible, true);
    eq(h.ui.statusState, 'required');
    eq(h.controller.hasStoredKey, false);
    eq(h.ui.entryText, '');
    eq(h.ui.testVisible, false);
    eq(h.ui.removeVisible, false);
    eq(h.ui.applyVisible, false);

    // Seed stored key -> loadProvider shows mask and stored state (even when locked!)
    h.backend.items.set('airnow', CANARY_KEYS.airnow);
    h.backend.state.locked = true;
    await h.setProvider('airnow');
    eq(h.ui.statusState, 'stored');
    eq(h.controller.hasStoredKey, true);
    eq(h.ui.entryText, AQI_KEY_MASK);
    eq(h.ui.testVisible, true);
    eq(h.ui.removeVisible, true);
    eq(h.ui.applyVisible, false, 'masked stored entry must not enable apply button: ');
    // Non-interactive loadProvider never passes UNLOCK
    for (const flags of h.backend.state.searchFlags)
        eq(flags & h.backend.fake.SearchFlags.UNLOCK, 0);

    // Unavailable keyring -> keyring state with hasStoredKey=false
    h.backend.state.unavailable = true;
    await h.setProvider('openaq');
    eq(h.ui.statusState, 'keyring');
    eq(h.controller.hasStoredKey, false);
    eq(h.ui.testVisible, false);
    eq(h.ui.removeVisible, false);
});

await testAsync('runtime prefs: stripAqiKey and apply button visibility across drafts and mask', async () => {
    eq(stripAqiKey('  abc \n\t •• def  '), 'abcdef');
    eq(stripAqiKey(AQI_KEY_MASK), '');

    const h = createPrefsHarness();
    await h.setProvider('airnow');
    h.typeText('   •••  ');
    eq(h.ui.applyVisible, false);
    h.typeText(AQI_KEY_MASK);
    eq(h.ui.applyVisible, false);
    h.typeText(`  ${CANARY_KEYS.airnow}  `);
    eq(h.ui.applyVisible, true);
    eq(h.ui.applySensitive, true);
});

await testAsync('runtime prefs B-4: submit honors AirNow 50-mi rural NA fallback vs Tokyo no-station and auto-location gating', async () => {
    // Rural Montana: d=25 returns [], d=50 returns AN_SEA_2P -> verified (NOT no-station)
    route(c => c.url.includes('latitude=38.8951'), { status: 200, body: AN_SEA_2P });
    route(c => c.url.includes('latitude=47.0527') && c.url.includes('distance=25'), { status: 200, body: AN_EMPTY });
    route(c => c.url.includes('latitude=47.0527') && c.url.includes('distance=50'), { status: 200, body: AN_SEA_2P });

    const h = createPrefsHarness({
        autoLocation: false,
        coords: { latitude: LOCATIONS.rural_montana.lat, longitude: LOCATIONS.rural_montana.lon },
        place: 'Lewistown',
    });
    await h.setProvider('airnow');
    h.typeText(`  ${CANARY_KEYS.airnow}  `);
    await h.controller.runSubmit();

    eq(h.ui.statusState, 'verified', 'rural Montana 50-mi fallback must verify without P-16 warning: ');
    eq(h.ui.statusView.title, 'Key verified and saved');
    eq(h.ui.statusView.subtitle, 'Stored in your keyring · tested just now');
    eq(h.controller.hasStoredKey, true);
    eq(h.ui.entryText, AQI_KEY_MASK);
    eq(h.rev, 1);
    eq(h.backend.items.get('airnow'), CANARY_KEYS.airnow);
    eq(calls.length, 3);
    ok(calls[1].url.includes('distance=25') && calls[2].url.includes('distance=50'),
        'PREF-03: rural NA probe must try distance=25 then fall back to distance=50');

    // PREF-03: Test Again on rural Montana also uses the 50-mi fallback and surfaces P-15
    reset();
    route(c => c.url.includes('latitude=38.8951'), { status: 200, body: AN_SEA_2P });
    route(c => c.url.includes('latitude=47.0527') && c.url.includes('distance=25'), { status: 200, body: AN_EMPTY });
    route(c => c.url.includes('latitude=47.0527') && c.url.includes('distance=50'), { status: 200, body: AN_SEA_2P });
    await h.controller.runTestAgain();
    eq(h.ui.statusState, 'verified');
    eq(h.ui.statusView.title, 'Key verified and saved');
    eq(calls.length, 3);
    ok(calls[1].url.includes('distance=25') && calls[2].url.includes('distance=50'));

    // Tokyo (outside NA box): d=25 returns [] -> no-station naming Tokyo and OpenAQ
    reset();
    route(c => c.url.includes('latitude=38.8951'), { status: 200, body: AN_SEA_2P });
    route(c => c.url.includes('latitude=35.6762'), { status: 200, body: AN_EMPTY });
    h.setCoords({ latitude: 35.6762, longitude: 139.6503 }, 'Tokyo');
    await h.controller.runTestAgain();
    eq(h.ui.statusState, 'no-station');
    eq(h.ui.statusView.title, 'Key verified, but no station nearby');
    ok(h.ui.statusView.subtitle.includes('Tokyo') && h.ui.statusView.subtitle.includes('OpenAQ'));
    eq(h.rev, 3);
    eq(calls.length, 2);

    // Auto-location ON: skips coverage probe entirely -> verified in 1 request
    reset();
    route(/api\.openaq\.org\/v3\/locations\?limit=1/, { status: 200, body: { results: [] } });
    h.setAutoLocation(true);
    await h.setProvider('openaq');
    h.typeText(CANARY_KEYS.openaq);
    await h.controller.runSubmit();
    eq(h.ui.statusState, 'verified');
    eq(calls.length, 1);
});

await testAsync('runtime prefs: submit handles invalid first save, 429 rate-limited, network error, and masked Enter -> Test Again', async () => {
    const h = createPrefsHarness({ autoLocation: true });
    await h.setProvider('openaq');

    // First save 401 -> invalid, entryError=true, nothing saved, no Remove Key, no rev bump
    route(/api\.openaq\.org/, { status: 401, body: { detail: 'Unauthorized' } });
    h.typeText('BAD_KEY_123');
    await h.controller.runSubmit();
    eq(h.ui.statusState, 'invalid');
    eq(h.ui.entryError, true);
    eq(h.controller.hasStoredKey, false);
    eq(h.ui.testVisible, false);
    eq(h.ui.removeVisible, false);
    eq(h.rev, 0);
    eq(h.backend.items.has('openaq'), false);

    // Editing clears .error immediately
    h.typeText(CANARY_KEYS.openaq);
    eq(h.ui.entryError, false);

    // 429 rate-limited -> still saves key, bumps rev, masks entry, exposes Test Again & Remove Key
    reset();
    route(/api\.openaq\.org/, OQ_429);
    await h.controller.runSubmit();
    eq(h.ui.statusState, 'rate-limited');
    eq(h.controller.hasStoredKey, true);
    eq(h.ui.entryText, AQI_KEY_MASK);
    eq(h.ui.testVisible, true);
    eq(h.ui.removeVisible, true);
    eq(h.rev, 1);
    eq(h.backend.items.get('openaq'), CANARY_KEYS.openaq);

    // Pressing Enter while entry displays AQI_KEY_MASK runs Test Again (never stores mask bullets)
    reset();
    route(/api\.openaq\.org\/v3\/locations\?limit=1/, { status: 200, body: { results: [] } });
    await h.controller.runSubmit();
    eq(h.ui.statusState, 'verified');
    eq(h.backend.items.get('openaq'), CANARY_KEYS.openaq, 'masked submit must never overwrite key with bullets: ');
    eq(h.rev, 2);

    // Network failure on fresh AirNow submit saves unverified key
    reset();
    route(/www\.airnowapi\.org/, { error: 'Network is unreachable' });
    await h.setProvider('airnow');
    h.typeText(CANARY_KEYS.airnow);
    await h.controller.runSubmit();
    eq(h.ui.statusState, 'network');
    eq(h.controller.hasStoredKey, true);
    eq(h.ui.entryText, AQI_KEY_MASK);
    eq(h.ui.testVisible, true);
    eq(h.ui.removeVisible, true);
    eq(h.rev, 3);
});

await testAsync('runtime prefs B-2: Test Again -> 401/403 keeps stored key, keeps Remove Key visible, and allows removal', async () => {
    const h = createPrefsHarness({ autoLocation: true });
    h.backend.items.set('airnow', CANARY_KEYS.airnow);
    await h.setProvider('airnow');
    eq(h.ui.statusState, 'stored');
    eq(h.controller.hasStoredKey, true);

    // Provider revokes key -> Test Again gets 401
    route(/www\.airnowapi\.org/, { status: 401, body: 'Unauthorized' });
    await h.controller.runTestAgain();
    eq(h.ui.statusState, 'invalid');
    eq(h.ui.statusView.title, 'Invalid or inactive API key');
    ok(h.ui.statusView.subtitle.includes('AirNow') && h.ui.statusView.subtitle.includes('not saved'));
    eq(h.ui.entryError, true);
    eq(h.rev, 0, 'G-6: revoked Test Again must not bump aqi-credentials-rev: ');
    eq(h.backend.items.get('airnow'), CANARY_KEYS.airnow, 'G-6: stored key must be kept: ');
    eq(h.controller.hasStoredKey, true);
    eq(h.ui.testVisible, false);
    eq(h.ui.removeVisible, true, 'B-2: Remove Key must stay visible when stored key fails Test Again: ');
    eq(h.ui.removeSensitive, true, 'B-2: Remove Key must be sensitive and clickable: ');
    eq(h.ui.applyVisible, false);

    // PREF-07: Resubmitting a replacement key that gets 403 keeps stored key and keeps Remove Key visible
    reset();
    route(/www\.airnowapi\.org/, { status: 403, body: 'Forbidden' });
    h.typeText('BAD_REPLACEMENT_KEY_403');
    eq(h.ui.entryError, false);
    eq(h.ui.applyVisible, true);
    await h.controller.runSubmit();
    eq(h.ui.statusState, 'invalid');
    eq(h.ui.statusView.title, 'Invalid or inactive API key');
    ok(h.ui.statusView.subtitle.includes('AirNow') && h.ui.statusView.subtitle.includes('not saved'));
    eq(h.ui.entryError, true);
    eq(h.rev, 0, 'PREF-07: rejected 403 resubmit must not bump aqi-credentials-rev: ');
    eq(h.backend.items.get('airnow'), CANARY_KEYS.airnow, 'PREF-07: stored key must survive 403 resubmit: ');
    eq(h.controller.hasStoredKey, true);
    eq(h.ui.testVisible, false);
    eq(h.ui.removeVisible, true, 'PREF-07: Remove Key must stay visible after resubmit -> 403: ');
    eq(h.ui.removeSensitive, true, 'PREF-07: Remove Key must stay sensitive after resubmit -> 403: ');

    // User removes the stored key via Remove Key -> Confirm Remove without reopening Preferences
    h.controller.requestRemove();
    eq(h.ui.confirmVisible, true);
    h.controller.cancelRemove();
    eq(h.ui.confirmVisible, false);
    h.controller.requestRemove();
    await h.controller.runRemove();
    eq(h.ui.statusState, 'required');
    eq(h.controller.hasStoredKey, false);
    eq(h.ui.entryText, '');
    eq(h.ui.entryError, false);
    eq(h.ui.removeVisible, false);
    eq(h.rev, 1);
    eq(h.backend.items.has('airnow'), false);
});

await testAsync('runtime prefs B-2: Test Again and Remove Key hitting keyring error preserve both buttons for retry', async () => {
    const h = createPrefsHarness({ autoLocation: true });
    h.backend.items.set('openaq', CANARY_KEYS.openaq);
    await h.setProvider('openaq');
    eq(h.ui.statusState, 'stored');

    // Locked keyring during interactive Test Again -> keyring state, BOTH buttons stay visible!
    h.backend.state.locked = true;
    await h.controller.runTestAgain();
    eq(h.ui.statusState, 'keyring');
    eq(h.controller.hasStoredKey, true);
    eq(h.ui.testVisible, true, 'B-2: Test Again must remain visible after keyring error on stored key: ');
    eq(h.ui.testSensitive, true);
    eq(h.ui.removeVisible, true, 'B-2: Remove Key must remain visible after keyring error on stored key: ');
    eq(h.ui.removeSensitive, true);
    eq(h.rev, 0);

    // User unlocks keyring and clicks Test Again -> recovers cleanly to verified
    h.backend.state.locked = false;
    route(/api\.openaq\.org\/v3\/locations\?limit=1/, { status: 200, body: { results: [] } });
    await h.controller.runTestAgain();
    eq(h.ui.statusState, 'verified');
    eq(h.rev, 1);

    // Keyring store fails while replacing an existing stored key -> keyring state, BOTH buttons stay visible
    h.backend.state.storeFails = true;
    h.typeText('REPLACEMENT_VALID_KEY');
    await h.controller.runSubmit();
    eq(h.ui.statusState, 'keyring');
    eq(h.controller.hasStoredKey, true);
    eq(h.ui.testVisible, true, 'PREF-07: Test Again must stay visible after failed replacement store: ');
    eq(h.ui.removeVisible, true, 'PREF-07: Remove Key must stay visible after failed replacement store: ');
    eq(h.ui.removeSensitive, true);
    eq(h.backend.items.get('openaq'), CANARY_KEYS.openaq);
    h.backend.state.storeFails = false;

    // Keyring clear fails on Remove Key -> keyring state, BOTH buttons stay visible!
    h.backend.state.clearFails = true;
    await h.controller.runRemove();
    eq(h.ui.statusState, 'keyring');
    eq(h.controller.hasStoredKey, true);
    eq(h.ui.testVisible, true, 'B-2: Test Again must stay visible after failed Remove Key: ');
    eq(h.ui.removeVisible, true, 'B-2: Remove Key must stay visible after failed Remove Key: ');
    eq(h.ui.removeSensitive, true);
    eq(h.rev, 1);

    // Retry Remove Key once keyring recovers -> clears cleanly
    h.backend.state.clearFails = false;
    await h.controller.runRemove();
    eq(h.ui.statusState, 'required');
    eq(h.controller.hasStoredKey, false);
    eq(h.rev, 2);
    eq(h.backend.items.has('openaq'), false);

    // External deletion detected by Test Again -> resets to required
    h.backend.items.set('openaq', CANARY_KEYS.openaq);
    await h.setProvider('openaq');
    h.backend.items.delete('openaq');
    await h.controller.runTestAgain();
    eq(h.ui.statusState, 'required');
    eq(h.controller.hasStoredKey, false);
    eq(h.ui.entryText, '');
});

await testAsync('runtime prefs: opGen supersession on provider switch and close cancel() never cross-stores keys', async () => {
    route(/www\.airnowapi\.org/, { status: 200, body: AN_SEA_2P, delayMs: 60 });
    route(/api\.openaq\.org\/v3\/locations\?limit=1/, { status: 200, body: { results: [] } });
    route(/api\.openaq\.org\/v3\/locations\?coordinates=/, { status: 200, body: OQ_LOC_BERLIN });

    const h = createPrefsHarness({ autoLocation: false });
    await h.setProvider('airnow');
    h.typeText(CANARY_KEYS.airnow);
    const pendingSubmit = h.controller.runSubmit();

    // Switch provider mid-flight before AirNow validation resolves
    await new Promise(resolve => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 10, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    });
    await h.setProvider('openaq');
    await pendingSubmit;

    eq(h.backend.items.has('airnow'), false, 'superseded AirNow submit must not store AirNow key: ');
    eq(h.backend.items.has('openaq'), false, 'superseded AirNow submit must never store under OpenAQ: ');
    eq(h.ui.statusState, 'required');
    eq(h.rev, 0);

    // Window close cancel() aborts an in-flight hung validation cleanly
    reset();
    route(/api\.openaq\.org/, { hang: true });
    h.typeText(CANARY_KEYS.openaq);
    const hungSubmit = h.controller.runSubmit();
    await new Promise(resolve => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 10, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    });
    h.controller.cancel();
    await hungSubmit;
    eq(h.backend.items.has('openaq'), false);
    eq(h.rev, 0);
});

report('aqi-prefs');
