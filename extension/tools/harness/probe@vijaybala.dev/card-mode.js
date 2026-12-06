/* card-mode -- stage 2 of the tier-2 gate: render the REAL ForecastPanel
 * inside the nested shell from a golden fixture, then capture its rect.
 * DEV ONLY, never packaged.
 *
 * Location and weather are fixtures by construction: ForecastPanel has no
 * provider, no network, no geolocation -- it is a pure function of the
 * `state` object render() receives. We hand it the exact shape weather.js
 * produces (and card-demo.mjs fabricates), so one slug selects city,
 * coordinates, wall-clock instant, condition code, style and session.
 *
 * Determinism mirrors tools/card-demo.mjs: same LCG (seed 1337), same
 * fixture generator (buildData ported verbatim), clock pinned BEFORE the
 * panel is constructed, data built before the panel constructor so both
 * pipelines consume the random stream in the same order up to SkyPool.
 * Where they must diverge (the panel's own star/particle draws) the
 * shot-diff budget absorbs the difference -- that divergence IS the
 * measurement this harness exists to make. */

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

/* card-demo.mjs WMO map -- condition slug to code, one source of truth */
const WMO = {clear: 0, partly: 2, cloud: 3, rain: 61, storm: 95,
    snow: 71, sleet: 57, fog: 45, wind: 1, hail: 96,
    drizzle: 53, showers: 81, freezing: 67, grains: 77,
    snowshowers: 85, unknown: 42};

/* card-demo.mjs PRESETS (minus the style-* quartet above, which carry
 * their own style/session); coverage rosters rotate through these */
const PRESETS = {
    'sf-sunset': {city: 'San Francisco', lat: 37.77, lon: -122.42,
        local: '2026-10-07T18:37-07:00', condition: 'partly'},
    'tokyo-storm-night': {city: 'Tokyo', lat: 35.68, lon: 139.69,
        local: '2026-07-18T21:40+09:00', condition: 'storm'},
    'berlin-rain-day': {city: 'Berlin', lat: 52.52, lon: 13.4,
        local: '2026-11-03T14:10+01:00', condition: 'rain'},
    'kilimanjaro-clear-noon': {city: 'Kilimanjaro', lat: -3.07, lon: 37.35,
        local: '2026-10-08T12:05+03:00', condition: 'clear'},
    'ny-snow-day': {city: 'New York', lat: 40.71, lon: -74.01,
        local: '2027-01-19T10:20-05:00', condition: 'snow'},
};

/* card-demo's coverage roster, mirrored VERBATIM: same CONDS x SLOTS
 * rotation over the preset cities, the same golden-hour rule (sunset
 * minus 12 min, sunrise+12 in polar night), the same moon search. It
 * must stay in step with renderCoverage() in tools/card-demo.mjs --
 * the slugs it names are the blessed golden names. */
const COV_CONDS = ['clear', 'partly', 'cloud', 'fog', 'rain',
    'snow', 'sleet', 'storm', 'hail', 'wind',
    'drizzle', 'showers', 'freezing', 'grains', 'snowshowers',
    'unknown'];
const COV_SLOTS = ['day', 'night', 'golden'];
const MOON_NAMES = ['new', 'waxing-crescent', 'first-quarter',
    'waxing-gibbous', 'full', 'waning-gibbous', 'last-quarter',
    'waning-crescent'];

function slotFx(city, slot) {
    const sign = city.tzMin >= 0 ? '+' : '-';
    const abs = Math.abs(city.tzMin);
    const tz = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
    if (slot !== 'golden')
        return Date.parse(`${city.date}T${slot === 'day' ? '13:00' : '22:30'}${tz}`);
    const noon = Date.parse(`${city.date}T12:00${tz}`);
    const sun = weatherRef.sunGeometry(city.lat, city.lon, noon);
    if (sun.sunset !== null && sun.sunset !== undefined)
        return sun.sunset - 12 * 60000;
    if (sun.sunrise !== null && sun.sunrise !== undefined)
        return sun.sunrise + 12 * 60000;               // polar-night cities
    throw new Error(`no sun event for ${city.city} on ${city.date}`);
}

let weatherRef = null;   // module handles for the roster math (set at boot)

/** slug -> fixture, the full registry the blessed goldens are named for */
export function allFixtures(weather, moon) {
    weatherRef = weather;
    const all = {...PRESETS, ...FIXTURES};
    const roster = Object.values(PRESETS).map(p => ({city: p.city,
        lat: p.lat, lon: p.lon, date: p.local.slice(0, 10),
        tzMin: wallClock(p.local) / 60000}));
    let k = 0;
    for (const condition of COV_CONDS)
        for (const slot of COV_SLOTS) {
            const city = roster[k % roster.length];
            all[`cov-${condition}-${slot}`] = {city: city.city, lat: city.lat,
                lon: city.lon, ms: slotFx(city, slot), tzMin: city.tzMin,
                condition};
            k++;
        }
    const berlin = roster.find(c => c.city === 'Berlin');
    if (!berlin)
        throw new Error('coverage roster lost Berlin, the moon anchor');
    for (let j = 0; j < 8; j++) {
        const target = j / 8;
        let best = null;
        for (let d = 0; d < 60; d++) {   // 2026-10-01 .. 2026-11-29: two cycles
            const ms = Date.parse('2026-10-01T22:30+02:00') + d * 86400000;
            const ph = moon.moonPhase(new Date(ms)).phase;
            const err = Math.min(Math.abs(ph - target),
                1 - Math.abs(ph - target));
            if (!best || err < best.err)
                best = {ms, err};
        }
        if (best.err > 0.03)
            throw new Error(`no Berlin night within 3% of phase ${target}`);
        all[`cov-moon-${MOON_NAMES[j]}`] = {city: berlin.city,
            lat: berlin.lat, lon: berlin.lon, ms: best.ms,
            tzMin: berlin.tzMin, condition: 'clear'};
        // the 2026-10-11 user report rendered at NEW MOON in DAYLIGHT.
        // Every other phase card is a night card, so the glow tier was
        // locked and the day tier unphotographed. This probe card's own
        // foot samples the mid band at its hour (glow by design there);
        // the ink ghost on milk is card-certified by the coverage grid
        // and pixel-graded by the matrix's phase-0.005 row.
        if (j === 0)
            all['cov-moon-new-day'] = {city: berlin.city,
                lat: berlin.lat, lon: berlin.lon, ms: best.ms - 8 * 3600000,
                tzMin: berlin.tzMin, condition: 'clear'};
    }
    /* The descent trio -- golden hour is a passage, not a moment. The
     * locked cov-clear-golden card is Berlin 2026-11-03 clear at
     * sunset-12; these three are the SAME city and condition at sunset
     * minus 72 min (afternoon warming), plus 18 (afterglow) and plus 54
     * (twilight, first stars). The README hangs its descent strip on
     * the anchor plus these. Mirrored VERBATIM with renderCoverage() in
     * tools/card-demo.mjs -- slugs are blessed golden names. */
    if (berlin.tzMin !== 60)
        throw new Error('Berlin preset moved off +01:00 -- re-derive the descent tz tag');
    const sunB = weatherRef.sunGeometry(berlin.lat, berlin.lon,
        Date.parse(`${berlin.date}T12:00+01:00`));
    for (const [slug, dMin] of [['cov-clear-descent-early', -72],
        ['cov-clear-descent-afterglow', 18],
        ['cov-clear-descent-twilight', 54]])
        all[slug] = {city: berlin.city, lat: berlin.lat, lon: berlin.lon,
            ms: sunB.sunset + dMin * 60000, tzMin: berlin.tzMin,
            condition: 'clear'};
    /* One clear-day golden per supported language (all 21 po/LINGUAS
     * catalogs, including RTL ar/fa/he/ur), carrying a level-2 advisory
     * across Today..Fri so every locale's header, tabs, advisory banner
     * and day-tile top-right severity dot are pixel-locked on clear day. */
    for (const [lang, event] of Object.entries(I18N_EVENTS))
        all[`i18n-${lang}`] = {
            city: 'San Francisco', lat: 37.77, lon: -122.42,
            local: '2026-10-07T13:00-07:00', condition: 'clear',
            lang,
            alerts: [{
                id: `i18n-${lang}-adv`,
                event,
                level: 2,
                startsAt: '2026-10-07T09:00',
                endsAt: '2026-10-09T18:00',
                description: event,
                instruction: null,
                areas: ['San Francisco'],
                sender: 'NWS',
                source: 'NOAA NWS',
            }],
        };
    return all;
}

const RTL_LANGS = new Set(['ar', 'fa', 'he', 'ur']);
const I18N_EVENTS = {
    ar: 'تحذير من رياح شديدة وأمواج عالية على الساحل',
    bn: 'উপকূলীয় অঞ্চলে তীব্র ঝড়ো হাওয়ার সতর্কতা',
    de: 'Amtliche UNWETTERWARNUNG vor schwerem Gewitter mit extremen Orkanböen',
    es: 'Aviso naranja por rachas de viento muy fuertes en la costa',
    eu: 'Abisu laranja haize-bolada oso gogorrengatik kostaldean',
    fa: 'هشدار سطح نارنجی وزش بادهای شدید و مواج بودن دریا',
    fr: 'Vigilance orange vent violent et vagues-submersion sur le littoral',
    he: 'אזהרת רוחות חזקות וגלים גבוהים לאורך מישור החוף',
    hi: 'तटीय क्षेत्रों में तेज़ हवाओं और ऊँची लहरों की चेतावनी',
    id: 'Peringatan dini angin kencang dan gelombang tinggi di pesisir',
    it: 'Avviso arancione per vento forte e mareggiate lungo le coste',
    ja: '暴風および高波に関する気象警報（沿岸部）',
    ko: '해안 지역 강풍 및 높은 파도 주의보 발효',
    pt: 'Aviso laranja de vento forte e agitação marítima na costa',
    pt_BR: 'Aviso laranja de ventos costeiros intensos e ressaca no litoral',
    ru: 'Штормовое предупреждение об опасных метеорологических явлениях',
    ta: 'கடலோரப் பகுதிகளில் பலத்த காற்று மற்றும் உயர் அலை எச்சரிக்கை',
    tr: 'Kıyı kesimlerde kuvvetli rüzgar ve fırtına uyarısı',
    ur: 'ساحلی علاقوں میں تیز ہواؤں اور اونچی لہروں کا انتباہ',
    vi: 'Cảnh báo gió mạnh và sóng lớn trên vùng biển ven bờ',
    zh_CN: '大风橙色预警信号：沿海地区阵风可达10至11级',
};

function loadPoDict(lang) {
    const here = GLib.filename_from_uri(import.meta.url)[0];
    const poPath = GLib.build_filenamev([GLib.path_get_dirname(here), 'po', `${lang}.po`]);
    const text = new TextDecoder().decode(Gio.File.new_for_path(poPath).load_contents(null)[1]);
    const dict = {};
    const unq = s => s.slice(1, -1).replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    for (const block of text.split(/\n\n+/)) {
        if (block.includes('#, fuzzy'))
            continue;
        const idMatch = block.match(/msgid\s+((?:"(?:[^"\\]|\\.)*"\s*)+)/);
        const strMatch = block.match(/msgstr\s+((?:"(?:[^"\\]|\\.)*"\s*)+)/);
        if (!idMatch || !strMatch)
            continue;
        const msgid = [...idMatch[1].matchAll(/"(?:[^"\\]|\\.)*"/g)].map(m => unq(m[0])).join('');
        const msgstr = [...strMatch[1].matchAll(/"(?:[^"\\]|\\.)*"/g)].map(m => unq(m[0])).join('');
        if (msgid && msgstr)
            dict[msgid] = msgstr;
    }
    return dict;
}

/* the style/session quartet + two preset cities (presets also live in
 * PRESETS above; these entries add the style/session overlays) */
export const FIXTURES = {
    'style-solid-dark': {city: 'Berlin', lat: 52.52, lon: 13.4,
        local: '2026-11-03T14:10+01:00', condition: 'rain',
        style: 'solid', session: 'dark'},
    'style-solid-light': {city: 'Berlin', lat: 52.52, lon: 13.4,
        local: '2026-11-03T14:10+01:00', condition: 'rain',
        style: 'solid', session: 'light'},
    /* issue #89: solid-dark under a high sun (see card-demo roster) */
    'style-solid-sun': {city: 'Berlin', lat: 52.52, lon: 13.4,
        local: '2026-07-03T13:05+02:00', condition: 'clear',
        style: 'solid', session: 'dark'},
    'style-accent-dark': {city: 'New York', lat: 40.71, lon: -74.01,
        local: '2027-01-19T10:20-05:00', condition: 'snow',
        style: 'accent', session: 'dark'},
    'style-accent-light': {city: 'New York', lat: 40.71, lon: -74.01,
        local: '2027-01-19T10:20-05:00', condition: 'snow',
        style: 'accent', session: 'light'},
    'berlin-rain-day': {city: 'Berlin', lat: 52.52, lon: 13.4,
        local: '2026-11-03T14:10+01:00', condition: 'rain'},
    'ny-snow-day': {city: 'New York', lat: 40.71, lon: -74.01,
        local: '2027-01-19T10:20-05:00', condition: 'snow'},
    /* advisory scenarios: level 1 (yellow), level 2 (orange), level 3 (red),
     * level null (neutral / Unknown severity, open-ended), and a 5-alert
     * stack exercising all three colour tiers, the 3-row cap (+2 more
     * advisories), and per-day red/orange/yellow tile dots across the
     * 8-day grid. All advisories start collapsed on initial view. */
    'advisory-yellow': {city: 'San Francisco', lat: 37.77, lon: -122.42,
        local: '2026-10-07T18:37-07:00', condition: 'partly',
        alerts: [{
            id: 'urn:nws:sf-flood-1',
            event: 'Coastal Flood Advisory',
            level: 1,
            startsAt: '2026-10-07T14:00',
            endsAt: '2026-10-09T13:00',
            description: 'Minor coastal flooding expected along low-lying bayfront walkways during high tide.',
            instruction: 'Do not drive around barricades or through standing saltwater.',
            areas: ['San Francisco, CA'],
            sender: 'NWS San Francisco CA',
            source: 'NOAA NWS',
        }]},
    'advisory-orange': {city: 'Berlin', lat: 52.52, lon: 13.4,
        local: '2026-11-03T14:10+01:00', condition: 'wind',
        alerts: [{
            id: 'de-dwd-wind-2',
            event: 'Wind gusts warning',
            level: 2,
            startsAt: '2026-11-03T09:00',
            endsAt: '2026-11-04T03:00',
            description: 'Gusts of 85–100 km/h from the southwest, locally storm-force in showers. Loose objects may be blown about; branches can break.',
            instruction: 'Secure loose items outdoors. Take care near trees and scaffolding.',
            areas: ['Berlin'],
            sender: 'DWD',
            source: 'MeteoAlarm',
        }]},
    'advisory-red': {city: 'Tokyo', lat: 35.68, lon: 139.69,
        local: '2026-07-18T21:40+09:00', condition: 'storm',
        alerts: [{
            id: 'jp-jma-storm-3',
            event: 'Severe Thunderstorm Warning',
            level: 3,
            startsAt: '2026-07-18T20:30',
            endsAt: '2026-07-19T02:00',
            description: 'Destructive gusts over 110 km/h, large hail and frequent cloud-to-ground lightning moving east across the metropolitan area.',
            instruction: 'Move indoors immediately and stay away from windows.',
            areas: ['Tokyo'],
            sender: 'JMA',
            source: 'CAP',
        }]},
    'advisory-neutral': {city: 'New York', lat: 40.71, lon: -74.01,
        local: '2027-01-19T10:20-05:00', condition: 'snow',
        alerts: [{
            id: 'urn:nws:ny-statement-0',
            event: 'Frost Advisory',
            level: null,
            startsAt: '2027-01-19T06:00',
            endsAt: null,
            description: 'Sub-freezing temperatures expected across inland valleys.',
            instruction: null,
            areas: ['New York, NY'],
            sender: 'NWS New York NY',
            source: 'NOAA NWS',
        }]},
    'advisory-stack': {city: 'Berlin', lat: 52.52, lon: 13.4,
        local: '2026-11-03T14:10+01:00', condition: 'rain',
        alerts: [
            {
                id: 'stack-red-1',
                event: 'Severe storm warning',
                level: 3,
                startsAt: '2026-11-03T12:00',
                endsAt: '2026-11-03T23:00',
                description: 'Squall line with hurricane-force gusts up to 120 km/h and torrential downpours crossing the region.',
                instruction: 'Avoid outdoor activity and stay clear of trees and power lines.',
                areas: ['Berlin'],
                sender: 'DWD',
                source: 'MeteoAlarm',
            },
            {
                id: 'stack-orange-2',
                event: 'Wind gusts warning',
                level: 2,
                startsAt: '2026-11-04T06:00',
                endsAt: '2026-11-05T03:00',
                description: 'Strong southwest gusts up to 90 km/h in wake of the cold front.',
                instruction: null,
                areas: ['Berlin'],
                sender: 'DWD',
                source: 'MeteoAlarm',
            },
            {
                id: 'stack-yellow-3',
                event: 'Persistent rain advisory',
                level: 1,
                startsAt: '2026-11-06T09:00',
                endsAt: '2026-11-06T18:00',
                description: 'Prolonged rain of 25–35 mm in nine hours.',
                instruction: null,
                areas: ['Berlin'],
                sender: 'DWD',
                source: 'MeteoAlarm',
            },
            {
                id: 'stack-yellow-4',
                event: 'Dense fog advisory',
                level: 1,
                startsAt: '2026-11-07T01:00',
                endsAt: '2026-11-07T10:00',
                description: 'Visibility below 150 m in freezing fog.',
                instruction: null,
                areas: ['Berlin'],
                sender: 'DWD',
                source: 'MeteoAlarm',
            },
            {
                id: 'stack-neutral-5',
                event: 'Frost advisory',
                level: null,
                startsAt: '2026-11-08T00:00',
                endsAt: '2026-11-08T08:00',
                description: 'Ground frost in sheltered spots.',
                instruction: null,
                areas: ['Berlin'],
                sender: 'DWD',
                source: 'MeteoAlarm',
            },
        ]},
    /* hourly pill views: B1 segmented lower-chamber gauge pills (at Now and
     * stepped +3 hours via _nextHourBtn click) and C all-in-one rich pills */
    'hourly-gauge-pills': {city: 'San Francisco', lat: 37.77, lon: -122.42,
        local: '2026-10-07T18:37-07:00', condition: 'partly',
        hourlyView: 'gauge-pills'},
    'hourly-gauge-scrolled': {city: 'San Francisco', lat: 37.77, lon: -122.42,
        local: '2026-10-07T18:37-07:00', condition: 'partly',
        hourlyView: 'gauge-pills', stepNext: true},
    'hourly-rich-pills': {city: 'Berlin', lat: 52.52, lon: 13.4,
        local: '2026-11-03T14:10+01:00', condition: 'rain',
        hourlyView: 'rich-pills'},
    /* air quality scenarios (design-doc.md §4.8): hue-collision regression,
     * solid-light expanded stale OpenAQ drawer, beyond-500 clamped scale +
     * raw-integer sorting, single-open advisory->AQI accordion, Arabic RTL
     * drawer, and German USG wrap. Every observedEpochMs is relative to its
     * fixture clock. */
    'aqi-c3-airnow-stack-s2': {
        city: 'San Francisco', lat: 37.77, lon: -122.42,
        local: '2026-10-07T13:00-07:00', condition: 'clear',
        alerts: [{
            id: 'aqi-stack-s2-heat',
            event: 'Heat Advisory',
            level: 2,
            startsAt: '2026-10-07T11:00',
            endsAt: '2026-10-08T20:00',
            description: 'Hot afternoon temperatures up to 37 C expected across inland bay valleys with limited overnight cooling.',
            instruction: 'Drink plenty of fluids and stay in an air-conditioned room.',
            areas: ['San Francisco, CA'],
            sender: 'NWS San Francisco CA',
            source: 'NOAA NWS',
        }],
        aqi: {
            providerId: 'airnow',
            aqi: 125,
            categoryIndex: 3,
            categoryLabel: 'Unhealthy for Sensitive Groups',
            dominantPollutant: 'PM2.5',
            pollutants: [
                {code: 'PM2.5', label: 'PM2.5', aqi: 125, value: null, unit: null},
                {code: 'O3', label: 'O3', aqi: 44, value: null, unit: null},
            ],
            stationName: 'San Francisco Bay Area',
            distanceKm: null,
            observedAtIso: '2026-10-07T12:00',
            observedEpochMs: Date.parse('2026-10-07T13:00-07:00') - 3600000,
            isStale: false,
            isEstimated: false,
            isPreliminary: true,
            sourceName: 'AirNow',
            upstreamProvider: null,
            licenseName: null,
            sourceUrl: 'https://www.airnow.gov/',
        },
    },
    'aqi-c4-openaq-solid-light-expanded': {
        city: 'Berlin', lat: 52.52, lon: 13.4,
        local: '2026-11-03T14:10+01:00', condition: 'rain',
        style: 'solid', session: 'light',
        expand: 'aqi',
        aqi: {
            providerId: 'openaq',
            aqi: 158,
            categoryIndex: 4,
            categoryLabel: 'Unhealthy',
            dominantPollutant: 'PM2.5',
            pollutants: [
                {code: 'PM2.5', label: 'PM2.5', aqi: 158, value: 65.4, unit: 'µg/m³'},
                {code: 'PM10', label: 'PM10', aqi: 121, value: 196, unit: 'µg/m³'},
                {code: 'O3', label: 'O3', aqi: 45, value: 49, unit: 'ppb'},
            ],
            stationName: 'Berlin-Mitte Alexanderplatz Air Quality Monitoring Station',
            distanceKm: 3.2,
            observedAtIso: '2026-11-03T10:00',
            observedEpochMs: Date.parse('2026-11-03T14:10+01:00') - 4 * 3600000,
            isStale: true,
            isEstimated: true,
            isPreliminary: false,
            sourceName: 'OpenAQ',
            upstreamProvider: 'EEA',
            licenseName: 'CC BY 4.0',
            sourceUrl: 'https://explore.openaq.org/locations/2178',
        },
    },
    'aqi-c6-beyond-500': {
        city: 'San Francisco', lat: 37.77, lon: -122.42,
        local: '2026-10-07T13:00-07:00', condition: 'clear',
        units: 'imperial',
        expand: 'aqi',
        aqi: {
            providerId: 'openaq',
            aqi: 607,
            categoryIndex: 6,
            categoryLabel: 'Hazardous',
            dominantPollutant: 'PM10',
            pollutants: [
                {code: 'PM10', label: 'PM10', aqi: 607, value: 700, unit: 'µg/m³'},
                {code: 'PM2.5', label: 'PM2.5', aqi: 537, value: 344.2, unit: 'µg/m³'},
            ],
            stationName: 'Seattle - 10th & Weller',
            distanceKm: 3.2,
            observedAtIso: '2026-10-07T12:45',
            observedEpochMs: Date.parse('2026-10-07T13:00-07:00') - 15 * 60000,
            isStale: false,
            isEstimated: true,
            isPreliminary: false,
            sourceName: 'OpenAQ',
            upstreamProvider: 'AirNow',
            licenseName: 'US Public Domain',
            sourceUrl: 'https://explore.openaq.org/locations/1004',
        },
    },
    'aqi-accordion-adv-to-aqi': {
        city: 'San Francisco', lat: 37.77, lon: -122.42,
        local: '2026-10-07T13:00-07:00', condition: 'clear',
        expand: 'aqi',
        alerts: [{
            id: 'aqi-acc-adv-1',
            event: 'Coastal Flood Advisory',
            level: 1,
            startsAt: '2026-10-07T10:00',
            endsAt: '2026-10-09T13:00',
            description: 'Minor coastal flooding expected along low-lying bayfront walkways during high tide.',
            instruction: 'Do not drive around barricades or through standing saltwater.',
            areas: ['San Francisco, CA'],
            sender: 'NWS San Francisco CA',
            source: 'NOAA NWS',
        }],
        aqi: {
            providerId: 'airnow',
            aqi: 76,
            categoryIndex: 2,
            categoryLabel: 'Moderate',
            dominantPollutant: 'PM2.5',
            pollutants: [
                {code: 'PM2.5', label: 'PM2.5', aqi: 76, value: null, unit: null},
                {code: 'O3', label: 'O3', aqi: 42, value: null, unit: null},
            ],
            stationName: 'San Francisco Bay Area',
            distanceKm: null,
            observedAtIso: '2026-10-07T12:00',
            observedEpochMs: Date.parse('2026-10-07T13:00-07:00') - 3600000,
            isStale: false,
            isEstimated: false,
            isPreliminary: true,
            sourceName: 'AirNow',
            upstreamProvider: null,
            licenseName: null,
            sourceUrl: 'https://www.airnow.gov/',
        },
    },
    'aqi-rtl-ar': {
        city: 'San Francisco', lat: 37.77, lon: -122.42,
        local: '2026-10-07T13:00-07:00', condition: 'clear',
        lang: 'ar',
        expand: 'aqi',
        aqi: {
            providerId: 'openaq',
            aqi: 125,
            categoryIndex: 3,
            categoryLabel: 'Unhealthy for Sensitive Groups',
            dominantPollutant: 'PM2.5',
            pollutants: [
                {code: 'PM2.5', label: 'PM2.5', aqi: 125, value: 45.2, unit: 'µg/m³'},
                {code: 'O3', label: 'O3', aqi: 48, value: 52, unit: 'ppb'},
            ],
            stationName: 'San Francisco - Arkansas St',
            distanceKm: 2.4,
            observedAtIso: '2026-10-07T12:30',
            observedEpochMs: Date.parse('2026-10-07T13:00-07:00') - 30 * 60000,
            isStale: false,
            isEstimated: true,
            isPreliminary: false,
            sourceName: 'OpenAQ',
            upstreamProvider: 'AirNow',
            licenseName: 'US Public Domain',
            sourceUrl: 'https://explore.openaq.org/locations/2178',
        },
    },
    'aqi-de-usg-wrap': {
        city: 'Berlin', lat: 52.52, lon: 13.4,
        local: '2026-11-03T14:10+01:00', condition: 'rain',
        lang: 'de',
        aqi: {
            providerId: 'openaq',
            aqi: 125,
            categoryIndex: 3,
            categoryLabel: 'Unhealthy for Sensitive Groups',
            dominantPollutant: 'PM2.5',
            pollutants: [
                {code: 'PM2.5', label: 'PM2.5', aqi: 125, value: 45.2, unit: 'µg/m³'},
                {code: 'O3', label: 'O3', aqi: 48, value: 52, unit: 'ppb'},
            ],
            stationName: 'Berlin-Mitte',
            distanceKm: 1.8,
            observedAtIso: '2026-11-03T13:30',
            observedEpochMs: Date.parse('2026-11-03T14:10+01:00') - 40 * 60000,
            isStale: false,
            isEstimated: true,
            isPreliminary: false,
            sourceName: 'OpenAQ',
            upstreamProvider: 'EEA',
            licenseName: 'CC BY 4.0',
            sourceUrl: 'https://explore.openaq.org/locations/2178',
        },
    },
};

/* card-demo's buildData, ported verbatim (consumes the pinned LCG) */
function buildData(weather, condition, lat, lon, ms) {
    const {sunGeometry} = weather;
    const baseTemp = {clear: 19, partly: 17, cloud: 14, rain: 11, storm: 16,
        snow: -3, sleet: 0, fog: 9, wind: 12, hail: 14, drizzle: 12,
        showers: 13, freezing: 1, grains: -2, snowshowers: -1}[condition] ?? 15;
    const code = WMO[condition] ?? 0;
    const hours = [], temps = [], precip = [], winds = [];
    for (let h = 0; h < 24; h++) {
        const when = ms + h * 3600000;
        const alt = sunGeometry(lat, lon, when).altitude;
        const diurnal = Math.max(-0.5, Math.min(1, Math.sin((alt + 5) / 95 * Math.PI / 2)));
        hours.push(when);
        temps.push(+(baseTemp + 5.5 * diurnal - 2.5 + Math.random() * 1.6 - 0.8).toFixed(1));
        const wet = ['rain', 'storm', 'sleet', 'hail', 'drizzle',
            'showers', 'freezing'].includes(condition);
        const coldwet = ['snow', 'grains', 'snowshowers'].includes(condition);
        precip.push(wet ? 35 + Math.round(Math.random() * 50)
            : coldwet ? 30 + Math.round(Math.random() * 40)
            : Math.round(Math.random() * (condition === 'cloud' ? 20 : 8)));
        winds.push(condition === 'wind' ? 30 + Math.round(Math.random() * 18)
            : condition === 'storm' || condition === 'hail' ? 15 + Math.round(Math.random() * 20)
            : 3 + Math.round(Math.random() * 12));
    }
    const daily = [];
    for (let d = 0; d < 8; d++) {
        const wig = Math.random() * 4 - 2;
        const codes = {clear: [0, 1, 2], partly: [2, 3, 1], cloud: [3, 45, 2],
            rain: [61, 63, 65, 80], storm: [95, 80, 61], snow: [71, 73, 75, 85],
            sleet: [57, 61, 3], fog: [45, 48, 3], wind: [1, 2, 3],
            hail: [96, 99, 95], drizzle: [51, 55, 53], showers: [80, 81, 82],
            freezing: [56, 66, 67], grains: [77, 75, 71],
            snowshowers: [85, 86, 73], unknown: [42, 0, 3]}[condition] ?? [0];
        daily.push({ms: ms + d * 86400000, code: d === 0 ? code : codes[d % codes.length],
            tmax: +(baseTemp + 4 + wig).toFixed(1), tmin: +(baseTemp - 4 - wig).toFixed(1)});
    }
    return {hours, temps, precip, winds, daily, code, baseTemp};
}

/* fixture-local wall clock helpers (machine TZ must not leak) */
function wallClock(iso) {
    const m = iso.match(/([+-])(\d{2}):(\d{2})$/);
    if (!m)
        return 0;
    return (m[1] === '-' ? -1 : 1) * (+m[2] * 60 + +m[3]) * 60000;
}

function stamp(ms, wall) {
    const p = n => String(n).padStart(2, '0');
    const d = new Date(ms + wall);
    return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`
        + `T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

/* the state weather.js produces -- the panel's whole world */
export function buildState(weather, moon, fx) {
    const ms = fx.ms ?? Date.parse(fx.local);
    const wall = fx.tzMin !== undefined ? fx.tzMin * 60000 : wallClock(fx.local);
    // fixtures born from sun/moon math carry millisecond instants, not
    // wall strings: synthesise the ISO the panel's city clock parses
    // (second precision -- the clock only ever shows HH:MM)
    const iso = fx.local ?? (() => {
        const t = Math.floor(ms);
        const a = Math.abs(Math.round(wall / 60000));
        return `${stamp(t, wall)}:${String(Math.floor((t % 60000) / 1000)).padStart(2, '0')}`
            + `${wall >= 0 ? '+' : '-'}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
    })();
    const data = buildData(weather, fx.condition, fx.lat, fx.lon, ms);
    const {sunGeometry, sceneFor} = weather;
    const isDay = sunGeometry(fx.lat, fx.lon, ms).altitude > 0;
    const {phase} = moon.moonPhase(new Date(ms));
    return {
        current: {temp: data.temps[0], code: data.code, isDay},
        hourly: {
            time: data.hours.map(h => `${stamp(h, wall).slice(0, 13)}:00`),
            temp: data.temps,
            precipProb: data.precip,
            wind: data.winds,
            code: data.hours.map(() => data.code),
        },
        daily: data.daily.map(d => ({date: stamp(d.ms, wall).slice(0, 10),
            code: d.code, tmax: d.tmax, tmin: d.tmin})),
        currentIso: iso,
        units: fx.units ?? 'metric',
        effective: fx.condition === 'wind'
            ? {...sceneFor(data.code, isDay), scene: 'wind'}
            : sceneFor(data.code, isDay),
        dark: fx.session !== 'light',
        updated: null,
        phase,
        latitude: fx.lat,
        longitude: fx.lon,
        alerts: fx.alerts ?? [],
    };
}

/* GNOME 50's St-18 exposes stylesheets as theme properties; the old
 * add_stylesheet_from_file API is gone. Try every reachable door and
 * report which one opened -- the first real-shell run answers this. */
export async function loadCss(cssPath, extraCss) {
    const St = (await import('gi://St')).default;
    const theme = St.ThemeContext.get_for_stage(global.stage).get_theme();
    const cssBytes = Gio.File.new_for_path(cssPath).load_contents(null)[1];
    let cssFile = cssPath;
    if (extraCss) {
        // append harness-only rules (the accent stand-in ground) to a
        // temp copy: production CSS stays untouched
        cssFile = '/tmp/opencode/wg-probe.css';
        GLib.file_set_contents(cssFile,
            new TextDecoder().decode(cssBytes) + '\n' + extraCss);
    }
    const attempts = [`current-stylesheet: ${typeof theme.application_stylesheet}`];
    const tryIt = (name, fn) => {
        try {
            fn();
            attempts.push(`${name}: ok`);
            return true;
        } catch (e) {
            attempts.push(`${name}: ${e.message}`);
            return false;
        }
    };
    return {
        // measured facts: load_stylesheet(Gio.File) is the classic door
        // and works on St-18; application-stylesheet is a GFile-typed
        // property (replacement, not append -- kept as fallback)
        ok: tryIt('load_stylesheet(file)', () => {
            theme.load_stylesheet(Gio.File.new_for_path(cssFile));
        }) || tryIt('application-stylesheet(GFile)', () => {
            theme.application_stylesheet = Gio.File.new_for_path(cssFile);
        }),
        attempts,
    };
}

const wait = ms => new Promise(r => GLib.timeout_add(GLib.PRIORITY_LOW, ms,
    () => (r(), GLib.SOURCE_REMOVE)));

/**
 * Render one fixture card on the stage and capture it.
 * captureRegion(rect) must return {result, bytes} for the given
 * stage-coordinate rect (provided by the probe's GI capture core).
 */
/**
 * Render fixture cards on the stage, one boot for all of them.
 * Determinism is pinned PER CARD (clock + LCG reset before each state
 * is built): the blessed shell goldens are their own truth, so a bless
 * must not depend on which slugs were rendered before it or in what
 * order -- each slug's pixels are a pure function of its fixture.
 * The per-card pin IS that guarantee; slug lists may be sliced freely.
 * Each card is destroyed before the next; captureRegion(rect, pngPath)
 * saves it (the probe's GI capture core).
 */
export async function renderCards(slugs, cssPath, pngFor, captureRegion) {
    const weather = await import('./weather.js');
    const moon = await import('./moon.js');
    const REG = allFixtures(weather, moon);   // pure math: no stream use
    if (slugs.length === 1 && slugs[0] === 'all')
        slugs = Object.keys(REG);             // registry order is stable
    for (const slug of slugs)
        if (!REG[slug])
            throw new Error(`unknown fixture '${slug}' (registry has `
                + `${Object.keys(REG).length} slugs)`);

    // the harness ground: an OPAQUE wrapper fills the card's rect, so
    // the rounded-corner cutouts show a constant, not shell chrome --
    // the topbar and the time-keyed background gradient both drift
    // between boots and were bleeding into the corners (sf-sunset's
    // golden-hour pixels sat right at a delta-8 rounding boundary and
    // flipped between two states). Accent cards swap the ground colour
    // via their per-slug class: the stand-in for the theme popup ground
    // the canvas lab used, and CSS order guarantees the override.
    const css = await loadCss(cssPath, ['.wg-probe-host { background-color: #161616; }']
        .concat(slugs.map(slug => REG[slug].style === 'accent'
            ? `.wg-probe-ground-${slug.replace(/[^a-z0-9_-]/g, '-')} { background-color: ${REG[slug].session !== 'light'
                ? '#2f2f30' /* [0.185,0.185,0.19] */ : '#f5f5f7'}; }`
            : '')).filter(Boolean).join('\n'));

    const {ForecastPanel} = await import('./menu.js');
    const St = (await import('gi://St')).default;
    const Clutter = (await import('gi://Clutter')).default;

    const cards = {};
    for (const slug of slugs) {
        const fx = REG[slug];
        if (!Number.isFinite(fx.ms ?? Date.parse(fx.local)))
            throw new Error(`fixture '${slug}' has a non-finite instant`);
        // determinism pinned FRESH per card
        const ms = Math.floor(fx.ms ?? Date.parse(fx.local));
        Date.now = () => ms;
        let s = 1337 >>> 0;
        Math.random = () => {
            s = (s * 1664525 + 1013904223) >>> 0;
            return s / 4294967296;
        };
        const steps = {};
        globalThis.__wgPoDict = fx.lang ? loadPoDict(fx.lang) : null;
        const setTreeDir = (actor, dir) => {
            actor.set_text_direction(dir);
            for (const ch of actor.get_children())
                setTreeDir(ch, dir);
        };
        const panel = new ForecastPanel({animate: false});
        panel.setPlaceName(fx.city);
        // canvas default is animated (a frozen STATIC_TIME frame with
        // animate:false: _time seeded once from the PINNED stream, and
        // the ticker never starts) -- the default here must match
        panel.setStyle(fx.style ?? 'animated');
        panel.setDark(fx.session !== 'light');
        panel.setAccent([0.208, 0.518, 0.894]);   // #3584e4, as the extension does
        panel.setCondPos('bottom');
        panel.setHourFormat(false);
        panel.setHourlyView(fx.hourlyView ?? 'chart');
        // the SHIPPED default: extension.js calls setEmboss(get_boolean(
        // 'text-emboss')) and text-emboss defaults false -> .aw-flat kills
        // the inherited .aw-content text-shadow. A settings-free harness
        // left the class default (_emboss=true) in place and every golden
        // was blessed wearing a preference that is OFF by default -- the
        // phantom "emboss on black text" that ships nothing.
        panel.setEmboss(false);
        const host = new St.Widget({
            style_class: ['wg-probe-host',
                fx.style === 'accent'
                    ? `wg-probe-ground-${slug.replace(/[^a-z0-9_-]/g, '-')}` : null]
                .filter(Boolean).join(' '),
            layout_manager: new Clutter.BinLayout(),
        });
        host.add_child(panel.actor);
        Main.uiGroup.add_child(host);
        host.set_position(100, 120);   // clear of the topbar's shadow edge
        panel.render(buildState(weather, moon, fx));
        if (fx.aqi)
            panel.setAqi(fx.aqi);
        if (fx.hourlyView && fx.hourlyView !== 'chart') {
            if (panel._prevHourBtn.visible || !panel._nextHourBtn.visible)
                throw new Error(`${slug}: at Now, _prevHourBtn must be hidden and _nextHourBtn visible`);
            if (fx.stepNext) {
                panel._nextHourBtn.emit('clicked', 1);
                if (!panel._prevHourBtn.visible || !panel._nextHourBtn.visible || panel._pillScroll <= 0)
                    throw new Error(`${slug}: clicking _nextHourBtn did not advance scroll and reveal _prevHourBtn`);
            }
        }
        if (fx.lang && RTL_LANGS.has(fx.lang))
            setTreeDir(panel.actor, Clutter.TextDirection.RTL);
        if (panel._alertRows.length > 0) {
            // Prove all advisories start collapsed and clicking .aw-adv-head
            // cleanly expands and re-collapses the row.
            const first = panel._alertRows[0];
            const [, body] = first.actor.get_children();
            if (body.visible)
                throw new Error(`${slug}: advisory started expanded; all must start collapsed`);
            first.head.emit('clicked', 1);
            if (!body.visible)
                throw new Error(`${slug}: clicking .aw-adv-head did not expand advisory`);
            first.head.emit('clicked', 1);
            if (body.visible)
                throw new Error(`${slug}: clicking .aw-adv-head did not collapse advisory`);
            if (panel._alertRows.length >= 2) {
                // Single-open accordion: opening the second row must close the first.
                const second = panel._alertRows[1];
                const [, secondBody] = second.actor.get_children();
                if (secondBody.visible)
                    throw new Error(`${slug}: second advisory started expanded`);
                first.head.emit('clicked', 1);
                if (!body.visible || secondBody.visible)
                    throw new Error(`${slug}: opening first advisory left wrong accordion state`);
                second.head.emit('clicked', 1);
                if (body.visible || !secondBody.visible)
                    throw new Error(`${slug}: opening second advisory did not close the first`);
                if (first.arrow.icon_name !== 'pan-down-symbolic' ||
                    second.arrow.icon_name !== 'pan-up-symbolic')
                    throw new Error(`${slug}: accordion did not update chevrons on switch`);
                second.head.emit('clicked', 1);
                if (secondBody.visible || panel._expandedKey !== null)
                    throw new Error(`${slug}: collapsing second advisory did not clear accordion`);
            }
        }
        if (fx.aqi) {
            if (!panel._aqiBox.visible || !panel._alertsBox.visible)
                throw new Error(`${slug}: AQI row must be visible on day 0`);
            if (panel._aqiBody.visible || panel._expandedKey !== null)
                throw new Error(`${slug}: AQI row started expanded; must start collapsed`);
            if (panel._aqiArrow.icon_name !== 'pan-down-symbolic')
                throw new Error(`${slug}: collapsed AQI chevron must be pan-down-symbolic`);
            const collapsedName = panel._aqiHead.get_accessible_name();
            panel._aqiHead.emit('clicked', 1);
            if (!panel._aqiBody.visible || panel._expandedKey !== 'aqi' ||
                panel._aqiArrow.icon_name !== 'pan-up-symbolic')
                throw new Error(`${slug}: clicking .aw-aqi-head did not expand AQI drawer`);
            const expandedName = panel._aqiHead.get_accessible_name();
            if (expandedName === collapsedName)
                throw new Error(`${slug}: expanding AQI drawer did not update accessible name`);
            panel._aqiHead.emit('clicked', 1);
            if (panel._aqiBody.visible || panel._expandedKey !== null ||
                panel._aqiArrow.icon_name !== 'pan-down-symbolic')
                throw new Error(`${slug}: second click on .aw-aqi-head did not collapse AQI drawer`);
            if (panel._alertRows.length > 0) {
                const first = panel._alertRows[0];
                first.head.emit('clicked', 1);
                if (!first.body.visible || panel._aqiBody.visible)
                    throw new Error(`${slug}: opening advisory before AQI failed`);
                panel._aqiHead.emit('clicked', 1);
                if (first.body.visible || !panel._aqiBody.visible || panel._expandedKey !== 'aqi')
                    throw new Error(`${slug}: opening AQI did not close open advisory`);
                if (first.arrow.icon_name !== 'pan-down-symbolic' ||
                    panel._aqiArrow.icon_name !== 'pan-up-symbolic')
                    throw new Error(`${slug}: accordion did not update chevrons on adv->aqi switch`);
                panel._aqiHead.emit('clicked', 1);
                if (panel._aqiBody.visible || panel._expandedKey !== null)
                    throw new Error(`${slug}: collapsing AQI after accordion check failed`);
            }
            // Day 1 hides _aqiBox while keeping 'aqi' in _expandedKey; day 0 restores it.
            panel._aqiHead.emit('clicked', 1);
            if (!panel._aqiBody.visible || panel._expandedKey !== 'aqi')
                throw new Error(`${slug}: failed to open AQI before day-switch check`);
            panel._dayButtons[1].emit('clicked', 1);
            if (panel._aqiBox.visible)
                throw new Error(`${slug}: selecting day 1 did not hide _aqiBox`);
            if (panel._expandedKey !== 'aqi')
                throw new Error(`${slug}: selecting day 1 must preserve _expandedKey === 'aqi'`);
            panel._dayButtons[0].emit('clicked', 1);
            if (!panel._aqiBox.visible || !panel._aqiBody.visible || panel._expandedKey !== 'aqi')
                throw new Error(`${slug}: returning to day 0 did not restore open AQI drawer`);
            panel._aqiHead.emit('clicked', 1);
            if (panel._aqiBody.visible || panel._expandedKey !== null)
                throw new Error(`${slug}: failed to re-collapse AQI after day-switch check`);

            if (fx.expand === 'aqi') {
                if (slug === 'aqi-accordion-adv-to-aqi' && panel._alertRows.length > 0) {
                    const first = panel._alertRows[0];
                    first.head.emit('clicked', 1);
                    if (!first.body.visible)
                        throw new Error(`${slug}: advisory failed to open before AQI click`);
                    panel._aqiHead.emit('clicked', 1);
                    if (first.body.visible || !panel._aqiBody.visible)
                        throw new Error(`${slug}: clicking AQI head did not close advisory`);
                } else {
                    panel._aqiHead.emit('clicked', 1);
                    if (!panel._aqiBody.visible)
                        throw new Error(`${slug}: expand 'aqi' failed to open drawer`);
                }
            } else if (fx.expand) {
                const targetRow = panel._alertRows.find(r => r.alert.id === fx.expand);
                if (!targetRow)
                    throw new Error(`${slug}: expand target '${fx.expand}' not found`);
                targetRow.head.emit('clicked', 1);
                if (!targetRow.body.visible)
                    throw new Error(`${slug}: expand '${fx.expand}' failed to open advisory`);
            }
        }
        steps.rendered = true;

        await wait(400);        // one layout + several paint cycles
        if (fx.aqi) {
            const [sx, sy] = panel._aqiBox.get_transformed_position();
            const [sw, sh] = panel._aqiBox.get_transformed_size();
            const records = [];
            const walk = actor => {
                if (!actor.visible)
                    return;
                const [ax, ay] = actor.get_transformed_position();
                const [aw, ah] = actor.get_transformed_size();
                if (ax < sx - 1 || ay < sy - 1 ||
                    ax + aw > sx + sw + 1 || ay + ah > sy + sh + 1) {
                    throw new Error(
                        `${slug}: AQI child '${actor.style_class ?? actor.constructor.name}' ` +
                        `overflows slab [${Math.round(ax)},${Math.round(ay)},${Math.round(aw)},${Math.round(ah)}] ` +
                        `outside [${Math.round(sx)},${Math.round(sy)},${Math.round(sw)},${Math.round(sh)}]`);
                }
                const cls = actor.style_class ?? '';
                if (/\baw-aqi/.test(cls)) {
                    const rec = {
                        styleClass: cls,
                        box: [Math.round(ax - sx), Math.round(ay - sy),
                            Math.round(aw), Math.round(ah)],
                        accessibleName: actor.get_accessible_name() ?? null,
                    };
                    if (actor.clutter_text) {
                        const layout = actor.clutter_text.get_layout();
                        rec.text = actor.get_text();
                        rec.ellipsized = layout ? layout.is_ellipsized() : false;
                        rec.lines = layout ? layout.get_line_count() : 0;
                        const a11y = actor.get_accessible ? actor.get_accessible() : null;
                        const desc = a11y ? a11y.accessible_description : null;
                        if (desc)
                            rec.accessibleDescription = desc;
                        if (rec.ellipsized && !/\baw-aqi-place\b/.test(cls)) {
                            throw new Error(
                                `${slug}: non-place AQI label '${cls}' ellipsized: "${rec.text}"`);
                        }
                    }
                    records.push(rec);
                }
                for (const ch of actor.get_children())
                    walk(ch);
            };
            walk(panel._aqiBox);
            steps.aqi = {
                slabRect: [Math.round(sx), Math.round(sy), Math.round(sw), Math.round(sh)],
                expanded: panel._aqiBody.visible,
                actors: records,
            };
        }
        const [x, y] = host.get_transformed_position();
        const [w, h] = host.get_transformed_size();
        // virtual monitors are scale-1; St widgets may not expose
        // get_scale_factor at all -- treat absence as 1.
        const scale = host.get_scale_factor?.() ?? 1;
        const rect = [Math.round(x * scale), Math.round(y * scale),
            Math.round(w * scale), Math.round(h * scale)];
        steps.cardRect = rect;

        const cap = await captureRegion(rect, pngFor(slug));
        steps.capture = cap.result;
        steps.bytes = cap.bytes ?? null;

        if (panel._alertRows.length >= 2 && panel._alertsMore.visible) {
            // Clicking '+N more' must reveal hidden rows without changing _expandedKey.
            const first = panel._alertRows[0];
            first.head.emit('clicked', 1);
            const openKey = panel._expandedKey;
            panel._alertsMore.emit('clicked', 1);
            if (panel._expandedKey !== openKey || !first.body.visible)
                throw new Error(`${slug}: clicking +N more changed _expandedKey`);
            if (panel._alertsMore.visible)
                throw new Error(`${slug}: clicking +N more did not reveal remaining advisories`);
        }

        panel.destroy();
        host.destroy();         // BinLayout owns panel.actor; one destroy
        globalThis.__wgPoDict = null;
        cards[slug] = steps;
    }
    return {css: css.attempts, cards};
}
