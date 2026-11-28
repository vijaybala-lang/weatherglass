/* tests/aqi-prefs.test.mjs -- source locks for the Preferences Air quality
 * group and key lifecycle (design-doc.md §3.4, §4.7, §6.3; Dev-B).
 * prefs.js imports the GNOME Shell prefs resource and cannot load in plain
 * gjs without registering the Shell gresource, so these locks verify the
 * structural and security invariants directly against extension/prefs.js.
 */
import { file, test, eq, ok, report } from './harness.mjs';
import Gio from 'gi://Gio';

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
    ok(/import\s*\{[^}]*\bAQI_KEY_MASK\b[^}]*\}\s*from\s*['"]\.\/aqi-view\.js['"]/.test(prefsClean) &&
       /import\s*\{[^}]*\baqiPrefsStrings\b[^}]*\}\s*from\s*['"]\.\/aqi-view\.js['"]/.test(prefsClean) &&
       /import\s*\{[^}]*\baqiKeyStatusView\b[^}]*\}\s*from\s*['"]\.\/aqi-view\.js['"]/.test(prefsClean),
        'prefs.js must import AQI_KEY_MASK, aqiPrefsStrings, and aqiKeyStatusView from ./aqi-view.js');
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

report('aqi-prefs');
