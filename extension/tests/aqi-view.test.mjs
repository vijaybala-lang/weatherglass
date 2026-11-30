/* tests/aqi-view.test.mjs -- unit and copy locks for extension/aqi-view.js:
 * every copy-spec v2 section 8 msgid and TRANSLATORS comment, spoken screen-reader
 * strings, fmtAqi/scale/age boundaries, drawer formatting, all nine Preferences
 * key states, and call-time translation (never resolved at module load).
 */
import { file, test, eq, ok, near, report } from './harness.mjs';
import Gio from 'gi://Gio';
import { AQI_PROVIDER_IDS, AQI_STALE_MS, AQI_MAX_AGE_MS, withFreshness } from '../aqi.js';
import {
    AQI_KEY_MASK,
    AQI_ATTRIB_MAX_CHARS,
    AQI_KEY_STATES,
    fmtAqi,
    aqiFillClass,
    aqiScaleFraction,
    aqiAgeHours,
    aqiCollapsedModel,
    aqiDrawerModel,
    aqiPrefsStrings,
    aqiKeyStatusView,
} from '../aqi-view.js';

file('aqi-view');

const id = s => s;

const ROOT = Gio.File.new_for_uri(import.meta.url)
    .get_parent().get_parent().get_path();

const read = path => {
    const [success, bytes] = Gio.File.new_for_path(path).load_contents(null);
    ok(success, `unreadable: ${path}`);
    return new TextDecoder().decode(bytes);
};

/* All 73 msgids from copy-spec.md v2 section 8, in exact section 8 order.
 * The six US EPA category names live in aqi.js; the other 67 (66 new + reused
 * 'Off') live in aqi-view.js. */
const COPY_SPEC_8 = [
    {msgid: 'AQI {aqi}', tr: true, file: 'aqi-view.js'},
    {msgid: '500+', tr: true, file: 'aqi-view.js'},
    {msgid: 'Good', tr: true, file: 'aqi.js'},
    {msgid: 'Moderate', tr: true, file: 'aqi.js'},
    {msgid: 'Unhealthy for Sensitive Groups', tr: true, file: 'aqi.js'},
    {msgid: 'Unhealthy', tr: true, file: 'aqi.js'},
    {msgid: 'Very Unhealthy', tr: true, file: 'aqi.js'},
    {msgid: 'Hazardous', tr: true, file: 'aqi.js'},
    {msgid: 'Air quality is satisfactory. Air pollution poses little or no risk.', tr: true, file: 'aqi-view.js'},
    {msgid: 'Unusually sensitive people: Consider making outdoor activities shorter and less intense.', tr: true, file: 'aqi-view.js'},
    {msgid: 'Sensitive groups: Make outdoor activities shorter and less intense, and take more breaks.', tr: true, file: 'aqi-view.js'},
    {
        msgid: 'Sensitive groups: Avoid long or intense outdoor activities, or move them indoors. ' +
            'Everyone else: Keep outdoor activities shorter and less intense.',
        tr: true,
        file: 'aqi-view.js',
    },
    {msgid: 'Sensitive groups: Avoid all physical activity outdoors. Everyone else: Avoid long or intense outdoor activities.', tr: true, file: 'aqi-view.js'},
    {msgid: 'Everyone: Avoid all physical activity outdoors. Sensitive groups: Stay indoors and keep activity levels light.', tr: true, file: 'aqi-view.js'},
    {msgid: '{hours} h ago', tr: true, file: 'aqi-view.js'},
    {msgid: 'main', tr: true, file: 'aqi-view.js'},
    {msgid: '{distance} km', tr: true, file: 'aqi-view.js'},
    {msgid: '{distance} mi', tr: true, file: 'aqi-view.js'},
    {msgid: 'Observed {time}', tr: true, file: 'aqi-view.js'},
    {msgid: 'Preliminary data · not for regulatory use', tr: true, file: 'aqi-view.js'},
    {msgid: 'Estimated US EPA AQI from latest reading', tr: true, file: 'aqi-view.js'},
    {msgid: 'Source: federal, state, local and tribal air quality agencies, via US EPA AirNow', tr: true, file: 'aqi-view.js'},
    {msgid: 'Source: OpenAQ · {upstream} ({license})', tr: true, file: 'aqi-view.js'},
    {msgid: 'Source: OpenAQ · {upstream}', tr: true, file: 'aqi-view.js'},
    {msgid: 'Air quality index {aqi}, {category}. Main pollutant: {pollutant}. Show details', tr: true, file: 'aqi-view.js'},
    {msgid: 'Air quality index {aqi}, {category}. Main pollutant: {pollutant}. Hide details', tr: true, file: 'aqi-view.js'},
    {msgid: 'Air quality index {aqi}, {category}. Main pollutant: {pollutant}. Observed at {time}. Show details', tr: true, file: 'aqi-view.js'},
    {msgid: 'Air quality index {aqi}, {category}. Main pollutant: {pollutant}. Observed at {time}. Hide details', tr: true, file: 'aqi-view.js'},
    {msgid: '{pollutant}: index {aqi}, {category}', tr: true, file: 'aqi-view.js'},
    {msgid: '{pollutant}: index {aqi}, {category}, main pollutant', tr: true, file: 'aqi-view.js'},
    {msgid: '{pollutant}: {value}, index {aqi}, {category}', tr: true, file: 'aqi-view.js'},
    {msgid: '{pollutant}: {value}, index {aqi}, {category}, main pollutant', tr: true, file: 'aqi-view.js'},
    {msgid: 'Open AirNow.gov in your browser', tr: true, file: 'aqi-view.js'},
    {msgid: 'Open this station on OpenAQ in your browser', tr: true, file: 'aqi-view.js'},
    {msgid: 'Air quality', tr: false, file: 'aqi-view.js'},
    {
        msgid: 'Optional and off by default. When on, Weatherglass sends only your location and ' +
            'your own API key, straight to the provider you choose.',
        tr: false,
        file: 'aqi-view.js',
    },
    {msgid: 'Air quality provider', tr: false, file: 'aqi-view.js'},
    {msgid: 'Off', tr: false, file: 'aqi-view.js'},
    {msgid: 'AirNow (US EPA)', tr: true, file: 'aqi-view.js'},
    {msgid: 'OpenAQ (worldwide)', tr: true, file: 'aqi-view.js'},
    {msgid: 'Weatherglass makes no air quality requests', tr: false, file: 'aqi-view.js'},
    {msgid: 'Official US AQI · covers the US and parts of Canada and Mexico', tr: true, file: 'aqi-view.js'},
    {msgid: 'Open data from monitoring stations worldwide', tr: false, file: 'aqi-view.js'},
    {msgid: '{provider} API key', tr: true, file: 'aqi-view.js'},
    {msgid: 'Save and test', tr: true, file: 'aqi-view.js'},
    {msgid: 'Key saved in your keyring', tr: true, file: 'aqi-view.js'},
    {msgid: 'Press Test Again to check it with {provider}', tr: true, file: 'aqi-view.js'},
    {msgid: 'API key required', tr: false, file: 'aqi-view.js'},
    {msgid: 'Paste your key above, then press Enter to save and test it', tr: false, file: 'aqi-view.js'},
    {msgid: 'Testing your key…', tr: false, file: 'aqi-view.js'},
    {msgid: 'Contacting {host}', tr: true, file: 'aqi-view.js'},
    {msgid: 'Key verified and saved', tr: false, file: 'aqi-view.js'},
    {msgid: 'Stored in your keyring · tested just now', tr: false, file: 'aqi-view.js'},
    {msgid: 'Key verified, but no station nearby', tr: false, file: 'aqi-view.js'},
    {
        msgid: '{provider} has no station within range of {place}. Air quality stays hidden there. ' +
            '{other} may have coverage.',
        tr: true,
        file: 'aqi-view.js',
    },
    {msgid: 'Invalid or inactive API key', tr: false, file: 'aqi-view.js'},
    {
        msgid: '{provider} did not accept this key. Check for typos, or make sure your account is ' +
            'activated. The key was not saved.',
        tr: true,
        file: 'aqi-view.js',
    },
    {msgid: 'Key saved, not verified yet', tr: false, file: 'aqi-view.js'},
    {msgid: '{provider} is limiting requests right now. Weatherglass will try again on the next refresh.', tr: true, file: 'aqi-view.js'},
    {msgid: 'Could not reach {host}. Weatherglass will try again on the next refresh.', tr: true, file: 'aqi-view.js'},
    {msgid: 'Keyring unavailable or locked', tr: false, file: 'aqi-view.js'},
    {
        msgid: 'Weatherglass keeps API keys only in your keyring. Unlock it, or install GNOME Keyring, ' +
            'then try again. Nothing was saved.',
        tr: true,
        file: 'aqi-view.js',
    },
    {msgid: 'Test Again', tr: false, file: 'aqi-view.js'},
    {msgid: 'Remove Key', tr: false, file: 'aqi-view.js'},
    {msgid: 'Remove the {provider} key from your keyring?', tr: true, file: 'aqi-view.js'},
    {msgid: 'Air quality stays hidden until you add a key again.', tr: false, file: 'aqi-view.js'},
    {msgid: 'Keep', tr: true, file: 'aqi-view.js'},
    {msgid: 'Confirm Remove', tr: false, file: 'aqi-view.js'},
    {msgid: 'Get a free {provider} API key', tr: true, file: 'aqi-view.js'},
    {msgid: 'Opens docs.airnowapi.org · the key arrives by email', tr: true, file: 'aqi-view.js'},
    {msgid: 'Opens explore.openaq.org · free account', tr: true, file: 'aqi-view.js'},
    {
        msgid: 'Data from federal, state, local and tribal air quality agencies and the US EPA AirNow ' +
            'program. Preliminary and not for regulatory use.',
        tr: true,
        file: 'aqi-view.js',
    },
    {
        msgid: "Data from OpenAQ and its open data providers, under each station's license. " +
            'Weatherglass estimates the AQI on this computer from the latest reading, using the US EPA scale.',
        tr: true,
        file: 'aqi-view.js',
    },
];

/* Parse N_(...) string literals (including '+'-joined literals) and check
 * whether a contiguous preceding '//' comment block contains TRANSLATORS:. */
function parseNLiterals(src) {
    const lines = src.split('\n');
    const found = [];
    const callRe = /\bN_\(\s*((?:(?:'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")\s*(?:\+\s*)?)+)\)/g;
    let m;
    while ((m = callRe.exec(src))) {
        const lineIdx = src.slice(0, m.index).split('\n').length - 1;
        const parts = [...m[1].matchAll(/'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"/g)];
        const value = parts.map(p => (p[1] !== undefined ? p[1] : p[2])
            .replace(/\\'/g, "'")
            .replace(/\\"/g, '"')
            .replace(/\\\\/g, '\\')).join('');

        // Collect contiguous '//' comment lines immediately above the N_() line
        const commentLines = [];
        for (let i = lineIdx - 1; i >= 0; i--) {
            const trimmed = lines[i].trim();
            if (trimmed.startsWith('//'))
                commentLines.unshift(trimmed);
            else
                break;
        }
        const hasTranslators = commentLines.length > 0 &&
            commentLines[0].startsWith('// TRANSLATORS:');
        found.push({msgid: value, hasTranslators, line: lineIdx + 1});
    }
    return found;
}

const NOW_MS = Date.parse('2026-11-27T22:00:00Z');
const HOUR_MS = 3600 * 1000;

const OPENAQ_BEYOND_500 = {
    providerId: 'openaq',
    aqi: 537,
    categoryIndex: 6,
    categoryLabel: 'Hazardous',
    dominantPollutant: 'PM2.5',
    pollutants: [
        {code: 'PM2.5', label: 'PM2.5', aqi: 537, value: 344.2, unit: 'µg/m³'},
        {code: 'PM10', label: 'PM10', aqi: 451, value: 560, unit: 'µg/m³'},
        {code: 'O3', label: 'O3', aqi: 28, value: 30.4, unit: 'ppb'},
        {code: 'CO', label: 'CO', aqi: 90, value: 8.4, unit: 'ppm'},
    ],
    stationName: 'Seattle - 10th & Weller',
    distanceKm: 3.2,
    observedAtIso: '2026-11-27T13:45',
    observedEpochMs: NOW_MS - 15 * 60 * 1000,
    isStale: false,
    isEstimated: true,
    isPreliminary: false,
    sourceName: 'OpenAQ',
    upstreamProvider: 'European Environment Agency',
    licenseName: 'CC BY 4.0',
    sourceUrl: 'https://explore.openaq.org/locations/1004',
};

const AIRNOW_BEYOND_500 = {
    providerId: 'airnow',
    aqi: 512,
    categoryIndex: 6,
    categoryLabel: 'Hazardous',
    dominantPollutant: 'PM2.5',
    pollutants: [
        {code: 'PM2.5', label: 'PM2.5', aqi: 512, value: null, unit: null},
        {code: 'O3', label: 'O3', aqi: 80, value: null, unit: null},
    ],
    stationName: 'Seattle-Bellevue-Kent Valley',
    distanceKm: null,
    observedAtIso: '2026-11-27T14:00',
    observedEpochMs: NOW_MS - 30 * 60 * 1000,
    isStale: false,
    isEstimated: false,
    isPreliminary: true,
    sourceName: 'AirNow',
    upstreamProvider: null,
    licenseName: null,
    sourceUrl: 'https://www.airnow.gov/',
};

const STALE_AIRNOW_USG = {
    providerId: 'airnow',
    aqi: 125,
    categoryIndex: 3,
    categoryLabel: 'Unhealthy for Sensitive Groups',
    dominantPollutant: 'PM2.5',
    pollutants: [
        {code: 'PM2.5', label: 'PM2.5', aqi: 125, value: null, unit: null},
        {code: 'O3', label: 'O3', aqi: 44, value: null, unit: null},
    ],
    stationName: 'Seattle-Bellevue-Kent Valley',
    distanceKm: null,
    observedAtIso: '2026-11-27T10:00',
    observedEpochMs: NOW_MS - 4 * HOUR_MS,
    isStale: true,
    isEstimated: false,
    isPreliminary: true,
    sourceName: 'AirNow',
    upstreamProvider: null,
    licenseName: null,
    sourceUrl: 'https://www.airnow.gov/',
};

/* -- (a) copy-spec §8 string table & TRANSLATORS comments lock ---------- */

test('aqi-view.js imports only ./aqi.js (shell-free module)', () => {
    const viewSrc = read(`${ROOT}/aqi-view.js`);
    const imports = [...viewSrc.matchAll(/^\s*import\s+[\s\S]*?from\s+['"]([^'"]+)['"]\s*;/gm)]
        .map(m => m[1]);
    eq(JSON.stringify(imports), JSON.stringify(['./aqi.js']),
        'aqi-view.js must import only ./aqi.js');
});

test('aqi-view.js + aqi.js contain all 73 copy-spec §8 msgids verbatim with TRANSLATORS comments', () => {
    eq(COPY_SPEC_8.length, 73, 'embedded copy-spec §8 table must hold 73 entries');
    eq(new Set(COPY_SPEC_8.map(e => e.msgid)).size, 73, 'all 73 msgids must be unique');

    const aqiSrc = read(`${ROOT}/aqi.js`);
    const viewSrc = read(`${ROOT}/aqi-view.js`);
    const aqiLiterals = parseNLiterals(aqiSrc);
    const viewLiterals = parseNLiterals(viewSrc);

    const expectedAqi = COPY_SPEC_8.filter(e => e.file === 'aqi.js');
    const expectedView = COPY_SPEC_8.filter(e => e.file === 'aqi-view.js');
    eq(expectedAqi.length, 6, 'six category names live in aqi.js');
    eq(expectedView.length, 67, '67 msgids live in aqi-view.js');

    eq(aqiLiterals.length, 6, `expected 6 N_() literals in aqi.js, got ${aqiLiterals.length}`);
    eq(viewLiterals.length, 67, `expected 67 N_() literals in aqi-view.js, got ${viewLiterals.length}`);

    // Verify exact order and verbatim text in aqi.js
    for (let i = 0; i < expectedAqi.length; i++) {
        eq(aqiLiterals[i].msgid, expectedAqi[i].msgid, `aqi.js entry ${i}`);
        eq(aqiLiterals[i].hasTranslators, expectedAqi[i].tr,
            `aqi.js TRANSLATORS comment mismatch for ${expectedAqi[i].msgid}`);
    }

    // Verify exact order and verbatim text in aqi-view.js
    for (let i = 0; i < expectedView.length; i++) {
        eq(viewLiterals[i].msgid, expectedView[i].msgid, `aqi-view.js entry ${i}`);
        eq(viewLiterals[i].hasTranslators, expectedView[i].tr,
            `aqi-view.js TRANSLATORS comment mismatch for ${expectedView[i].msgid}`);
    }

    // Also verify every msgid appears verbatim in the combined source text
    const combined = `${aqiSrc}\n${viewSrc}`;
    for (const entry of COPY_SPEC_8) {
        ok(combined.includes(entry.msgid),
            `combined source must contain verbatim msgid: ${entry.msgid}`);
    }
});

/* -- (b) spoken accessible names & chips -------------------------------- */

test('spoken strings: beyond-500 OpenAQ 537, AirNow 512, stale 10:00 AM, and chips', () => {
    const openAqCollapsed = aqiCollapsedModel(
        OPENAQ_BEYOND_500, {nowMs: NOW_MS, expanded: false, timeText: '1:45 PM'}, id);
    eq(openAqCollapsed.badgeText, 'AQI 500+');
    eq(openAqCollapsed.fillClass, 'aw-aqi-f6');
    eq(openAqCollapsed.categoryText, 'Hazardous');
    eq(openAqCollapsed.pollutantText, '· PM2.5');
    eq(openAqCollapsed.ageText, null);
    eq(openAqCollapsed.accessibleName,
        'Air quality index 537, Hazardous. Main pollutant: PM2.5. Show details');

    const openAqExpanded = aqiCollapsedModel(
        OPENAQ_BEYOND_500, {nowMs: NOW_MS, expanded: true, timeText: '1:45 PM'}, id);
    eq(openAqExpanded.accessibleName,
        'Air quality index 537, Hazardous. Main pollutant: PM2.5. Hide details');

    const airNowCollapsed = aqiCollapsedModel(
        AIRNOW_BEYOND_500, {nowMs: NOW_MS, expanded: false, timeText: '2:00 PM'}, id);
    eq(airNowCollapsed.badgeText, 'AQI 500+');
    eq(airNowCollapsed.accessibleName,
        'Air quality index 512, Hazardous. Main pollutant: PM2.5. Show details');

    const staleCollapsed = aqiCollapsedModel(
        STALE_AIRNOW_USG, {nowMs: NOW_MS, expanded: false, timeText: '10:00 AM'}, id);
    eq(staleCollapsed.badgeText, 'AQI 125');
    eq(staleCollapsed.ageText, '4 h ago');
    eq(staleCollapsed.accessibleName,
        'Air quality index 125, Unhealthy for Sensitive Groups. Main pollutant: PM2.5. Observed at 10:00 AM. Show details');

    const staleExpanded = aqiCollapsedModel(
        STALE_AIRNOW_USG, {nowMs: NOW_MS, expanded: true, timeText: '10:00 AM'}, id);
    eq(staleExpanded.accessibleName,
        'Air quality index 125, Unhealthy for Sensitive Groups. Main pollutant: PM2.5. Observed at 10:00 AM. Hide details');

    const openAqDrawer = aqiDrawerModel(
        OPENAQ_BEYOND_500, {units: 'metric', nowMs: NOW_MS, timeText: '1:45 PM'}, id);
    eq(openAqDrawer.chips.length, 4);
    eq(openAqDrawer.chips[0].code, 'PM2.5');
    eq(openAqDrawer.chips[0].valueText, '344.2 µg/m³');
    eq(openAqDrawer.chips[0].isMain, true);
    eq(openAqDrawer.chips[0].mainText, 'main');
    eq(openAqDrawer.chips[0].pillText, '500+');
    eq(openAqDrawer.chips[0].fillClass, 'aw-aqi-f6');
    eq(openAqDrawer.chips[0].accessibleName,
        'PM2.5: 344.2 µg/m³, index 537, Hazardous, main pollutant');

    // Secondary OpenAQ chips: D-2c with each pollutant's own category & unit format
    eq(openAqDrawer.chips[1].valueText, '560.0 µg/m³');
    eq(openAqDrawer.chips[1].isMain, false);
    eq(openAqDrawer.chips[1].mainText, null);
    eq(openAqDrawer.chips[1].pillText, '451');
    eq(openAqDrawer.chips[1].accessibleName, 'PM10: 560.0 µg/m³, index 451, Hazardous');

    eq(openAqDrawer.chips[2].valueText, '30 ppb');
    eq(openAqDrawer.chips[2].fillClass, 'aw-aqi-f1');
    eq(openAqDrawer.chips[2].accessibleName, 'O3: 30 ppb, index 28, Good');

    eq(openAqDrawer.chips[3].valueText, '8.4 ppm');
    eq(openAqDrawer.chips[3].fillClass, 'aw-aqi-f2');
    eq(openAqDrawer.chips[3].accessibleName, 'CO: 8.4 ppm, index 90, Moderate');

    // AirNow chips: valueText null, D-2b (main) and D-2a (non-main)
    const airNowDrawer = aqiDrawerModel(
        AIRNOW_BEYOND_500, {units: 'imperial', nowMs: NOW_MS, timeText: '2:00 PM'}, id);
    eq(airNowDrawer.chips[0].valueText, null);
    eq(airNowDrawer.chips[0].pillText, '500+');
    eq(airNowDrawer.chips[0].accessibleName, 'PM2.5: index 512, Hazardous, main pollutant');
    eq(airNowDrawer.chips[1].valueText, null);
    eq(airNowDrawer.chips[1].pillText, '80');
    eq(airNowDrawer.chips[1].fillClass, 'aw-aqi-f2');
    eq(airNowDrawer.chips[1].accessibleName, 'O3: index 80, Moderate');
});

/* -- (c) fmtAqi and aqiFillClass ---------------------------------------- */

test('fmtAqi clamps strictly above 500 to 500+', () => {
    eq(fmtAqi(0, id), '0');
    eq(fmtAqi(50, id), '50');
    eq(fmtAqi(500, id), '500');
    eq(fmtAqi(501, id), '500+');
    eq(fmtAqi(537, id), '500+');
    eq(fmtAqi(849, id), '500+');
});

test('aqiFillClass maps all six US EPA categories including beyond 500', () => {
    eq(aqiFillClass(0), 'aw-aqi-f1');
    eq(aqiFillClass(50), 'aw-aqi-f1');
    eq(aqiFillClass(51), 'aw-aqi-f2');
    eq(aqiFillClass(100), 'aw-aqi-f2');
    eq(aqiFillClass(101), 'aw-aqi-f3');
    eq(aqiFillClass(150), 'aw-aqi-f3');
    eq(aqiFillClass(151), 'aw-aqi-f4');
    eq(aqiFillClass(200), 'aw-aqi-f4');
    eq(aqiFillClass(201), 'aw-aqi-f5');
    eq(aqiFillClass(300), 'aw-aqi-f5');
    eq(aqiFillClass(301), 'aw-aqi-f6');
    eq(aqiFillClass(500), 'aw-aqi-f6');
    eq(aqiFillClass(537), 'aw-aqi-f6');
});

/* -- (d) aqiScaleFraction and aqiAgeHours ------------------------------- */

test('aqiScaleFraction spans 0..1 across six equal bands and clamps at 500+', () => {
    eq(aqiScaleFraction(0), 0);
    near(aqiScaleFraction(25), 1 / 12, 1e-12);
    near(aqiScaleFraction(50), 1 / 6, 1e-12);
    near(aqiScaleFraction(51), 1 / 6, 1e-12);
    near(aqiScaleFraction(100), 2 / 6, 1e-12);
    near(aqiScaleFraction(150), 3 / 6, 1e-12);
    near(aqiScaleFraction(200), 4 / 6, 1e-12);
    near(aqiScaleFraction(300), 5 / 6, 1e-12);
    near(aqiScaleFraction(301), 5 / 6, 1e-12);
    eq(aqiScaleFraction(500), 1);
    eq(aqiScaleFraction(501), 1);
    eq(aqiScaleFraction(537), 1);
    eq(aqiScaleFraction(849), 1);
    eq(aqiScaleFraction(-10), 0);
    eq(aqiScaleFraction(NaN), 0);
});

test('aqiAgeHours returns null under 3 h or at/past 24 h, else integer 3..23', () => {
    const mk = ageMs => ({observedEpochMs: NOW_MS - ageMs});
    eq(aqiAgeHours(mk(-60000), NOW_MS), null);
    eq(aqiAgeHours(mk(0), NOW_MS), null);
    eq(aqiAgeHours(mk(3 * HOUR_MS - 1), NOW_MS), null);
    eq(aqiAgeHours(mk(3 * HOUR_MS), NOW_MS), 3);
    eq(aqiAgeHours(mk(4.9 * HOUR_MS), NOW_MS), 4);
    eq(aqiAgeHours(mk(23.99 * HOUR_MS), NOW_MS), 23);
    eq(aqiAgeHours(mk(24 * HOUR_MS), NOW_MS), null);
    eq(aqiAgeHours(mk(31 * HOUR_MS), NOW_MS), null);
    eq(aqiAgeHours(null, NOW_MS), null);
});

/* -- (e) all nine key states and Preferences strings -------------------- */

test('AQI_KEY_MASK and all nine AQI_KEY_STATES return exact copy-spec 5.2 views', () => {
    eq(AQI_KEY_MASK, '•'.repeat(16));
    eq(JSON.stringify(AQI_KEY_STATES), JSON.stringify([
        'required', 'stored', 'testing', 'verified', 'no-station',
        'invalid', 'rate-limited', 'network', 'keyring',
    ]));

    const expected = {
        required: {
            icon: 'dialog-password-symbolic',
            spinner: false,
            title: 'API key required',
            subtitle: 'Paste your key above, then press Enter to save and test it',
            canTest: false,
            canRemove: false,
            entryError: false,
        },
        stored: {
            icon: 'emblem-ok-symbolic',
            spinner: false,
            title: 'Key saved in your keyring',
            subtitle: 'Press Test Again to check it with AirNow',
            canTest: true,
            canRemove: true,
            entryError: false,
        },
        testing: {
            icon: null,
            spinner: true,
            title: 'Testing your key…',
            subtitle: 'Contacting www.airnowapi.org',
            canTest: false,
            canRemove: false,
            entryError: false,
        },
        verified: {
            icon: 'emblem-ok-symbolic',
            spinner: false,
            title: 'Key verified and saved',
            subtitle: 'Stored in your keyring · tested just now',
            canTest: true,
            canRemove: true,
            entryError: false,
        },
        'no-station': {
            icon: 'dialog-warning-symbolic',
            spinner: false,
            title: 'Key verified, but no station nearby',
            subtitle: 'AirNow has no station within range of Berlin. Air quality stays hidden there. OpenAQ may have coverage.',
            canTest: true,
            canRemove: true,
            entryError: false,
        },
        invalid: {
            icon: 'dialog-error-symbolic',
            spinner: false,
            title: 'Invalid or inactive API key',
            subtitle: 'AirNow did not accept this key. Check for typos, or make sure your account is activated. The key was not saved.',
            canTest: false,
            canRemove: false,
            entryError: true,
        },
        'rate-limited': {
            icon: 'dialog-warning-symbolic',
            spinner: false,
            title: 'Key saved, not verified yet',
            subtitle: 'AirNow is limiting requests right now. Weatherglass will try again on the next refresh.',
            canTest: true,
            canRemove: true,
            entryError: false,
        },
        network: {
            icon: 'dialog-warning-symbolic',
            spinner: false,
            title: 'Key saved, not verified yet',
            subtitle: 'Could not reach www.airnowapi.org. Weatherglass will try again on the next refresh.',
            canTest: true,
            canRemove: true,
            entryError: false,
        },
        keyring: {
            icon: 'dialog-error-symbolic',
            spinner: false,
            title: 'Keyring unavailable or locked',
            subtitle: 'Weatherglass keeps API keys only in your keyring. Unlock it, or install GNOME Keyring, then try again. Nothing was saved.',
            canTest: false,
            canRemove: false,
            entryError: false,
        },
    };

    for (const state of AQI_KEY_STATES) {
        const view = aqiKeyStatusView(state, {providerId: 'airnow', place: 'Berlin'}, id);
        eq(JSON.stringify(view), JSON.stringify(expected[state]), `state ${state}:`);
    }

    // Verify OpenAQ substitutions including {host} and swapped {other}
    const oqTesting = aqiKeyStatusView('testing', {providerId: 'openaq'}, id);
    eq(oqTesting.subtitle, 'Contacting api.openaq.org');
    const oqNoStation = aqiKeyStatusView('no-station', {providerId: 'openaq', place: 'Nome'}, id);
    eq(oqNoStation.subtitle,
        'OpenAQ has no station within range of Nome. Air quality stays hidden there. AirNow may have coverage.');
    const oqNet = aqiKeyStatusView('network', {providerId: 'openaq'}, id);
    eq(oqNet.subtitle, 'Could not reach api.openaq.org. Weatherglass will try again on the next refresh.');
});

test('aqiPrefsStrings covers P-1..P-11 and P-30..P-40 for none, airnow, and openaq', () => {
    const off = aqiPrefsStrings('none', id);
    eq(off.groupTitle, 'Air quality');
    eq(off.groupDescription,
        'Optional and off by default. When on, Weatherglass sends only your location and your own API key, straight to the provider you choose.');
    eq(off.providerTitle, 'Air quality provider');
    eq(off.providerOptions.length, AQI_PROVIDER_IDS.length);
    eq(JSON.stringify(off.providerOptions), JSON.stringify(['Off', 'AirNow (US EPA)', 'OpenAQ (worldwide)']));
    eq(off.providerSubtitle, 'Weatherglass makes no air quality requests');
    eq(off.applyLabel, 'Save and test');
    eq(off.testAgainLabel, 'Test Again');
    eq(off.removeKeyLabel, 'Remove Key');
    eq(off.confirmSubtitle, 'Air quality stays hidden until you add a key again.');
    eq(off.keepLabel, 'Keep');
    eq(off.confirmRemoveLabel, 'Confirm Remove');
    eq(off.keyTitle, '');
    eq(off.credit, '');

    const an = aqiPrefsStrings('airnow', id);
    eq(an.providerSubtitle, 'Official US AQI · covers the US and parts of Canada and Mexico');
    eq(an.keyTitle, 'AirNow API key');
    eq(an.confirmTitle, 'Remove the AirNow key from your keyring?');
    eq(an.getKeyTitle, 'Get a free AirNow API key');
    eq(an.getKeySubtitle, 'Opens docs.airnowapi.org · the key arrives by email');
    eq(an.credit,
        'Data from federal, state, local and tribal air quality agencies and the US EPA AirNow program. Preliminary and not for regulatory use.');

    const oq = aqiPrefsStrings('openaq', id);
    eq(oq.providerSubtitle, 'Open data from monitoring stations worldwide');
    eq(oq.keyTitle, 'OpenAQ API key');
    eq(oq.confirmTitle, 'Remove the OpenAQ key from your keyring?');
    eq(oq.getKeyTitle, 'Get a free OpenAQ API key');
    eq(oq.getKeySubtitle, 'Opens explore.openaq.org · free account');
    eq(oq.credit,
        "Data from OpenAQ and its open data providers, under each station's license. Weatherglass estimates the AQI on this computer from the latest reading, using the US EPA scale.");
});

/* -- (f) drawer attribution (C-16/C-17/C-18), distance, health, links --- */

test('drawer attribution distinguishes C-16 (AirNow), C-17 (licensed OpenAQ), and C-18 (no license)', () => {
    const withLicense = aqiDrawerModel(
        OPENAQ_BEYOND_500, {units: 'metric', nowMs: NOW_MS, timeText: '1:45 PM'}, id);
    eq(withLicense.attributionText, 'Source: OpenAQ · European Environment Agency (CC BY 4.0)');
    eq(withLicense.noteText, 'Estimated US EPA AQI from latest reading');
    eq(withLicense.linkLabel, 'OpenAQ');
    eq(withLicense.linkName, 'Open this station on OpenAQ in your browser');
    eq(withLicense.linkUrl, 'https://explore.openaq.org/locations/1004');

    const noLicense = aqiDrawerModel(
        {...OPENAQ_BEYOND_500, licenseName: null},
        {units: 'metric', nowMs: NOW_MS, timeText: '1:45 PM'}, id);
    eq(noLicense.attributionText, 'Source: OpenAQ · European Environment Agency');

    const emptyLicense = aqiDrawerModel(
        {...OPENAQ_BEYOND_500, licenseName: ''},
        {units: 'metric', nowMs: NOW_MS, timeText: '1:45 PM'}, id);
    eq(emptyLicense.attributionText, 'Source: OpenAQ · European Environment Agency');

    const airNow = aqiDrawerModel(
        AIRNOW_BEYOND_500, {units: 'imperial', nowMs: NOW_MS, timeText: '2:00 PM'}, id);
    eq(airNow.attributionText,
        'Source: federal, state, local and tribal air quality agencies, via US EPA AirNow');
    eq(airNow.noteText, 'Preliminary data · not for regulatory use');
    eq(airNow.linkLabel, 'AirNow.gov');
    eq(airNow.linkName, 'Open AirNow.gov in your browser');
    eq(airNow.linkUrl, 'https://www.airnow.gov/');
});

test('DEC-10: view-side attribution clamp bounds hostile 1500-char upstream/license, strips controls/bidi, keeps surrogate pairs', () => {
    const controlOrBidiRe = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
    const loneSurrogateRe = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    const hostile1500 = `Evil\u202e\n\r\t${'A'.repeat(1500)}`;

    // Hostile 1500-char upstream with normal license: upstream clamped to 80, license preserved, total <= AQI_ATTRIB_MAX_CHARS.
    const hostileUpstream = aqiDrawerModel(
        {...OPENAQ_BEYOND_500, upstreamProvider: hostile1500, licenseName: 'CC BY 4.0'},
        {units: 'metric', nowMs: NOW_MS, timeText: '1:45 PM'}, id);
    ok(Array.from(hostileUpstream.attributionText).length <= AQI_ATTRIB_MAX_CHARS,
        `expected <= ${AQI_ATTRIB_MAX_CHARS} code points, got ${Array.from(hostileUpstream.attributionText).length}`);
    ok(!controlOrBidiRe.test(hostileUpstream.attributionText), 'attribution must strip control/bidi chars');
    ok(!loneSurrogateRe.test(hostileUpstream.attributionText), 'attribution must not split surrogate pairs');
    ok(hostileUpstream.attributionText.includes('… (CC BY 4.0)'),
        `license should remain visible when only upstream is huge: ${hostileUpstream.attributionText}`);

    // Hostile 1500-char upstream AND hostile 1500-char license (with emoji at the composed clamp cut).
    const bothHostile = aqiDrawerModel(
        {...OPENAQ_BEYOND_500, upstreamProvider: hostile1500, licenseName: `${'\u{1F600}'.repeat(200)} ${hostile1500}`},
        {units: 'metric', nowMs: NOW_MS, timeText: '1:45 PM'}, id);
    const bothChars = Array.from(bothHostile.attributionText);
    eq(bothChars.length, AQI_ATTRIB_MAX_CHARS, 'composed attribution must clamp to AQI_ATTRIB_MAX_CHARS: ');
    ok(bothHostile.attributionText.endsWith('…'), 'clamped composed attribution must end with ellipsis');
    ok(!controlOrBidiRe.test(bothHostile.attributionText), 'composed attribution must have no control/bidi chars');
    ok(!loneSurrogateRe.test(bothHostile.attributionText), 'composed attribution must not split emoji surrogate pair');

    // Whitespace/control-only upstream and license fall back cleanly instead of rendering empty parens.
    const blankFields = aqiDrawerModel(
        {...OPENAQ_BEYOND_500, upstreamProvider: '  \n\t\u202e ', sourceName: 'OpenAQ', licenseName: '\r\n\t '},
        {units: 'metric', nowMs: NOW_MS, timeText: '1:45 PM'}, id);
    eq(blankFields.attributionText, 'Source: OpenAQ · OpenAQ');

    // Exact boundary at AQI_ATTRIB_MAX_CHARS passes through unmodified; +1 clamps.
    const prefix = 'Source: OpenAQ · ';
    const exactUpstream = 'U'.repeat(60);
    const exactLicense = 'L'.repeat(AQI_ATTRIB_MAX_CHARS - prefix.length - exactUpstream.length - 3);
    const exactModel = aqiDrawerModel(
        {...OPENAQ_BEYOND_500, upstreamProvider: exactUpstream, licenseName: exactLicense},
        {units: 'metric', nowMs: NOW_MS, timeText: '1:45 PM'}, id);
    eq(Array.from(exactModel.attributionText).length, AQI_ATTRIB_MAX_CHARS);
    ok(!exactModel.attributionText.endsWith('…'), 'exact AQI_ATTRIB_MAX_CHARS string must not be truncated');

    const overModel = aqiDrawerModel(
        {...OPENAQ_BEYOND_500, upstreamProvider: exactUpstream, licenseName: `${exactLicense}X`},
        {units: 'metric', nowMs: NOW_MS, timeText: '1:45 PM'}, id);
    eq(Array.from(overModel.attributionText).length, AQI_ATTRIB_MAX_CHARS);
    ok(overModel.attributionText.endsWith('…'), 'AQI_ATTRIB_MAX_CHARS + 1 must clamp with ellipsis');
});

test('drawer formats distances (metric/imperial, <10 vs >=10), ticks, stale pill, and all 6 health lines', () => {
    const mUnder10 = aqiDrawerModel(
        {...OPENAQ_BEYOND_500, distanceKm: 3.2},
        {units: 'metric', nowMs: NOW_MS, timeText: '1:45 PM'}, id);
    eq(mUnder10.placeText, 'Seattle - 10th & Weller · 3.2 km');
    eq(mUnder10.placeFull, 'Seattle - 10th & Weller · 3.2 km');
    eq(mUnder10.observedText, 'Observed 1:45 PM');
    eq(mUnder10.staleText, null);
    eq(JSON.stringify(mUnder10.ticks), JSON.stringify(['0', '50', '100', '150', '200', '300', '500+']));

    const mOver10 = aqiDrawerModel(
        {...OPENAQ_BEYOND_500, distanceKm: 12.4},
        {units: 'metric', nowMs: NOW_MS, timeText: '1:45 PM'}, id);
    eq(mOver10.placeText, 'Seattle - 10th & Weller · 12 km');

    const impUnder10 = aqiDrawerModel(
        {...OPENAQ_BEYOND_500, distanceKm: 4.8},
        {units: 'imperial', nowMs: NOW_MS, timeText: '1:45 PM'}, id);
    eq(impUnder10.placeText, 'Seattle - 10th & Weller · 3.0 mi');

    const impOver10 = aqiDrawerModel(
        {...OPENAQ_BEYOND_500, distanceKm: 20},
        {units: 'imperial', nowMs: NOW_MS, timeText: '1:45 PM'}, id);
    eq(impOver10.placeText, 'Seattle - 10th & Weller · 12 mi');

    const airNowPlace = aqiDrawerModel(
        STALE_AIRNOW_USG, {units: 'metric', nowMs: NOW_MS, timeText: '10:00 AM'}, id);
    eq(airNowPlace.placeText, 'Seattle-Bellevue-Kent Valley');
    eq(airNowPlace.placeFull, 'Seattle-Bellevue-Kent Valley');
    eq(airNowPlace.observedText, 'Observed 10:00 AM');
    eq(airNowPlace.staleText, '4 h ago');

    const expectedHealth = [
        'Air quality is satisfactory. Air pollution poses little or no risk.',
        'Unusually sensitive people: Consider making outdoor activities shorter and less intense.',
        'Sensitive groups: Make outdoor activities shorter and less intense, and take more breaks.',
        'Sensitive groups: Avoid long or intense outdoor activities, or move them indoors. Everyone else: Keep outdoor activities shorter and less intense.',
        'Sensitive groups: Avoid all physical activity outdoors. Everyone else: Avoid long or intense outdoor activities.',
        'Everyone: Avoid all physical activity outdoors. Sensitive groups: Stay indoors and keep activity levels light.',
    ];
    for (let cat = 1; cat <= 6; cat++) {
        const d = aqiDrawerModel(
            {...AIRNOW_BEYOND_500, categoryIndex: cat},
            {units: 'metric', nowMs: NOW_MS, timeText: '2:00 PM'}, id);
        eq(d.healthText, expectedHealth[cat - 1], `health line H-${cat}:`);
    }

    // Special replacement characters ($&, {other}) in provider data stay literal
    const hostile = aqiKeyStatusView('no-station', {providerId: 'airnow', place: '$& {other}'}, id);
    eq(hostile.subtitle,
        'AirNow has no station within range of $& {other}. Air quality stays hidden there. OpenAQ may have coverage.');
});

/* -- (g) call-time translation (never resolved at module load) ---------- */

test('upper-casing and tagging translators prove no text is resolved at import', () => {
    const upper = s => s.replace(/\{[^}]+\}|[^{]+/g, part =>
        (part.startsWith('{') ? part : part.toUpperCase()));
    const tag = s => `[${s}]`;

    // D-1 '500+' must go through _ at call time in fmtAqi, badge, pills and last tick
    eq(fmtAqi(501, tag), '[500+]');
    eq(fmtAqi(500, tag), '500');

    const staleOpenAq = {
        ...OPENAQ_BEYOND_500,
        observedEpochMs: NOW_MS - 5 * HOUR_MS,
        isStale: true,
    };

    const collapsedTag = aqiCollapsedModel(
        staleOpenAq, {nowMs: NOW_MS, expanded: false, timeText: '10:00 AM'}, tag);
    eq(collapsedTag.badgeText, '[AQI [500+]]');

    const collapsedUp = aqiCollapsedModel(
        staleOpenAq, {nowMs: NOW_MS, expanded: false, timeText: '10:00 AM'}, upper);
    eq(collapsedUp.categoryText, 'HAZARDOUS');
    eq(collapsedUp.pollutantText, '· PM2.5');
    eq(collapsedUp.ageText, '5 H AGO');
    eq(collapsedUp.accessibleName,
        'AIR QUALITY INDEX 537, HAZARDOUS. MAIN POLLUTANT: PM2.5. OBSERVED AT 10:00 AM. SHOW DETAILS');

    const drawerUp = aqiDrawerModel(
        staleOpenAq, {units: 'metric', nowMs: NOW_MS, timeText: '10:00 AM'}, upper);
    eq(drawerUp.healthText,
        'EVERYONE: AVOID ALL PHYSICAL ACTIVITY OUTDOORS. SENSITIVE GROUPS: STAY INDOORS AND KEEP ACTIVITY LEVELS LIGHT.');
    eq(drawerUp.chips[0].mainText, 'MAIN');
    eq(drawerUp.chips[0].valueText, '344.2 µg/m³');
    eq(drawerUp.chips[0].accessibleName,
        'PM2.5: 344.2 µg/m³, INDEX 537, HAZARDOUS, MAIN POLLUTANT');
    eq(drawerUp.placeText, 'Seattle - 10th & Weller · 3.2 KM');
    eq(drawerUp.observedText, 'OBSERVED 10:00 AM');
    eq(drawerUp.staleText, '5 H AGO');
    eq(drawerUp.noteText, 'ESTIMATED US EPA AQI FROM LATEST READING');
    eq(drawerUp.attributionText, 'SOURCE: OPENAQ · European Environment Agency (CC BY 4.0)');
    eq(drawerUp.linkLabel, 'OpenAQ');
    eq(drawerUp.linkName, 'OPEN THIS STATION ON OPENAQ IN YOUR BROWSER');

    const drawerTag = aqiDrawerModel(
        staleOpenAq, {units: 'metric', nowMs: NOW_MS, timeText: '10:00 AM'}, tag);
    eq(JSON.stringify(drawerTag.ticks), JSON.stringify(['0', '50', '100', '150', '200', '300', '[500+]']));
    eq(drawerTag.chips[0].pillText, '[500+]');

    const prefsUp = aqiPrefsStrings('openaq', upper);
    eq(prefsUp.groupTitle, 'AIR QUALITY');
    eq(prefsUp.providerTitle, 'AIR QUALITY PROVIDER');
    eq(JSON.stringify(prefsUp.providerOptions), JSON.stringify(['OFF', 'AIRNOW (US EPA)', 'OPENAQ (WORLDWIDE)']));
    eq(prefsUp.keyTitle, 'OpenAQ API KEY');
    eq(prefsUp.applyLabel, 'SAVE AND TEST');
    eq(prefsUp.confirmTitle, 'REMOVE THE OpenAQ KEY FROM YOUR KEYRING?');
    eq(prefsUp.keepLabel, 'KEEP');
    eq(prefsUp.confirmRemoveLabel, 'CONFIRM REMOVE');
    eq(prefsUp.getKeyTitle, 'GET A FREE OpenAQ API KEY');

    for (const state of AQI_KEY_STATES) {
        const up = aqiKeyStatusView(state, {providerId: 'airnow', place: 'Berlin'}, upper);
        const plain = aqiKeyStatusView(state, {providerId: 'airnow', place: 'Berlin'}, id);
        ok(up.title !== plain.title, `key state ${state} title must resolve through _ at call time`);
        ok(up.subtitle !== plain.subtitle, `key state ${state} subtitle must resolve through _ at call time`);
    }
});

test('B-1 parity: withFreshness and aqiAgeHours agree across 3 h and exact 24 h boundaries', () => {
    const sample = {...AIRNOW_BEYOND_500, observedEpochMs: NOW_MS};
    const cases = [
        [0, true, false, null],
        [AQI_STALE_MS - 1, true, false, null],
        [AQI_STALE_MS, true, true, 3],
        [AQI_MAX_AGE_MS - 1, true, true, 23],
        [AQI_MAX_AGE_MS, false, null, null],
        [AQI_MAX_AGE_MS + 1, false, null, null],
    ];
    for (const [ageMs, expectKept, expectStale, expectHours] of cases) {
        const now = NOW_MS + ageMs;
        const fresh = withFreshness(sample, now);
        const hours = aqiAgeHours(sample, now);
        eq(fresh !== null, expectKept, `age ${ageMs} kept: `);
        eq(hours, expectHours, `age ${ageMs} hours: `);
        if (expectKept) {
            eq(fresh.isStale, expectStale, `age ${ageMs} isStale: `);
            ok(!fresh.isStale || hours !== null,
                `age ${ageMs}: reading accepted as isStale=true must never have aqiAgeHours=null`);
        }
    }
});

test('B-2 aqiKeyStatusView respects hasStoredKey on invalid and keyring states', () => {
    const invNoKey = aqiKeyStatusView('invalid', {providerId: 'airnow', hasStoredKey: false}, id);
    eq(invNoKey.canTest, false);
    eq(invNoKey.canRemove, false);
    eq(invNoKey.entryError, true);

    const invStored = aqiKeyStatusView('invalid', {providerId: 'airnow', hasStoredKey: true}, id);
    eq(invStored.canTest, false);
    eq(invStored.canRemove, true, 'invalid with stored key must keep Remove Key visible: ');
    eq(invStored.entryError, true);

    const krNoKey = aqiKeyStatusView('keyring', {providerId: 'openaq', hasStoredKey: false}, id);
    eq(krNoKey.canTest, false);
    eq(krNoKey.canRemove, false);
    eq(krNoKey.entryError, false);

    const krStored = aqiKeyStatusView('keyring', {providerId: 'openaq', hasStoredKey: true}, id);
    eq(krStored.canTest, true, 'keyring error with stored key must keep Test Again visible: ');
    eq(krStored.canRemove, true, 'keyring error with stored key must keep Remove Key visible: ');
    eq(krStored.entryError, false);

    // Other states stay unchanged regardless of hasStoredKey
    const reqStored = aqiKeyStatusView('required', {providerId: 'airnow', hasStoredKey: true}, id);
    eq(reqStored.canTest, false);
    eq(reqStored.canRemove, false);
    const testingStored = aqiKeyStatusView('testing', {providerId: 'airnow', hasStoredKey: true}, id);
    eq(testingStored.canTest, false);
    eq(testingStored.canRemove, false);
});

report('aqi-view');
