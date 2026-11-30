/* aqi-view.js -- Air quality gettext string table and presentation view models
 * for the forecast card and Preferences.
 * Shell-free module (no St/Clutter/Gtk/Adw/Shell imports); reusable by app/ in v2.
 */

import {
    AQI_PROVIDER_IDS,
    AQI_PROVIDERS,
    AQI_CATEGORIES,
    AQI_STALE_MS,
    AQI_MAX_AGE_MS,
    aqiCategoryIndex,
    aqiCoordBucket,
    cleanText,
    withFreshness,
} from './aqi.js';

const N_ = s => s;

export const AQI_KEY_MASK = '•'.repeat(16);

export const AQI_ATTRIB_MAX_CHARS = 140;

export const AQI_KEY_STATES = [
    'required', 'stored', 'testing', 'verified', 'no-station',
    'invalid', 'rate-limited', 'network', 'keyring',
];

const SCALE_RANGES = [
    [0, 50],
    [51, 100],
    [101, 150],
    [151, 200],
    [201, 300],
    [301, 500],
];

const HOUR_MS = 3600 * 1000;
const KM_TO_MI = 0.621371;

/* Gettext string table in copy-spec.md v2 section 8 order.
 * The six US EPA category names (Good..Hazardous) live in aqi.js. */
const S = {
    // ── Card and drawer ──────────────────────────────────────────────────────

    // TRANSLATORS: Badge on the forecast card. "AQI" abbreviates "Air Quality Index": keep it to 4 characters or fewer. {aqi} is a number, or the "500+" string.
    badge: N_('AQI {aqi}'),
    // TRANSLATORS: Shown instead of air quality index values above 500, the top of the US EPA scale. Keep the plus sign where your language puts it. 5 characters or fewer.
    beyond500: N_('500+'),

    health: [
        // TRANSLATORS: Health guidance for the "Good" air quality category, from the US EPA. Keep the meaning exact.
        N_('Air quality is satisfactory. Air pollution poses little or no risk.'),
        // TRANSLATORS: Health guidance for the "Moderate" category, from the US EPA. Keep the meaning exact; do not soften or strengthen "consider".
        N_('Unusually sensitive people: Consider making outdoor activities shorter and less intense.'),
        // TRANSLATORS: Health guidance for "Unhealthy for Sensitive Groups", from the US EPA.
        // "Sensitive groups" means people at higher risk, such as people with heart or lung disease, older adults and children.
        N_('Sensitive groups: Make outdoor activities shorter and less intense, and take more breaks.'),
        // TRANSLATORS: Health guidance for the "Unhealthy" category, from the US EPA. Keep both audiences and keep the meaning exact.
        N_('Sensitive groups: Avoid long or intense outdoor activities, or move them indoors. Everyone else: Keep outdoor activities shorter and less intense.'),
        // TRANSLATORS: Health guidance for the "Very Unhealthy" category, from the US EPA. Keep both audiences; do not soften "all".
        N_('Sensitive groups: Avoid all physical activity outdoors. Everyone else: Avoid long or intense outdoor activities.'),
        // TRANSLATORS: Health guidance for the "Hazardous" category, from the US EPA. Keep both audiences; do not soften "all".
        N_('Everyone: Avoid all physical activity outdoors. Sensitive groups: Stay indoors and keep activity levels light.'),
    ],

    // TRANSLATORS: Age of an air quality reading. {hours} is a number from 3 to 23; "h" abbreviates hours. Keep it short.
    ageHours: N_('{hours} h ago'),
    // TRANSLATORS: Small tag on the pollutant with the highest index, as in "PM2.5 main 125". Lowercase, 8 characters or fewer.
    mainTag: N_('main'),
    // TRANSLATORS: Distance to the monitoring station, in kilometres. {distance} is a number.
    distanceKm: N_('{distance} km'),
    // TRANSLATORS: Distance to the monitoring station, in miles. {distance} is a number.
    distanceMi: N_('{distance} mi'),
    // TRANSLATORS: When the air quality reading was taken. {time} is a clock time such as 2:00 PM or 14:00.
    observed: N_('Observed {time}'),
    // TRANSLATORS: Required notice for US EPA AirNow data. "Regulatory use" means official compliance reporting.
    noteAirNow: N_('Preliminary data · not for regulatory use'),
    // TRANSLATORS: "Estimated" means calculated by Weatherglass from one reading, not published by the EPA.
    noteOpenAq: N_('Estimated US EPA AQI from latest reading'),
    // TRANSLATORS: Data credit. Do not translate "EPA" or "AirNow".
    attribAirNow: N_('Source: federal, state, local and tribal air quality agencies, via US EPA AirNow'),
    // TRANSLATORS: Data credit. {upstream} is the name of the organisation that runs the station; {license} is a license name. Both are shown as received.
    attribOpenAqLicense: N_('Source: OpenAQ · {upstream} ({license})'),
    // TRANSLATORS: Data credit when the station publishes no license. {upstream} is the name of the organisation that runs the station.
    attribOpenAq: N_('Source: OpenAQ · {upstream}'),

    // TRANSLATORS: Read aloud by screen readers, never shown. {aqi} is a number, {category} is an EPA category name, {pollutant} is a code such as PM2.5. Keep the full stops: they are the pauses.
    a11yShow: N_('Air quality index {aqi}, {category}. Main pollutant: {pollutant}. Show details'),
    // TRANSLATORS: Read aloud by screen readers, never shown. Same as the "Show details" string, for the open state.
    a11yHide: N_('Air quality index {aqi}, {category}. Main pollutant: {pollutant}. Hide details'),
    // TRANSLATORS: Read aloud by screen readers, never shown. Used when the reading is more than 3 hours old. {time} is a clock time such as 2:00 PM or 14:00.
    a11yStaleShow: N_('Air quality index {aqi}, {category}. Main pollutant: {pollutant}. Observed at {time}. Show details'),
    // TRANSLATORS: Read aloud by screen readers, never shown. Same as the previous string, for the open state.
    a11yStaleHide: N_('Air quality index {aqi}, {category}. Main pollutant: {pollutant}. Observed at {time}. Hide details'),
    // TRANSLATORS: Read aloud by screen readers, never shown. One pollutant. {pollutant} is a code such as O3,
    // "index" is that pollutant's own air quality index value, {aqi} is a number, {category} is an EPA category name.
    chipIndex: N_('{pollutant}: index {aqi}, {category}'),
    // TRANSLATORS: Read aloud by screen readers, never shown. Same as the previous string, for the pollutant with the highest index.
    chipIndexMain: N_('{pollutant}: index {aqi}, {category}, main pollutant'),
    // TRANSLATORS: Read aloud by screen readers, never shown. One pollutant with its measurement. {value} is a number with its unit, such as 35.2 µg/m³.
    chipValue: N_('{pollutant}: {value}, index {aqi}, {category}'),
    // TRANSLATORS: Read aloud by screen readers, never shown. Same as the previous string, for the pollutant with the highest index.
    chipValueMain: N_('{pollutant}: {value}, index {aqi}, {category}, main pollutant'),
    // TRANSLATORS: Screen reader name of a link button. Do not translate "AirNow.gov".
    linkAirNow: N_('Open AirNow.gov in your browser'),
    // TRANSLATORS: Screen reader name of a link button. Do not translate "OpenAQ".
    linkOpenAq: N_('Open this station on OpenAQ in your browser'),

    // ── Preferences ──────────────────────────────────────────────────────────

    prefsGroupTitle: N_('Air quality'),
    prefsGroupDesc: N_('Optional and off by default. When on, Weatherglass sends only your location and your own API key, straight to the provider you choose.'),
    prefsProviderTitle: N_('Air quality provider'),
    prefsOff: N_('Off'),
    // TRANSLATORS: Provider option. "AirNow" is a name; "US EPA" is the United States Environmental Protection Agency.
    prefsAirNow: N_('AirNow (US EPA)'),
    // TRANSLATORS: Provider option. "OpenAQ" is a name.
    prefsOpenAq: N_('OpenAQ (worldwide)'),
    prefsSubOff: N_('Weatherglass makes no air quality requests'),
    // TRANSLATORS: "AQI" abbreviates "Air Quality Index"; use the same abbreviation as in the "AQI {aqi}" badge.
    prefsSubAirNow: N_('Official US AQI · covers the US and parts of Canada and Mexico'),
    prefsSubOpenAq: N_('Open data from monitoring stations worldwide'),
    // TRANSLATORS: {provider} is "AirNow" or "OpenAQ".
    prefsKeyTitle: N_('{provider} API key'),
    // TRANSLATORS: Tooltip of the button that saves the API key and checks it with the provider.
    prefsApply: N_('Save and test'),

    // TRANSLATORS: "Keyring" is the desktop's password store (GNOME Keyring).
    keyStoredTitle: N_('Key saved in your keyring'),
    // TRANSLATORS: "Test Again" must match the translation of the "Test Again" button. {provider} is "AirNow" or "OpenAQ".
    keyStoredSub: N_('Press Test Again to check it with {provider}'),
    keyRequiredTitle: N_('API key required'),
    keyRequiredSub: N_('Paste your key above, then press Enter to save and test it'),
    keyTestingTitle: N_('Testing your key…'),
    // TRANSLATORS: {host} is an internet host name such as api.openaq.org.
    keyTestingSub: N_('Contacting {host}'),
    keyVerifiedTitle: N_('Key verified and saved'),
    keyVerifiedSub: N_('Stored in your keyring · tested just now'),
    keyNoStationTitle: N_('Key verified, but no station nearby'),
    // TRANSLATORS: {provider} and {other} are "AirNow" and "OpenAQ", in either order. {place} is the user's city name. Write the sentences so the names need no case ending.
    keyNoStationSub: N_('{provider} has no station within range of {place}. Air quality stays hidden there. {other} may have coverage.'),
    keyInvalidTitle: N_('Invalid or inactive API key'),
    // TRANSLATORS: {provider} is "AirNow" or "OpenAQ".
    keyInvalidSub: N_('{provider} did not accept this key. Check for typos, or make sure your account is activated. The key was not saved.'),
    keyUnverifiedTitle: N_('Key saved, not verified yet'),
    // TRANSLATORS: {provider} is "AirNow" or "OpenAQ". The provider is temporarily refusing requests because too many were made.
    keyRateLimitedSub: N_('{provider} is limiting requests right now. Weatherglass will try again on the next refresh.'),
    // TRANSLATORS: {host} is an internet host name such as api.openaq.org.
    keyNetworkSub: N_('Could not reach {host}. Weatherglass will try again on the next refresh.'),
    keyKeyringTitle: N_('Keyring unavailable or locked'),
    // TRANSLATORS: Do not translate "GNOME Keyring".
    keyKeyringSub: N_('Weatherglass keeps API keys only in your keyring. Unlock it, or install GNOME Keyring, then try again. Nothing was saved.'),

    prefsTestAgain: N_('Test Again'),
    prefsRemoveKey: N_('Remove Key'),
    // TRANSLATORS: {provider} is "AirNow" or "OpenAQ".
    prefsConfirmTitle: N_('Remove the {provider} key from your keyring?'),
    prefsConfirmSub: N_('Air quality stays hidden until you add a key again.'),
    // TRANSLATORS: Button that cancels removing the API key.
    prefsKeep: N_('Keep'),
    prefsConfirmRemove: N_('Confirm Remove'),
    // TRANSLATORS: {provider} is "AirNow" or "OpenAQ".
    prefsGetKeyTitle: N_('Get a free {provider} API key'),
    // TRANSLATORS: Do not translate the host name.
    prefsGetKeyAirNow: N_('Opens docs.airnowapi.org · the key arrives by email'),
    // TRANSLATORS: Do not translate the host name.
    prefsGetKeyOpenAq: N_('Opens explore.openaq.org · free account'),
    // TRANSLATORS: Data credit. Do not translate "EPA" or "AirNow". "Regulatory use" means official compliance reporting.
    creditAirNow: N_('Data from federal, state, local and tribal air quality agencies and the US EPA AirNow program. Preliminary and not for regulatory use.'),
    // TRANSLATORS: Data credit. Do not translate "OpenAQ" or "EPA". "AQI" abbreviates "Air Quality Index".
    creditOpenAq: N_("Data from OpenAQ and its open data providers, under each station's license. Weatherglass estimates the AQI on this computer from the latest reading, using the US EPA scale."),
};

const PROVIDER_OPTION_MSGIDS = {
    none: S.prefsOff,
    airnow: S.prefsAirNow,
    openaq: S.prefsOpenAq,
};

const PROVIDER_SUBTITLE_MSGIDS = {
    none: S.prefsSubOff,
    airnow: S.prefsSubAirNow,
    openaq: S.prefsSubOpenAq,
};

function fill(template, vars) {
    return template.replace(/\{(\w+)\}/g, (match, key) =>
        Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match);
}

function formatConcentration(value, unit) {
    if (unit === 'ppb')
        return `${Math.round(value)} ${unit}`;
    if (unit === 'µg/m³' || unit === 'ppm')
        return `${value.toFixed(1)} ${unit}`;
    return `${value} ${unit}`;
}

function formatDistance(distanceKm, units, _) {
    const imperial = units === 'imperial';
    const raw = imperial ? distanceKm * KM_TO_MI : distanceKm;
    const num = raw < 10 ? raw.toFixed(1) : String(Math.round(raw));
    const msgid = imperial ? S.distanceMi : S.distanceKm;
    return fill(_(msgid), {distance: num});
}

function categoryMsgidFor(aqi) {
    return AQI_CATEGORIES[aqiCategoryIndex(aqi) - 1];
}

export function fmtAqi(aqi, _ = N_) {
    return aqi > 500 ? _(S.beyond500) : String(aqi);
}

export function aqiFillClass(aqi) {
    return `aw-aqi-f${aqiCategoryIndex(aqi)}`;
}

export function aqiScaleFraction(aqi) {
    if (!Number.isFinite(aqi) || aqi <= 0)
        return 0;
    const cat = aqiCategoryIndex(aqi);
    const [lo, hi] = SCALE_RANGES[cat - 1];
    return ((cat - 1) + Math.min(1, (aqi - lo) / (hi - lo))) / 6;
}

export function aqiAgeHours(aqi, nowMs) {
    if (!aqi || !Number.isFinite(aqi.observedEpochMs) || !Number.isFinite(nowMs))
        return null;
    const ageMs = nowMs - aqi.observedEpochMs;
    if (ageMs < AQI_STALE_MS || ageMs >= AQI_MAX_AGE_MS)
        return null;
    return Math.floor(ageMs / HOUR_MS);
}

/**
 * View model for the collapsed AQI row header on the forecast card.
 *
 * @param {object} aqi NormalizedAqi reading
 * @param {{ nowMs?: number, expanded?: boolean, timeText?: string }} opts
 * @param {(s: string) => string} _ gettext translator
 * @returns {{ badgeText: string, fillClass: string, categoryText: string,
 *             pollutantText: string, ageText: string|null, accessibleName: string }}
 */
export function aqiCollapsedModel(aqi, {nowMs, expanded = false, timeText = ''} = {}, _ = N_) {
    const badgeText = fill(_(S.badge), {aqi: fmtAqi(aqi.aqi, _)});
    const fillClass = aqiFillClass(aqi.aqi);
    const categoryText = _(aqi.categoryLabel || categoryMsgidFor(aqi.aqi));
    const pollutantText = `· ${aqi.dominantPollutant}`;
    const hours = aqiAgeHours(aqi, nowMs);
    const ageText = hours !== null
        ? fill(_(S.ageHours), {hours})
        : null;

    let a11yMsgid;
    if (ageText !== null)
        a11yMsgid = expanded ? S.a11yStaleHide : S.a11yStaleShow;
    else
        a11yMsgid = expanded ? S.a11yHide : S.a11yShow;

    const accessibleName = fill(_(a11yMsgid), {
        aqi: String(aqi.aqi),
        category: categoryText,
        pollutant: aqi.dominantPollutant,
        time: timeText,
    });

    return {badgeText, fillClass, categoryText, pollutantText, ageText, accessibleName};
}

/**
 * View model for the expanded compact AQI drawer on the forecast card.
 *
 * @param {object} aqi NormalizedAqi reading
 * @param {{ units?: string, nowMs?: number, timeText?: string }} opts
 * @param {(s: string) => string} _ gettext translator
 * @returns {{ healthText: string, scaleFraction: number, ticks: string[],
 *             chips: Array<{ code: string, valueText: string|null, isMain: boolean,
 *                            mainText: string|null, pillText: string, fillClass: string,
 *                            accessibleName: string }>,
 *             placeText: string, placeFull: string, observedText: string,
 *             staleText: string|null, noteText: string, attributionText: string,
 *             linkLabel: string, linkName: string, linkUrl: string }}
 */
export function aqiDrawerModel(aqi, {units = 'metric', nowMs, timeText = ''} = {}, _ = N_) {
    const catIdx = Number.isFinite(aqi.categoryIndex)
        ? Math.min(6, Math.max(1, Math.trunc(aqi.categoryIndex)))
        : aqiCategoryIndex(aqi.aqi);
    const healthText = _(S.health[catIdx - 1]);
    const scaleFraction = aqiScaleFraction(aqi.aqi);
    const ticks = ['0', '50', '100', '150', '200', '300', _(S.beyond500)];

    const isAirNow = aqi.providerId === 'airnow';
    const chips = aqi.pollutants.map((pollutant, index) => {
        const isMain = index === 0;
        const mainText = isMain ? _(S.mainTag) : null;
        const valueText = !isAirNow && Number.isFinite(pollutant.value) && pollutant.unit
            ? formatConcentration(pollutant.value, pollutant.unit)
            : null;
        const pillText = fmtAqi(pollutant.aqi, _);
        const fillClass = aqiFillClass(pollutant.aqi);
        const pCategory = _(categoryMsgidFor(pollutant.aqi));

        let chipMsgid;
        if (valueText !== null)
            chipMsgid = isMain ? S.chipValueMain : S.chipValue;
        else
            chipMsgid = isMain ? S.chipIndexMain : S.chipIndex;

        const accessibleName = fill(_(chipMsgid), {
            pollutant: pollutant.code,
            value: valueText !== null ? valueText : '',
            aqi: String(pollutant.aqi),
            category: pCategory,
        });

        return {
            code: pollutant.code,
            valueText,
            isMain,
            mainText,
            pillText,
            fillClass,
            accessibleName,
        };
    });

    const placeText = !isAirNow && Number.isFinite(aqi.distanceKm)
        ? `${aqi.stationName} · ${formatDistance(aqi.distanceKm, units, _)}`
        : aqi.stationName;
    const placeFull = placeText;

    const observedText = fill(_(S.observed), {time: timeText});
    const hours = aqiAgeHours(aqi, nowMs);
    const staleText = hours !== null
        ? fill(_(S.ageHours), {hours})
        : null;

    const noteText = _(isAirNow ? S.noteAirNow : S.noteOpenAq);

    let attributionText;
    if (isAirNow) {
        attributionText = cleanText(_(S.attribAirNow), AQI_ATTRIB_MAX_CHARS);
    } else {
        const upstream = cleanText(aqi.upstreamProvider) ||
            cleanText(aqi.sourceName) ||
            AQI_PROVIDERS.openaq.name;
        const license = cleanText(aqi.licenseName);
        const composed = license
            ? fill(_(S.attribOpenAqLicense), {upstream, license})
            : fill(_(S.attribOpenAq), {upstream});
        attributionText = cleanText(composed, AQI_ATTRIB_MAX_CHARS);
    }

    const providerMeta = AQI_PROVIDERS[aqi.providerId];
    const linkLabel = providerMeta ? providerMeta.linkLabel : aqi.sourceName;
    const linkName = _(isAirNow ? S.linkAirNow : S.linkOpenAq);
    const linkUrl = aqi.sourceUrl;

    return {
        healthText,
        scaleFraction,
        ticks,
        chips,
        placeText,
        placeFull,
        observedText,
        staleText,
        noteText,
        attributionText,
        linkLabel,
        linkName,
        linkUrl,
    };
}

/**
 * Translated strings for the Preferences Air quality group (P-1..P-11, P-30..P-40).
 *
 * @param {'none'|'airnow'|'openaq'} providerId
 * @param {(s: string) => string} _ gettext translator
 * @returns {{ groupTitle: string, groupDescription: string, providerTitle: string,
 *             providerOptions: string[], providerSubtitle: string, keyTitle: string,
 *             applyLabel: string, testAgainLabel: string, removeKeyLabel: string,
 *             confirmTitle: string, confirmSubtitle: string, keepLabel: string,
 *             confirmRemoveLabel: string, getKeyTitle: string, getKeySubtitle: string,
 *             credit: string }}
 */
export function aqiPrefsStrings(providerId = 'none', _ = N_) {
    const providerMeta = AQI_PROVIDERS[providerId];
    const providerName = providerMeta ? providerMeta.name : '';
    const isAirNow = providerId === 'airnow';
    const isOpenAq = providerId === 'openaq';
    const subMsgid = PROVIDER_SUBTITLE_MSGIDS[providerId] || S.prefsSubOff;

    return {
        groupTitle: _(S.prefsGroupTitle),
        groupDescription: _(S.prefsGroupDesc),
        providerTitle: _(S.prefsProviderTitle),
        providerOptions: AQI_PROVIDER_IDS.map(id => _(PROVIDER_OPTION_MSGIDS[id])),
        providerSubtitle: _(subMsgid),
        keyTitle: providerMeta ? fill(_(S.prefsKeyTitle), {provider: providerName}) : '',
        applyLabel: _(S.prefsApply),
        testAgainLabel: _(S.prefsTestAgain),
        removeKeyLabel: _(S.prefsRemoveKey),
        confirmTitle: providerMeta ? fill(_(S.prefsConfirmTitle), {provider: providerName}) : '',
        confirmSubtitle: _(S.prefsConfirmSub),
        keepLabel: _(S.prefsKeep),
        confirmRemoveLabel: _(S.prefsConfirmRemove),
        getKeyTitle: providerMeta ? fill(_(S.prefsGetKeyTitle), {provider: providerName}) : '',
        getKeySubtitle: isAirNow
            ? _(S.prefsGetKeyAirNow)
            : isOpenAq ? _(S.prefsGetKeyOpenAq) : '',
        credit: isAirNow
            ? _(S.creditAirNow)
            : isOpenAq ? _(S.creditOpenAq) : '',
    };
}

/**
 * View model for the Preferences key status row across the nine AQI_KEY_STATES (P-12..P-20).
 *
 * @param {string} state one of AQI_KEY_STATES
 * @param {{ providerId?: 'airnow'|'openaq', place?: string, hasStoredKey?: boolean }} opts
 * @param {(s: string) => string} _ gettext translator
 * @returns {{ icon: string|null, spinner: boolean, title: string, subtitle: string,
 *             canTest: boolean, canRemove: boolean, entryError: boolean }}
 */
export function aqiKeyStatusView(state, {providerId = 'airnow', place = '', hasStoredKey = false} = {}, _ = N_) {
    const meta = AQI_PROVIDERS[providerId] || AQI_PROVIDERS.airnow;
    const provider = meta.name;
    const host = meta.host;
    const other = meta.id === 'airnow' ? AQI_PROVIDERS.openaq.name : AQI_PROVIDERS.airnow.name;
    const stored = Boolean(hasStoredKey);

    switch (state) {
    case 'required':
        return {
            icon: 'dialog-password-symbolic',
            spinner: false,
            title: _(S.keyRequiredTitle),
            subtitle: _(S.keyRequiredSub),
            canTest: false,
            canRemove: false,
            entryError: false,
        };
    case 'stored':
        return {
            icon: 'emblem-ok-symbolic',
            spinner: false,
            title: _(S.keyStoredTitle),
            subtitle: fill(_(S.keyStoredSub), {provider}),
            canTest: true,
            canRemove: true,
            entryError: false,
        };
    case 'testing':
        return {
            icon: null,
            spinner: true,
            title: _(S.keyTestingTitle),
            subtitle: fill(_(S.keyTestingSub), {host}),
            canTest: false,
            canRemove: false,
            entryError: false,
        };
    case 'verified':
        return {
            icon: 'emblem-ok-symbolic',
            spinner: false,
            title: _(S.keyVerifiedTitle),
            subtitle: _(S.keyVerifiedSub),
            canTest: true,
            canRemove: true,
            entryError: false,
        };
    case 'no-station':
        return {
            icon: 'dialog-warning-symbolic',
            spinner: false,
            title: _(S.keyNoStationTitle),
            subtitle: fill(_(S.keyNoStationSub), {provider, place, other}),
            canTest: true,
            canRemove: true,
            entryError: false,
        };
    case 'invalid':
        return {
            icon: 'dialog-error-symbolic',
            spinner: false,
            title: _(S.keyInvalidTitle),
            subtitle: fill(_(S.keyInvalidSub), {provider}),
            canTest: false,
            canRemove: stored,
            entryError: true,
        };
    case 'rate-limited':
        return {
            icon: 'dialog-warning-symbolic',
            spinner: false,
            title: _(S.keyUnverifiedTitle),
            subtitle: fill(_(S.keyRateLimitedSub), {provider}),
            canTest: true,
            canRemove: true,
            entryError: false,
        };
    case 'network':
        return {
            icon: 'dialog-warning-symbolic',
            spinner: false,
            title: _(S.keyUnverifiedTitle),
            subtitle: fill(_(S.keyNetworkSub), {host}),
            canTest: true,
            canRemove: true,
            entryError: false,
        };
    case 'keyring':
        return {
            icon: 'dialog-error-symbolic',
            spinner: false,
            title: _(S.keyKeyringTitle),
            subtitle: _(S.keyKeyringSub),
            canTest: stored,
            canRemove: stored,
            entryError: false,
        };
    default:
        throw new RangeError(`unknown AQI key state: ${state}`);
    }
}

/* -- Shell-free panel AQI state machine (consumed by menu.js) ---------- */

export class AqiPanelState {
    constructor({now = () => Date.now()} = {}) {
        this._now = now;
        this.aqi = null;
        this.pending = null;
        this.expandedKey = null;
        this.coordBucket = null;
    }

    toggleExpanded(key) {
        this.expandedKey = this.expandedKey === key ? null : key;
        return this.expandedKey;
    }

    syncFreshness(nowMs = this._now()) {
        if (!this.aqi)
            return null;
        const fresh = withFreshness(this.aqi, nowMs);
        if (!fresh) {
            this.aqi = null;
            if (this.expandedKey === 'aqi')
                this.expandedKey = null;
            return null;
        }
        return fresh;
    }

    setLocation(latitude, longitude) {
        const nextBucket = aqiCoordBucket(latitude, longitude);
        const changed = this.coordBucket !== null &&
            nextBucket !== null &&
            nextBucket !== this.coordBucket;
        if (nextBucket !== null)
            this.coordBucket = nextBucket;
        if (changed) {
            this.aqi = null;
            this.pending = null;
            if (this.expandedKey === 'aqi')
                this.expandedKey = null;
        }
        return changed;
    }

    setAqi(aqi, {defer = false, nowMs = this._now()} = {}) {
        const next = aqi && withFreshness(aqi, nowMs) ? aqi : null;
        if (defer && (this.aqi === null) !== (next === null)) {
            this.pending = {aqi: next};
            return false;
        }
        this.pending = null;
        const appearingOrRemoving = (this.aqi === null) !== (next === null);
        this.aqi = next;
        if (appearingOrRemoving && this.expandedKey === 'aqi')
            this.expandedKey = null;
        return true;
    }

    flushAqi(nowMs = this._now()) {
        if (this.pending !== null) {
            const next = this.pending.aqi;
            this.pending = null;
            const appearingOrRemoving = (this.aqi === null) !== (next === null);
            this.aqi = next;
            if (appearingOrRemoving && this.expandedKey === 'aqi')
                this.expandedKey = null;
        }
        return this.syncFreshness(nowMs);
    }

    clearAqi() {
        this.pending = null;
        this.aqi = null;
        if (this.expandedKey === 'aqi')
            this.expandedKey = null;
    }
}

/* -- Shell-free Preferences key-lifecycle controller (prefs.js) -------- */

export function stripAqiKey(text) {
    return String(text).replace(/[\s•]+/g, '');
}

export class AqiPrefsController {
    constructor(deps) {
        this._deps = deps;
        this._opGen = 0;
        this._busy = false;
        this._hasStoredKey = false;
        this._statusState = 'required';
        this._confirmVisible = false;
    }

    get busy() {
        return this._busy;
    }

    get hasStoredKey() {
        return this._hasStoredKey;
    }

    get statusState() {
        return this._statusState;
    }

    get confirmVisible() {
        return this._confirmVisible;
    }

    _tr() {
        return this._deps.translate || N_;
    }

    syncApplyButton() {
        const raw = this._deps.getEntryText();
        const hasDraft = raw !== AQI_KEY_MASK && stripAqiKey(raw).length > 0;
        this._deps.setApplyState({
            visible: !this._busy && hasDraft,
            sensitive: !this._busy && hasDraft,
        });
    }

    _setBusy(active) {
        this._busy = active;
        this._deps.setBusy(active);
        this.syncApplyButton();
    }

    _setConfirm(visible) {
        this._confirmVisible = visible;
        this._deps.setConfirmVisible(visible);
    }

    _applyStatus(state) {
        const providerId = this._deps.getProviderId();
        if (providerId === 'none')
            return;
        this._statusState = state;
        const view = aqiKeyStatusView(state, {
            providerId,
            place: this._deps.getPlace(),
            hasStoredKey: this._hasStoredKey,
        }, this._tr());
        this._deps.applyStatusView(state, view, this._busy);
        this.syncApplyButton();
    }

    onEntryChanged() {
        this._deps.setEntryError(false);
        this.syncApplyButton();
    }

    requestRemove() {
        if (!this._busy)
            this._setConfirm(true);
    }

    cancelRemove() {
        this._setConfirm(false);
    }

    cancel() {
        this._opGen++;
        this._busy = false;
        this._deps.cancelValidation();
        this._deps.cancelStore();
    }

    async loadProvider(providerId) {
        const gen = ++this._opGen;
        this._deps.cancelValidation();
        this._deps.cancelStore();
        this._hasStoredKey = false;
        this._setBusy(false);
        this._setConfirm(false);
        this._deps.setEntryError(false);

        const strings = aqiPrefsStrings(providerId, this._tr());
        const enabled = providerId !== 'none';
        this._deps.setProviderStrings(strings, enabled);
        this._deps.setProviderVisible(enabled);

        if (!enabled)
            return;

        this._deps.setEntryText('');
        this._applyStatus('required');

        const found = await this._deps.lookupKey(providerId);
        if (gen !== this._opGen)
            return;
        if (found.status === 'ok' || found.status === 'locked') {
            this._hasStoredKey = true;
            this._deps.setEntryText(AQI_KEY_MASK);
            this._applyStatus('stored');
        } else if (found.status === 'missing') {
            this._hasStoredKey = false;
            this._deps.setEntryText('');
            this._applyStatus('required');
        } else {
            this._hasStoredKey = false;
            this._deps.setEntryText('');
            this._applyStatus('keyring');
        }
    }

    async runTestAgain() {
        const providerId = this._deps.getProviderId();
        if (providerId === 'none' || this._busy)
            return;
        const gen = ++this._opGen;
        this._setConfirm(false);
        this._deps.setEntryError(false);
        this._setBusy(true);
        this._applyStatus('testing');

        const found = await this._deps.lookupKeyInteractive(providerId);
        if (gen !== this._opGen)
            return;
        if (found.status === 'missing') {
            this._hasStoredKey = false;
            this._setBusy(false);
            this._deps.setEntryText('');
            this._applyStatus('required');
            return;
        }
        if (found.status !== 'ok') {
            this._setBusy(false);
            this._applyStatus('keyring');
            return;
        }
        const rawStored = found.key;
        const storedKey = typeof rawStored === 'string' ? rawStored.trim() : '';
        if (!storedKey) {
            this._hasStoredKey = false;
            this._setBusy(false);
            this._deps.setEntryText('');
            this._applyStatus('required');
            return;
        }

        const result = await this._deps.validateKey(providerId, storedKey);
        if (gen !== this._opGen)
            return;
        this._setBusy(false);
        if (result.outcome === 'valid') {
            this._deps.bumpRev();
            this._deps.setEntryText(AQI_KEY_MASK);
            this._applyStatus(result.coverage === 'none' ? 'no-station' : 'verified');
        } else if (result.outcome === 'invalid') {
            this._applyStatus('invalid');
        } else {
            this._applyStatus(result.outcome);
        }
    }

    async runSubmit() {
        const providerId = this._deps.getProviderId();
        if (providerId === 'none' || this._busy)
            return;
        const raw = this._deps.getEntryText();
        if (raw === AQI_KEY_MASK) {
            await this.runTestAgain();
            return;
        }
        const clean = stripAqiKey(raw);
        if (!clean)
            return;

        const gen = ++this._opGen;
        this._setConfirm(false);
        this._deps.setEntryError(false);
        this._setBusy(true);
        this._applyStatus('testing');

        const result = await this._deps.validateKey(providerId, clean);
        if (gen !== this._opGen)
            return;
        if (result.outcome === 'invalid') {
            this._setBusy(false);
            this._applyStatus('invalid');
            return;
        }

        const saved = await this._deps.storeKey(providerId, clean);
        if (gen !== this._opGen)
            return;
        this._setBusy(false);
        if (saved.status !== 'ok') {
            this._applyStatus('keyring');
            return;
        }
        this._hasStoredKey = true;
        this._deps.bumpRev();
        this._deps.setEntryText(AQI_KEY_MASK);
        if (result.outcome === 'valid')
            this._applyStatus(result.coverage === 'none' ? 'no-station' : 'verified');
        else
            this._applyStatus(result.outcome);
    }

    async runRemove() {
        const providerId = this._deps.getProviderId();
        if (providerId === 'none' || this._busy)
            return;
        const gen = ++this._opGen;
        this._deps.cancelValidation();
        this._setConfirm(false);
        this._setBusy(true);

        const removed = await this._deps.clearKey(providerId);
        if (gen !== this._opGen)
            return;
        this._setBusy(false);
        if (removed.status === 'ok' || removed.status === 'missing') {
            this._hasStoredKey = false;
            this._deps.bumpRev();
            this._deps.setEntryError(false);
            this._deps.setEntryText('');
            this._applyStatus('required');
        } else {
            this._applyStatus('keyring');
        }
    }
}
