// t1-citypage.js — Live-GTK4 T1 suite & REGRESSION LOCK for app/src/citypage.js
// (design-doc.md §§4.2–4.5, 4.10, 5, 7.3):
// - REGRESSION LOCK: resize 1440 -> 760 over a bright sky increments rejudgeCount <= 200 ms
// - MET Norway & NOAA NWS fixtures show em dashes exactly where CAPABILITIES says null
// - Null weather code -> "Unknown"; null feels -> "Feels like" omitted
// - Solar arc and 32 px Moon tiles exist, are non-targeting, and paint non-empty buffers
// - Advisories cap at 3 with ngettext overflow button; expired alert leaves no day-tile dot
// - Attribution footer text & URI for all 5 attributionIds
// - Stale banner keeps ready data interactive and stale-retry emits request-refresh
// - Cold loading (Adw.Spinner, 0 Gtk.Spinner) & cold error -> Try Again emits request-refresh
// - City-local clock & date match fixture IANA zone under any host TZ (including TZ=Asia/Tokyo)
// - Backdrop classes (sky-on / sky-solid / neither), skyView() floor/floorScene/scrim,
//   layout-changed columns, windyThresholdKmh, minimum width <= 360, unmap timer cleanup

import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import Adw from 'gi://Adw?version=1';
import Pango from 'gi://Pango?version=1.0';
import GdkPixbuf from 'gi://GdkPixbuf?version=2.0';
import { section, check, finish } from './lib/harness.js';
import { runUiTest, screenshotWidget } from './lib/ui-driver.js';
import { CityPage } from '../src/citypage.js';
import { HourlyZone } from '../src/hourlyzone.js';
import { MY_LOCATION_ID, IPINFO_API, REVERSE_GEOCODE_API } from '../src/location.js';
import { CACHE_VERSION } from '../src/cache.js';
import {
    ATTRIBUTION, ATTRIBUTION_IDS, CAPABILITIES, ProviderError,
} from '../src/providers/contract.js';
import { metNorwayAdapter } from '../src/providers/met-norway.js';
import { noaaNwsAdapter } from '../src/providers/noaa-nws.js';
import { cityWallMs, cityNowIso, daySlice } from '../src/timezone.js';
import { fmtClock, fmtDayStamp } from '../src/format.js';

const HERE = GLib.filename_from_uri(import.meta.url)[0].replace(/[^/]+$/, '');
const PROV_FIX = `${HERE}fixtures/providers`;
const DEF_FIX = `${HERE}fixtures/default`;

function readJson(absPath) {
    const [ok, bytes] = GLib.file_get_contents(absPath);
    if (!ok) throw new Error(`Cannot read fixture: ${absPath}`);
    return JSON.parse(new TextDecoder().decode(bytes));
}

const MANIFEST = readJson(`${PROV_FIX}/MANIFEST.json`);
const PINNED_MS = MANIFEST.pinnedNowMs; // 2026-11-28T09:10:37Z

/** Assert that a PNG captured from a widget contains real drawn pixels (non-uniform). */
function pngHasNonEmptyDrawing(pngPath) {
    if (!GLib.file_test(pngPath, GLib.FileTest.EXISTS))
        return { ok: false, reason: 'missing file' };
    const pb = GdkPixbuf.Pixbuf.new_from_file(pngPath);
    const w = pb.get_width();
    const h = pb.get_height();
    const pixels = pb.get_pixels();
    const nChan = pb.get_n_channels();
    const hasAlpha = pb.get_has_alpha();
    const stride = pb.get_rowstride();
    let nonZeroAlpha = 0;
    const sampleSet = new Set();
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const off = y * stride + x * nChan;
            const r = pixels[off];
            const g = pixels[off + 1];
            const b = pixels[off + 2];
            const a = hasAlpha ? pixels[off + 3] : 255;
            if (a > 0) nonZeroAlpha++;
            if (sampleSet.size < 8)
                sampleSet.add(`${r >> 4},${g >> 4},${b >> 4},${a >> 4}`);
        }
    }
    return {
        ok: w > 0 && h > 0 && nonZeroAlpha > 0 && sampleSet.size > 1,
        width: w,
        height: h,
        nonZeroAlpha,
        distinctBuckets: sampleSet.size,
    };
}

/** Collect stat-tile values keyed by their uppercase/original title label inside `container`. */
function readStatTiles(container, ctx) {
    const map = new Map();
    const tiles = ctx.findWidgets(w =>
        w instanceof Gtk.Box && w.get_css_classes().includes('stat-tile'), container);
    for (const tile of tiles) {
        const titleW = ctx.findFirst(w =>
            w instanceof Gtk.Label && w.get_css_classes().includes('stat-title'), tile);
        const valW = ctx.findFirst(w =>
            w instanceof Gtk.Label && w.get_css_classes().includes('stat-value'), tile);
        if (titleW && valW)
            map.set(titleW.label, { box: tile, value: valW.label, valueLbl: valW });
    }
    return map;
}

const CITIES = [
    {
        id: 'city-ktm',
        name: 'Kathmandu',
        admin1: 'Bagmati',
        country: 'Nepal',
        countryCode: 'NP',
        latitude: 27.7172,
        longitude: 85.324,
        timezone: 'Asia/Kathmandu',
    },
    {
        id: 'city-sf',
        name: 'San Francisco',
        admin1: 'California',
        country: 'United States',
        countryCode: 'US',
        latitude: 37.7749,
        longitude: -122.4194,
        timezone: 'America/Los_Angeles',
    },
    {
        id: 'city-cold',
        name: 'Reykjavik',
        admin1: 'Capital Region',
        country: 'Iceland',
        countryCode: 'IS',
        latitude: 64.1466,
        longitude: -21.9426,
        timezone: 'Atlantic/Reykjavik',
    },
];

// Build fixture routes: Kathmandu & SF succeed (Kathmandu bright clear day),
// Reykjavik fails so it enters the cold error state cleanly.
const ktmRaw = readJson(`${PROV_FIX}/open-meteo/best_match-kathmandu.json`);
ktmRaw.current.weather_code = 0;
ktmRaw.current.is_day = 1;
ktmRaw.current.wind_speed_10m = 10;

const routes = [
    {
        match: url => url.includes('api.open-meteo.com/v1/forecast') && url.includes('latitude=27.7172'),
        json: ktmRaw,
    },
    {
        match: url => url.includes('api.open-meteo.com/v1/forecast') && url.includes('latitude=37.7749'),
        file: `${PROV_FIX}/open-meteo/best_match-san-francisco.json`,
    },
    {
        match: url => url.includes('api.open-meteo.com/v1/forecast') && url.includes('latitude=64.1466'),
        status: 503,
        body: 'service unavailable',
    },
    { match: 'api.weather.gov/alerts/active', file: `${DEF_FIX}/alerts-nws-empty.json` },
    { match: 'api.met.no/weatherapi/metalerts', file: `${DEF_FIX}/alerts-met-empty.json` },
    { match: 'geo.weather.gc.ca/geomet', file: `${DEF_FIX}/alerts-eccc-empty.json` },
    { match: 'feeds.meteoalarm.org/feeds/meteoalarm-legacy-atom-', file: `${DEF_FIX}/alerts-meteoalarm-empty.xml` },
];

section('T1 CityPage: resize lock, capabilities, astro, alerts, footer, states, TZ');

const result = runUiTest({
    nowMs: PINNED_MS,
    routes,
    config: {
        version: 2,
        cities: CITIES,
        activeCityId: 'city-ktm',
        backdropStyle: 'animated',
        animateSky: false,
        animateIcons: false,
        units: 'metric',
        hourFormat: '24h',
    },
    scenario: async ctx => {
        const { window, bus, clock } = ctx;

        await ctx.waitForMapped();
        await ctx.waitForForecasts();
        await ctx.waitFrames(3);

        const pages = ctx.findWidgets(w => w instanceof CityPage);
        const ktmPage = pages.find(p => p.city.id === 'city-ktm');
        const sfPage = pages.find(p => p.city.id === 'city-sf');
        const coldPage = pages.find(p => p.city.id === 'city-cold');
        check('CityPage instances built for configured cities',
            Boolean(ktmPage) && Boolean(sfPage) && Boolean(coldPage),
            `pages=${pages.length}`);

        // ---- 1. Spinners: Adw.Spinner only, zero Gtk.Spinner ---------------
        const gtkSpinners = ctx.findWidgets(w => w instanceof Gtk.Spinner, ktmPage);
        const adwSpinners = ctx.findWidgets(w => w instanceof Adw.Spinner, ktmPage);
        check('CityPage uses Adw.Spinner and zero Gtk.Spinner',
            gtkSpinners.length === 0 && adwSpinners.length >= 2,
            `gtk=${gtkSpinners.length} adw=${adwSpinners.length}`);

        // ---- 2. Clock matches fixture zone under foreign TZ + Updated stamp -
        const ktmData = bus.forecasts.getState('city-ktm').data;
        const sfData = bus.forecasts.getState('city-sf').data;
        const ktmClockLbl = ctx.findFirst(w => w.get_css_classes().includes('hero-clock'), ktmPage);
        const ktmDateLbl = ctx.findFirst(w => w.get_css_classes().includes('hero-date'), ktmPage);
        const ktmUpdatedLbl = ctx.findFirst(w => w.get_css_classes().includes('hero-updated'), ktmPage);
        const expectedKtmClock = fmtClock(cityWallMs(ktmData.tz, PINNED_MS), false);
        const expectedKtmDate = fmtDayStamp(cityWallMs(ktmData.tz, PINNED_MS));
        check('Kathmandu (+05:45) clock & date match IANA zone regardless of host TZ',
            ktmClockLbl?.label === expectedKtmClock
            && ktmClockLbl?.label === '14:55'
            && ktmDateLbl?.label === expectedKtmDate,
            `got=${ktmClockLbl?.label} / ${ktmDateLbl?.label} expected=${expectedKtmClock} / ${expectedKtmDate} TZ=${GLib.getenv('TZ')}`);
        check('hero Updated age stamp populated on frame 1',
            Boolean(ktmUpdatedLbl?.label) && ktmUpdatedLbl.label.startsWith('Updated '),
            `label=${JSON.stringify(ktmUpdatedLbl?.label)}`);

        const sfClockLbl = ctx.findFirst(w => w.get_css_classes().includes('hero-clock'), sfPage);
        const sfDateLbl = ctx.findFirst(w => w.get_css_classes().includes('hero-date'), sfPage);
        const expectedSfClock = fmtClock(cityWallMs(sfData.tz, PINNED_MS), false);
        const expectedSfDate = fmtDayStamp(cityWallMs(sfData.tz, PINNED_MS));
        check('San Francisco (-08:00) clock & date match IANA zone regardless of host TZ',
            sfClockLbl?.label === expectedSfClock
            && sfClockLbl?.label === '01:10'
            && sfDateLbl?.label === expectedSfDate,
            `got=${sfClockLbl?.label} / ${sfDateLbl?.label} expected=${expectedSfClock} / ${expectedSfDate}`);

        // ---- 3. REGRESSION LOCK: resize 1440 -> 760 over bright sky --------
        await ctx.resize(1440, 820, { settleMs: 180 });
        await ctx.waitMs(150);
        const countBefore = ktmPage.rejudgeCount;
        check('bright daytime Kathmandu sky is active before resize lock',
            countBefore > 0 && ktmPage.skyView().scene === 'sun' && ktmPage.skyView().night === false,
            `count=${countBefore} view=${JSON.stringify(ktmPage.skyView())}`);

        const tResizeStart = GLib.get_monotonic_time();
        window.set_default_size(760, 820);
        let incremented = false;
        let elapsedMs = 0;
        while (true) {
            elapsedMs = (GLib.get_monotonic_time() - tResizeStart) / 1000;
            if (ktmPage.rejudgeCount > countBefore) {
                incremented = true;
                break;
            }
            if (elapsedMs >= 200) break;
            await ctx.waitMs(10);
        }
        check('REGRESSION LOCK: resize 1440 -> 760 over bright sky increments rejudgeCount within 200 ms',
            incremented && elapsedMs <= 200,
            `before=${countBefore} after=${ktmPage.rejudgeCount} elapsedMs=${elapsedMs.toFixed(1)}`);

        await ctx.resize(1160, 820, { settleMs: 120 });

        // ---- 4. Arc and Moon tiles exist and paint non-empty buffers -------
        const detailsToggle = ctx.findFirst(w => w.get_css_classes().includes('details-toggle'), ktmPage);
        const solarArea = ctx.findFirst(w => w.get_css_classes().includes('solar-arc'), ktmPage);
        const moonArea = ctx.findFirst(w => w.get_css_classes().includes('moon-glyph'), ktmPage);
        check('solar-arc and moon-glyph DrawingAreas exist and never take pointer targets',
            solarArea instanceof Gtk.DrawingArea
            && moonArea instanceof Gtk.DrawingArea
            && !solarArea.get_can_target()
            && !moonArea.get_can_target()
            && moonArea.get_content_width() === 32
            && moonArea.get_content_height() === 32);

        // Ensure both tiles are visible & mapped for snapshotting
        if (!solarArea.get_mapped() || !moonArea.get_mapped()) {
            detailsToggle?.emit('clicked');
            await ctx.waitFrames(3);
        }
        const diagDir = GLib.dir_make_tmp('wg-t1-citypage-XXXXXX');
        const solarPath = GLib.build_filenamev([diagDir, 'citypage-solar-arc.png']);
        const moonPath = GLib.build_filenamev([diagDir, 'citypage-moon-tile.png']);
        const solarShot = screenshotWidget(solarArea, solarPath);
        const moonShot = screenshotWidget(moonArea, moonPath);
        const solarPx = solarShot.ok ? pngHasNonEmptyDrawing(solarShot.path) : { ok: false };
        const moonPx = moonShot.ok ? pngHasNonEmptyDrawing(moonShot.path) : { ok: false };
        try {
            GLib.unlink(solarPath);
            GLib.unlink(moonPath);
            GLib.rmdir(diagDir);
        } catch { /* best-effort cleanup */ }
        check('solar arc tile paints a non-empty buffer',
            solarShot.ok && solarPx.ok,
            JSON.stringify({ shot: solarShot, px: solarPx }));
        check('32 px moon tile paints a non-empty buffer',
            moonShot.ok && moonPx.ok && moonShot.width >= 32 && moonShot.height >= 32,
            JSON.stringify({ shot: moonShot, px: moonPx }));

        // ---- 5. MET Norway & NOAA NWS capability matrix em-dash verification
        const metRaw = readJson(`${PROV_FIX}/met-norway/tokyo.json`);
        const metData = metNorwayAdapter.parse(metRaw, {
            latitude: 35.6895,
            longitude: 139.6917,
            tz: { iana: 'Asia/Tokyo', source: 'config' },
            nowMs: PINNED_MS,
            days: 8,
            requestedProvider: 'met-norway',
            attributionId: 'met-norway',
        });
        ktmPage.apply(metData);
        await ctx.waitFrames(2);
        // Expand details so all 6 detail tiles are visible
        if (detailsToggle?.label === 'More details') {
            detailsToggle.emit('clicked');
            await ctx.waitFrames(2);
        }
        const metCurrentGrid = ctx.findFirst(w => w.get_css_classes().includes('current-grid'), ktmPage);
        const metCurTiles = readStatTiles(metCurrentGrid, ctx);
        const metAllTiles = readStatTiles(ktmPage, ctx);
        check('MET Norway fixture renders em dash for N fields (visibility) and omits null gust',
            CAPABILITIES['met-norway']['current.visibility'] === 'N'
            && metData.current.visibility === null
            && metCurTiles.get('Visibility')?.value === '—'
            && metData.current.gust === null
            && !metCurTiles.get('Wind · gusts')?.value.includes('gusts')
            && metCurTiles.get('Humidity')?.value !== '—'
            && metCurTiles.get('Pressure')?.value !== '—'
            && metCurTiles.get('Cloud cover')?.value !== '—'
            && metCurTiles.get('Dew point')?.value !== '—'
            && metAllTiles.get('Daylight · sun')?.value !== '—'
            && !metAllTiles.get('Daylight · sun')?.value.includes('· –'),
            JSON.stringify({
                vis: metCurTiles.get('Visibility')?.value,
                wind: metCurTiles.get('Wind · gusts')?.value,
                daylight: metAllTiles.get('Daylight · sun')?.value,
            }));

        const nwsPoints = readJson(`${PROV_FIX}/noaa-nws/san-francisco/points.json`);
        const nwsDaily = readJson(`${PROV_FIX}/noaa-nws/san-francisco/daily.json`);
        const nwsHourly = readJson(`${PROV_FIX}/noaa-nws/san-francisco/hourly.json`);
        const nwsStations = readJson(`${PROV_FIX}/noaa-nws/san-francisco/stations.json`);
        const nwsObsNull = readJson(`${PROV_FIX}/noaa-nws/san-francisco/obs-null.json`);
        const nwsData = noaaNwsAdapter.parse({
            hourly: nwsHourly,
            daily: nwsDaily,
            obs: nwsObsNull,
            timeZone: nwsPoints.properties.timeZone,
            pointRecord: {
                cityKey: '37775,-122419',
                verdict: 'in',
                forecastUrl: nwsPoints.properties.forecast,
                forecastHourlyUrl: nwsPoints.properties.forecastHourly,
                stationsUrl: nwsPoints.properties.observationStations,
                stationId: nwsStations.features[0].properties.stationIdentifier,
                timeZone: nwsPoints.properties.timeZone,
                checkedAtWallMs: PINNED_MS,
            },
        }, {
            latitude: 37.7749,
            longitude: -122.4194,
            tz: { iana: 'America/Los_Angeles', source: 'provider' },
            nowMs: PINNED_MS,
            days: 8,
            requestedProvider: 'noaa-nws',
            attributionId: 'noaa-nws',
        });
        ktmPage.apply(nwsData);
        await ctx.waitFrames(2);
        if (detailsToggle?.label === 'More details') {
            detailsToggle.emit('clicked');
            await ctx.waitFrames(2);
        }
        const nwsCurTiles = readStatTiles(metCurrentGrid, ctx);
        const nwsAllTiles = readStatTiles(ktmPage, ctx);
        const nwsCap = CAPABILITIES['noaa-nws'];
        check('NOAA NWS fixture renders em dashes for all N & null capability cells',
            nwsCap['current.cloud'] === 'N' && nwsCurTiles.get('Cloud cover')?.value === '—'
            && nwsCap['current.uv'] === 'N' && nwsCurTiles.get('UV index')?.value === '—'
            && (nwsData.current.precip === null ? nwsCurTiles.get('Precipitation')?.value === '—' : true)
            && (nwsData.current.pressure === null ? nwsCurTiles.get('Pressure')?.value === '—' : true)
            && (nwsData.current.visibility === null ? nwsCurTiles.get('Visibility')?.value === '—' : true)
            && nwsCap['daily.feelsMax'] === 'N' && nwsCap['daily.feelsMin'] === 'N'
            && nwsAllTiles.get('Feels-like high / low')?.value === '—'
            && nwsCap['daily.precipSum'] === 'N' && nwsCap['daily.precipHours'] === 'N'
            && nwsAllTiles.get('Precipitation total')?.value === '—'
            && nwsCap['daily.uv'] === 'N' && nwsAllTiles.get('UV max')?.value === '—'
            && nwsCap['daily.gustMax'] === 'N'
            && !nwsAllTiles.get('Wind max · gusts')?.value.includes('gusts')
            && nwsAllTiles.get('Daylight · sun')?.value !== '—'
            && !nwsAllTiles.get('Daylight · sun')?.value.includes('· –'),
            JSON.stringify({
                cloud: nwsCurTiles.get('Cloud cover')?.value,
                uv: nwsCurTiles.get('UV index')?.value,
                precip: nwsCurTiles.get('Precipitation')?.value,
                pressure: nwsCurTiles.get('Pressure')?.value,
                vis: nwsCurTiles.get('Visibility')?.value,
                feels: nwsAllTiles.get('Feels-like high / low')?.value,
                precipTotal: nwsAllTiles.get('Precipitation total')?.value,
                uvMax: nwsAllTiles.get('UV max')?.value,
                daylight: nwsAllTiles.get('Daylight · sun')?.value,
            }));

        // Null weather code -> "Unknown" and null feels -> "Feels like" omitted
        const nullCodeData = {
            ...ktmData,
            current: { ...ktmData.current, code: null, feels: null, wind: 5 },
        };
        ktmPage.apply(nullCodeData);
        await ctx.waitFrames(1);
        const condLbl = ctx.findFirst(w => w.get_css_classes().includes('hero-cond'), ktmPage);
        check('null code shows Unknown and null feels omits Feels like clause',
            condLbl?.label === 'Unknown' && !condLbl.label.includes('Feels like'),
            `cond=${JSON.stringify(condLbl?.label)}`);

        // ---- 6. Footer text & URI for all five attribution ids -------------
        const footerLink = ctx.findFirst(w => w.get_css_classes().includes('attribution-footer'), ktmPage);
        const expectedFooter = {
            'open-meteo': 'Forecast by Open-Meteo.com (CC BY 4.0)',
            'met-norway': 'Forecast by MET Norway (CC BY-SA 4.0)',
            'noaa-nws': 'Forecast by NOAA National Weather Service',
            'open-meteo-nws-fallback': 'Forecast by Open-Meteo.com (outside NWS coverage)',
            'open-meteo-model-fallback': 'Forecast by Open-Meteo.com (CC BY 4.0) · JMA unavailable here, using Best match',
        };
        for (const attrId of ATTRIBUTION_IDS) {
            ktmPage.apply({
                ...ktmData,
                meta: {
                    ...ktmData.meta,
                    attributionId: attrId,
                    requestedOmModel: attrId === 'open-meteo-model-fallback' ? 'jma_seamless' : 'best_match',
                },
            });
            await ctx.waitFrames(1);
            check(`attribution footer matches ${attrId}`,
                footerLink instanceof Gtk.LinkButton
                && footerLink.label === expectedFooter[attrId]
                && footerLink.uri === ATTRIBUTION[attrId].url,
                `got=${JSON.stringify(footerLink?.label)} uri=${footerLink?.uri}`);
        }

        // ---- 7. Alerts cap at 3 + overflow button; expired alert -> no dot -
        const todayDate = ktmData.daily[0].date;
        const day2Date = ktmData.daily[2].date;
        const nowIso = cityNowIso(ktmData.tz, PINNED_MS);
        const mkAlert = (id, event, level, startsAt, endsAt) => ({
            id,
            event,
            headline: event,
            level,
            severityLabel: level === 3 ? 'Severe' : level === 2 ? 'Moderate' : 'Minor',
            certainty: 'Likely',
            urgency: 'Expected',
            startsAt,
            endsAt,
            issuedAt: startsAt,
            description: `${event} description & details`,
            instruction: 'Take shelter if needed.',
            areas: ['Valley'],
            sender: 'Test Weather Office',
            source: 'NOAA NWS',
            language: 'en',
        });

        // 4 active alerts on Today + 1 expired alert on day 0 and 1 expired alert on day 2
        const fourActivePlusExpired = [
            mkAlert('a1', 'High Surf Warning', 3, `${todayDate}T08:00`, `${todayDate}T22:00`),
            mkAlert('a2', 'Flood Watch', 2, `${todayDate}T09:00`, `${todayDate}T23:00`),
            mkAlert('a3', 'Wind Advisory', 1, `${todayDate}T10:00`, `${todayDate}T21:00`),
            mkAlert('a4', 'Frost Advisory', 1, `${todayDate}T11:00`, `${todayDate}T23:30`),
            mkAlert('a-exp-day2', 'Expired Day2 Notice', 3, `${todayDate}T00:00`, '2026-11-28T14:00'),
        ];
        // Also test an expired alert whose date spans day2 (starts yesterday, ended before nowIso)
        // Wait: an alert that ended before nowIso is expired even if startsAt was today;
        // also include an expired alert dated on day2 with endsAt <= nowIso? Wait: day2 > today,
        // so test an expired alert on day 0 AND verify when ONLY expired alerts overlap day 0 -> 0 dots!
        ktmPage.apply({ ...ktmData, alerts: fourActivePlusExpired });
        await ctx.waitFrames(2);

        const alertsList = ctx.findFirst(w => w.get_css_classes().includes('alerts-list'), ktmPage);
        const alertsMore = ctx.findFirst(w => w.get_css_classes().includes('alerts-more'), ktmPage);
        const getRows = () => ctx.findWidgets(w => w instanceof Adw.ExpanderRow, alertsList);
        const visibleRows4 = getRows().filter(r => r.get_visible());
        check('4 active alerts cap at 3 visible slabs with singular +1 overflow button',
            visibleRows4.length === 3
            && alertsMore?.get_visible() === true
            && alertsMore.label === '+1 more advisory'
            && visibleRows4[0].subtitle.includes('Red')
            && visibleRows4[1].subtitle.includes('Orange')
            && visibleRows4[2].subtitle.includes('Yellow'),
            `vis=${visibleRows4.length} more=${JSON.stringify(alertsMore?.label)} sub0=${JSON.stringify(visibleRows4[0]?.subtitle)}`);

        alertsMore.emit('clicked');
        await ctx.waitFrames(1);
        check('clicking overflow button reveals all 4 active alerts and hides overflow button',
            getRows().filter(r => r.get_visible()).length === 4
            && alertsMore.get_visible() === false,
            `vis=${getRows().filter(r => r.get_visible()).length}`);

        // 5 active alerts -> plural "+2 more advisories"
        const fiveActive = [
            ...fourActivePlusExpired.slice(0, 4),
            mkAlert('a5', 'Dense Fog Advisory', 1, `${todayDate}T12:00`, `${todayDate}T23:59`),
        ];
        ktmPage.apply({ ...ktmData, alerts: fiveActive });
        await ctx.waitFrames(2);
        check('5 active alerts show plural +2 more advisories',
            getRows().filter(r => r.get_visible()).length === 3
            && alertsMore.get_visible() === true
            && alertsMore.label === '+2 more advisories',
            `more=${JSON.stringify(alertsMore?.label)}`);

        // Verify day-tile dots: active alert on today shows dot, expired-only alert leaves NO dot
        const dayTilesActive = ctx.findWidgets(w => w.get_css_classes().includes('day-tile'), ktmPage);
        const day0DotActive = ctx.findFirst(w => w.get_css_classes().includes('adv-dot-s3'), dayTilesActive[0]);
        check('active level-3 alert shows visible adv-dot-s3 on Today tile',
            Boolean(day0DotActive) && day0DotActive.get_visible());

        const expiredOnly = [
            mkAlert('exp1', 'Ended Storm Warning', 3, `${todayDate}T06:00`, '2026-11-28T14:00'),
        ];
        check('expired alert endsAt is strictly before city nowIso',
            expiredOnly[0].endsAt < nowIso, `endsAt=${expiredOnly[0].endsAt} nowIso=${nowIso}`);
        ktmPage.apply({ ...ktmData, alerts: expiredOnly });
        await ctx.waitFrames(2);
        const dayTilesExp = ctx.findWidgets(w => w.get_css_classes().includes('day-tile'), ktmPage);
        const anyVisibleDot = dayTilesExp.some(tile =>
            ctx.findWidgets(w => w.get_css_classes().some(c => c.startsWith('adv-dot-s')), tile)
                .some(dot => dot.get_visible()));
        check('expired alert leaves no day-tile dot and zero visible advisory slabs',
            !anyVisibleDot && getRows().filter(r => r.get_visible()).length === 0,
            `anyVisibleDot=${anyVisibleDot} day2=${day2Date}`);

        // ---- 8. Stale banner keeps ready data interactive + Retry emits ----
        const refreshRequests = [];
        const offRefresh = bus.on('request-refresh', id => refreshRequests.push(id));

        const transientErr = new ProviderError('transient', {
            provider: 'open-meteo',
            host: 'api.open-meteo.com',
            status: 503,
        });
        bus.emit('forecast-failed', 'city-ktm', transientErr);
        await ctx.waitFrames(2);

        const banner = ctx.findFirst(w => w.get_css_classes().includes('warning-banner'), ktmPage);
        const staleRetry = ctx.findFirst(w => w.get_css_classes().includes('stale-retry'), ktmPage);
        const bannerLbl = ctx.findFirst(w => w instanceof Gtk.Label, banner);
        check('stale banner shows ProviderError.userMessage and Retry pill',
            banner?.get_visible() === true
            && Boolean(bannerLbl?.label.includes(transientErr.userMessage))
            && staleRetry?.get_visible() === true,
            `banner=${JSON.stringify(bannerLbl?.label)}`);

        // Verify data remains interactive while stale banner is shown
        const dayTilesStale = ctx.findWidgets(w => w.get_css_classes().includes('day-tile'), ktmPage);
        dayTilesStale[1].set_active(true);
        await ctx.waitFrames(1);
        const nowBadge = ctx.findFirst(w => w.get_css_classes().includes('now-badge'), ktmPage);
        const currentStrip = ctx.findFirst(w => w.get_css_classes().includes('current-strip'), ktmPage);
        check('stale banner keeps ready data interactive (future day selection works)',
            banner.get_visible() === true
            && nowBadge?.get_visible() === true
            && currentStrip?.get_visible() === true);
        dayTilesStale[0].set_active(true);

        refreshRequests.length = 0;
        staleRetry.emit('clicked');
        check('clicking stale-retry pill emits request-refresh for city',
            refreshRequests.length === 1 && refreshRequests[0] === 'city-ktm',
            JSON.stringify(refreshRequests));

        // ---- 9. Cold error -> Try Again emits request-refresh --------------
        bus.config.setActiveCity('city-cold');
        await ctx.waitFrames(2);
        const coldErrPage = ctx.findFirst(w => w.get_name?.() === 'cold-error-page', coldPage);
        const tryAgainBtn = ctx.findFirst(w => w instanceof Gtk.Button && w.label === 'Try Again', coldPage);
        check('cold error page is shown with error sky and Try Again button',
            Boolean(coldErrPage)
            && coldErrPage.get_mapped()
            && coldPage.skyView().scene === 'error'
            && Boolean(tryAgainBtn),
            `scene=${coldPage.skyView().scene} mapped=${coldErrPage?.get_mapped()}`);

        refreshRequests.length = 0;
        tryAgainBtn?.emit('clicked');
        check('cold error Try Again emits request-refresh for city',
            refreshRequests.length === 1 && refreshRequests[0] === 'city-cold',
            JSON.stringify(refreshRequests));

        offRefresh();
        bus.config.setActiveCity('city-ktm');
        await ctx.waitFrames(2);

        // ---- 10. Backdrop classes, skyView(), layout-changed, windy, minW --
        bus.config.set('skyFloor', true);
        bus.config.set('skyFloorScene', 'beach');
        bus.config.set('backdropStyle', 'animated');
        await ctx.waitFrames(1);
        const vAnim = ktmPage.skyView();
        check('animated backdrop sets sky-on only and reports floor/floorScene/scrim=null',
            ktmPage.get_css_classes().includes('sky-on')
            && !ktmPage.get_css_classes().includes('sky-solid')
            && vAnim.floor === true
            && vAnim.floorScene === 'beach'
            && vAnim.scrim === null,
            JSON.stringify({ cls: ktmPage.get_css_classes(), view: vAnim }));

        bus.config.set('backdropStyle', 'solid');
        await ctx.waitFrames(1);
        const vSolid = ktmPage.skyView();
        const heroLeft = ctx.findFirst(w => w.get_css_classes().includes('hero-temp'), ktmPage)?.get_parent();
        check('solid backdrop sets sky-solid only, reports scrim, strips judged ink',
            ktmPage.get_css_classes().includes('sky-solid')
            && !ktmPage.get_css_classes().includes('sky-on')
            && Array.isArray(vSolid.scrim) && vSolid.scrim.length === 4
            && !heroLeft?.get_css_classes().includes('ink-light')
            && !heroLeft?.get_css_classes().includes('ink-dark'),
            JSON.stringify({ cls: ktmPage.get_css_classes(), scrim: vSolid.scrim }));

        bus.config.set('backdropStyle', 'accent');
        await ctx.waitFrames(1);
        const vAccent = ktmPage.skyView();
        check('accent backdrop sets neither sky-on nor sky-solid and scrim=null',
            !ktmPage.get_css_classes().includes('sky-on')
            && !ktmPage.get_css_classes().includes('sky-solid')
            && vAccent.scrim === null,
            JSON.stringify({ cls: ktmPage.get_css_classes(), scrim: vAccent.scrim }));

        bus.config.set('backdropStyle', 'animated');
        await ctx.waitFrames(1);

        // windyThresholdKmh wired to effectiveScene
        ktmPage.apply({ ...ktmData, current: { ...ktmData.current, code: 0, isDay: true, wind: 35 } });
        bus.config.set('windyThresholdKmh', 30);
        await ctx.waitFrames(1);
        const windyScene = ktmPage.skyView().scene;
        bus.config.set('windyThresholdKmh', 50);
        await ctx.waitFrames(1);
        const calmScene = ktmPage.skyView().scene;
        check('windyThresholdKmh controls effectiveScene wind override',
            windyScene === 'wind' && calmScene === 'sun',
            `at30=${windyScene} at50=${calmScene}`);

        // layout-changed drives day tiles (8 vs 4) and current grid (4 vs 2)
        const tilesFlow = ctx.findFirst(w => w.get_css_classes().includes('forecast-section'), ktmPage);
        const dayFlow = ctx.findFirst(w => w instanceof Gtk.FlowBox, tilesFlow);
        const statFlow = ctx.findFirst(w => w.get_css_classes().includes('current-grid'), ktmPage);
        bus.emit('layout-changed', { tier: 'wide', collapsed: false });
        const wideCols = [dayFlow?.get_max_children_per_line(), statFlow?.get_max_children_per_line()];
        bus.emit('layout-changed', { tier: 'medium', collapsed: false });
        const medCols = [dayFlow?.get_max_children_per_line(), statFlow?.get_max_children_per_line()];
        bus.emit('layout-changed', { tier: 'narrow', collapsed: true });
        const narrowCols = [dayFlow?.get_max_children_per_line(), statFlow?.get_max_children_per_line()];
        check('layout-changed switches day tiles (8/4/4) and current grid (4/2/2)',
            wideCols.join(',') === '8,4'
            && medCols.join(',') === '4,2'
            && narrowCols.join(',') === '4,2',
            `wide=${wideCols} med=${medCols} narrow=${narrowCols}`);

        // Narrow 390px forecast section-note wraps cleanly without ellipsizing (FCT-08)
        const sectionNotes = ctx.findWidgets(
            w => w instanceof Gtk.Label && w.get_css_classes().includes('section-note'), ktmPage);
        const helperNote = sectionNotes.find(l => l.label.includes('Select a day'));
        check('section-note wraps cleanly and never ellipsizes in narrow mode',
            Boolean(helperNote)
            && helperNote.get_ellipsize() === 0
            && helperNote.get_wrap() === true,
            `ellipsize=${helperNote?.get_ellipsize()} wrap=${helperNote?.get_wrap()}`);

        // Minimum width <= 360 even with longest attribution footer & advisories visible
        ktmPage.apply({
            ...ktmData,
            meta: {
                ...ktmData.meta,
                attributionId: 'open-meteo-model-fallback',
                requestedOmModel: 'ukmo_global_deterministic_10km',
            },
            alerts: fourActivePlusExpired,
        });
        await ctx.waitFrames(2);
        const [minW] = ktmPage.measure(Gtk.Orientation.HORIZONTAL, -1);
        check('CityPage satisfies minimum width <= 360 px',
            minW <= 360, `minW=${minW}`);

        // Timer cleanup on unmap
        const beforeUnmapTimers = clock.pendingTimers();
        ktmPage.unmap();
        const afterUnmapTimers = clock.pendingTimers();
        check('CityPage clears its clock timers on unmap',
            afterUnmapTimers < beforeUnmapTimers,
            `before=${beforeUnmapTimers} after=${afterUnmapTimers}`);
    },
});

check('t1-citypage scenario completed without error or timeout',
    result.error === null && !result.timedOut,
    result.error ? String(result.error) : '');

// ============================================================================
// B6 REGRESSION LOCK: CityPage returns to loading on provider/omModel switch
// (so stale data from the previous provider never masks a new-provider failure)
// and on cold-error "Try Again" / retry fetch start.
// ============================================================================
section('B6: CityPage loading transition on provider/omModel switch & cold-error Try Again');

const b6Result = runUiTest({
    nowMs: PINNED_MS,
    routes: [
        {
            match: url => url.includes('api.open-meteo.com/v1/forecast')
                && url.includes('latitude=27.7172')
                && url.includes('models=ecmwf_ifs'),
            json: ktmRaw,
            hold: true,
        },
        {
            match: url => url.includes('api.open-meteo.com/v1/forecast')
                && url.includes('latitude=27.7172'),
            json: ktmRaw,
        },
        // Reykjavik: 1st request settles immediately to cold error; subsequent
        // retries are held so we can assert immediate loading feedback on Try Again.
        {
            match: url => url.includes('api.open-meteo.com/v1/forecast')
                && url.includes('latitude=64.1466'),
            status: 503,
            body: 'initial outage',
            times: 1,
        },
        {
            match: url => url.includes('api.open-meteo.com/v1/forecast')
                && url.includes('latitude=64.1466'),
            status: 503,
            body: 'retry outage',
            hold: true,
        },
        // MET Norway fails with 503 (held so we observe loading before cold error).
        {
            match: 'api.met.no/weatherapi/locationforecast/2.0',
            status: 503,
            body: 'met norway down',
            hold: true,
        },
        { match: 'api.weather.gov/alerts/active', file: `${DEF_FIX}/alerts-nws-empty.json` },
        { match: 'api.met.no/weatherapi/metalerts', file: `${DEF_FIX}/alerts-met-empty.json` },
        { match: 'geo.weather.gc.ca/geomet', file: `${DEF_FIX}/alerts-eccc-empty.json` },
        { match: 'feeds.meteoalarm.org/feeds/meteoalarm-legacy-atom-', file: `${DEF_FIX}/alerts-meteoalarm-empty.xml` },
    ],
    config: {
        version: 2,
        cities: [CITIES[0], CITIES[2]],
        activeCityId: 'city-ktm',
        provider: 'open-meteo',
        omModel: 'best_match',
        backdropStyle: 'animated',
        animateSky: false,
        animateIcons: false,
        units: 'metric',
        hourFormat: '24h',
    },
    scenario: async ctx => {
        const { bus, transport } = ctx;
        await ctx.waitForMapped();
        await ctx.waitForForecasts();
        await ctx.waitFrames(3);

        const pages = ctx.findWidgets(w => w instanceof CityPage);
        const ktmPage = pages.find(p => p.city.id === 'city-ktm');
        const coldPage = pages.find(p => p.city.id === 'city-cold');
        check('B6 setup: Kathmandu ready on Open-Meteo and Reykjavik on cold error',
            Boolean(ktmPage?.hasData) && Boolean(coldPage) && !coldPage.hasData,
            `ktm=${ktmPage?.hasData} cold=${coldPage?.hasData}`);

        // 1. Provider switch -> immediate loading state, then cold error (NOT stale Open-Meteo data!)
        bus.config.set('provider', 'met-norway');
        await ctx.waitFrames(2);

        const ktmBusy = ctx.findFirst(w => w.get_name?.() === 'busy-page', ktmPage);
        const ktmBusySpinner = ctx.findFirst(w => w instanceof Adw.Spinner, ktmBusy);
        const ktmBanner = ctx.findFirst(w => w.get_css_classes().includes('warning-banner'), ktmPage);
        check('B6: switching provider returns CityPage to loading immediately and clears old data',
            ktmPage.hasData === false
            && Boolean(ktmBusy?.get_mapped())
            && Boolean(ktmBusySpinner?.get_visible())
            && ktmPage.skyView().scene === 'loading'
            && !ktmBanner?.get_visible(),
            JSON.stringify({
                hasData: ktmPage.hasData,
                busyMapped: ktmBusy?.get_mapped(),
                spinnerVis: ktmBusySpinner?.get_visible(),
                scene: ktmPage.skyView().scene,
                bannerVis: ktmBanner?.get_visible(),
            }));

        // Release failing MET Norway requests (Kathmandu + Reykjavik)
        await ctx.waitFor(() => {
            if (transport.heldCount() > 0) transport.release('api.met.no');
            const st = bus.forecasts.getState('city-ktm');
            return Boolean(st && !st.fetching && st.error);
        }, { timeoutMs: 8000, pollMs: 25, label: 'MET Norway 503 failure for city-ktm' });
        await ctx.waitFrames(2);

        const ktmColdErr = ctx.findFirst(w => w.get_name?.() === 'cold-error-page', ktmPage);
        check('B6: failed new provider lands on cold error page (old provider data never masks failure)',
            ktmPage.hasData === false
            && Boolean(ktmColdErr?.get_mapped())
            && ktmPage.skyView().scene === 'error'
            && !ktmBanner?.get_visible()
            && !ktmBusySpinner?.get_visible(),
            JSON.stringify({
                hasData: ktmPage.hasData,
                errMapped: ktmColdErr?.get_mapped(),
                scene: ktmPage.skyView().scene,
                bannerVis: ktmBanner?.get_visible(),
                spinnerVis: ktmBusySpinner?.get_visible(),
            }));

        // Drain any remaining held MET Norway request for Reykjavik before switching back
        transport.release();
        await ctx.waitForForecasts();

        // 2. Switch back to Open-Meteo -> recovers, then omModel switch -> loading -> ready
        bus.config.set('provider', 'open-meteo');
        await ctx.waitFor(() => {
            if (transport.heldCount() > 0) transport.release();
            const st = bus.forecasts.getState('city-ktm');
            return Boolean(st && !st.fetching && st.data);
        }, { timeoutMs: 8000, pollMs: 25, label: 'Open-Meteo recovery for city-ktm' });
        await ctx.waitFrames(2);
        check('B6: switching back to Open-Meteo restores ready state',
            ktmPage.hasData === true && ktmPage.skyView().scene === 'sun');

        bus.config.set('omModel', 'ecmwf_ifs');
        await ctx.waitFrames(2);
        check('B6: switching omModel returns CityPage to loading state while new model is in flight',
            ktmPage.hasData === false
            && Boolean(ktmBusy?.get_mapped())
            && Boolean(ktmBusySpinner?.get_visible())
            && ktmPage.skyView().scene === 'loading',
            JSON.stringify({
                hasData: ktmPage.hasData,
                busyMapped: ktmBusy?.get_mapped(),
                spinnerVis: ktmBusySpinner?.get_visible(),
                scene: ktmPage.skyView().scene,
            }));

        await ctx.waitFor(() => {
            if (transport.heldCount() > 0) transport.release();
            const st = bus.forecasts.getState('city-ktm');
            return Boolean(st && !st.fetching && st.data);
        }, { timeoutMs: 8000, pollMs: 25, label: 'ecmwf_ifs settle for city-ktm' });
        await ctx.waitFrames(2);
        check('B6: omModel response transitions CityPage back to ready',
            ktmPage.hasData === true && !ktmBusy?.get_mapped());

        // 3. Cold error -> Try Again immediately transitions to loading while retry is held
        await ctx.waitFor(() => {
            if (transport.heldCount() > 0) transport.release();
            const st = bus.forecasts.getState('city-cold');
            return Boolean(st && !st.fetching && st.error);
        }, { timeoutMs: 8000, pollMs: 25, label: 'city-cold settled on error' });

        bus.config.setActiveCity('city-cold');
        await ctx.waitFrames(2);

        const coldErrBox = ctx.findFirst(w => w.get_name?.() === 'cold-error-page', coldPage);
        const coldBusyBox = ctx.findFirst(w => w.get_name?.() === 'busy-page', coldPage);
        const coldBusySpinner = ctx.findFirst(w => w instanceof Adw.Spinner, coldBusyBox);
        const coldTryAgain = ctx.findFirst(
            w => w instanceof Gtk.Button && w.label === 'Try Again', coldPage);

        check('B6: Reykjavik is on cold error page before clicking Try Again',
            Boolean(coldErrBox?.get_mapped()) && coldPage.skyView().scene === 'error');

        coldTryAgain.emit('clicked');
        await ctx.waitFrames(2);
        check('B6: clicking Try Again on cold error immediately switches to loading with spinner',
            Boolean(coldBusyBox?.get_mapped())
            && Boolean(coldBusySpinner?.get_visible())
            && !coldErrBox?.get_mapped()
            && coldPage.skyView().scene === 'loading',
            JSON.stringify({
                busyMapped: coldBusyBox?.get_mapped(),
                spinnerVis: coldBusySpinner?.get_visible(),
                errMapped: coldErrBox?.get_mapped(),
                scene: coldPage.skyView().scene,
            }));

        // Release held 503 retry -> returns to cold error page with spinner hidden
        await ctx.waitFor(() => {
            if (transport.heldCount() > 0) transport.release();
            const st = bus.forecasts.getState('city-cold');
            return Boolean(st && !st.fetching && st.error);
        }, { timeoutMs: 8000, pollMs: 25, label: 'city-cold retry settled on error' });
        await ctx.waitFrames(2);
        check('B6: failed Try Again returns cleanly to cold error page',
            Boolean(coldErrBox?.get_mapped())
            && !coldBusySpinner?.get_visible()
            && coldPage.skyView().scene === 'error');

        // 4. Retrying from cold error via forecast-status(id, true) (Ctrl+R / backoff) also shows loading
        bus.emit('forecast-status', 'city-cold', true);
        await ctx.waitFrames(1);
        check('B6: forecast-status(id, true) from cold error switches to loading with spinner',
            Boolean(coldBusyBox?.get_mapped())
            && Boolean(coldBusySpinner?.get_visible())
            && coldPage.skyView().scene === 'loading');
        bus.emit('forecast-failed', 'city-cold', new ProviderError('transient', {
            provider: 'open-meteo', host: 'api.open-meteo.com', status: 503,
        }));
        bus.emit('forecast-status', 'city-cold', false);
        await ctx.waitFrames(1);
    },
});

check('B6 loading transition scenario completed without error or timeout',
    b6Result.error === null && !b6Result.timedOut,
    b6Result.error ? String(b6Result.error) : '');

// ============================================================================
// B9 REGRESSION LOCK: @me unnamed fallback ("My location") across all CityPage
// surfaces + meta forwarding to HourlyZone for derived-precipitation tooltip.
// ============================================================================
section('B9: @me unnamed "My location" fallback & derived-precipitation tooltip');

const b9Result = runUiTest({
    nowMs: PINNED_MS,
    routes: [
        {
            match: 'api.met.no/weatherapi/locationforecast/2.0',
            file: `${PROV_FIX}/met-norway/tokyo.json`,
            hold: true,
        },
        {
            match: IPINFO_API,
            json: {
                loc: '28.2096,83.9856',
                city: '',
                country: 'NP',
                timezone: 'Asia/Kathmandu',
            },
            hold: true,
        },
        {
            match: REVERSE_GEOCODE_API,
            status: 503,
            body: 'reverse geocode unavailable',
        },
        { match: 'api.weather.gov/alerts/active', file: `${DEF_FIX}/alerts-nws-empty.json` },
        { match: 'api.met.no/weatherapi/metalerts', file: `${DEF_FIX}/alerts-met-empty.json` },
        { match: 'geo.weather.gc.ca/geomet', file: `${DEF_FIX}/alerts-eccc-empty.json` },
        { match: 'feeds.meteoalarm.org/feeds/meteoalarm-legacy-atom-', file: `${DEF_FIX}/alerts-meteoalarm-empty.xml` },
    ],
    config: {
        version: 2,
        cities: [],
        activeCityId: MY_LOCATION_ID,
        autoLocation: true,
        provider: 'met-norway',
        backdropStyle: 'animated',
        animateSky: false,
        animateIcons: false,
        units: 'metric',
        hourFormat: '24h',
    },
    cache: {
        version: CACHE_VERSION,
        entries: {},
        nwsPoints: {},
        myLocation: {
            latitude: 28.2096,
            longitude: 83.9856,
            name: '',
            countryCode: 'NP',
            timezone: 'Asia/Kathmandu',
            source: 'geoclue',
        },
    },
    scenario: async ctx => {
        const { bus, transport } = ctx;
        await ctx.waitForMapped();
        await ctx.waitFrames(2);

        const mePage = ctx.findFirst(w => w instanceof CityPage && w.city.id === MY_LOCATION_ID);
        check('B9 setup: @me CityPage mounted with unnamed fix',
            Boolean(mePage) && mePage.city.name === '');

        // Loading state: busy caption and hero-city must use localized "My location" fallback
        const busyBox = ctx.findFirst(w => w.get_name?.() === 'busy-page', mePage);
        const busyCaption = ctx.findFirst(
            w => w instanceof Gtk.Label && w.get_css_classes().includes('hero-cond'), busyBox);
        const heroCity = ctx.findFirst(w => w.get_css_classes().includes('hero-city'), mePage);
        check('B9: unnamed @me uses "My location" fallback in loading caption and hero title',
            busyCaption?.label === 'My location · first load, nothing cached yet'
            && heroCity?.label === 'My location',
            JSON.stringify({ busyCaption: busyCaption?.label, heroCity: heroCity?.label }));

        // Release MET Norway forecast (derived hourly.precipProb)
        await ctx.waitFor(() => {
            if (transport.heldCount() > 0) transport.release('api.met.no');
            const st = bus.forecasts.getState(MY_LOCATION_ID);
            return Boolean(st && !st.fetching && st.data);
        }, { timeoutMs: 8000, pollMs: 25, label: '@me MET Norway forecast' });
        await ctx.waitFrames(2);

        check('B9: unnamed @me hero-city stays "My location" after apply()',
            mePage.hasData === true && heroCity?.label === 'My location',
            `heroCity=${JSON.stringify(heroCity?.label)}`);

        // Future day current strip uses "Now in My location · ..."
        const dayTiles = ctx.findWidgets(w => w.get_css_classes().includes('day-tile'), mePage);
        dayTiles[1]?.set_active(true);
        await ctx.waitFrames(2);
        const stripLbl = ctx.findFirst(w => w.get_css_classes().includes('current-strip-label'), mePage);
        check('B9: unnamed @me future-day current strip renders "Now in My location · ..."',
            Boolean(stripLbl?.label)
            && stripLbl.label.startsWith('Now in My location · ')
            && !stripLbl.label.startsWith('Now in  · '),
            `strip=${JSON.stringify(stripLbl?.label)}`);

        // Derived-precipitation tooltip on @me via CityPage -> HourlyZone.setData(..., { meta })
        const meZone = ctx.findFirst(w => w instanceof HourlyZone, mePage);
        const precipBtn = ctx.findByClass('metric-tab', {}, meZone)
            .find(b => b.label === 'Precipitation');
        const meData = bus.forecasts.getState(MY_LOCATION_ID).data;
        check('B9: @me on MET Norway forwards meta so Precipitation tab shows derived tooltip',
            Boolean(meData?.meta?.derived?.includes('hourly.precipProb'))
            && precipBtn?.get_tooltip_text() === 'Estimated from forecast amounts',
            JSON.stringify({
                derived: meData?.meta?.derived,
                tooltip: precipBtn?.get_tooltip_text(),
            }));

        // Defense-in-depth: HourlyZone.#resolveMeta without explicit meta also finds @me
        const slice0 = daySlice(meData.hourly, meData.daily, 0, cityWallMs(meData.tz, PINNED_MS));
        meZone.setData(slice0, { dayIndex: 0, summary: 'fallback lookup' });
        check('B9: HourlyZone.#resolveMeta fallback also resolves @me meta',
            precipBtn?.get_tooltip_text() === 'Estimated from forecast amounts',
            `tooltip=${JSON.stringify(precipBtn?.get_tooltip_text())}`);

        // Clearing derived array resets tooltip cleanly
        mePage.apply({ ...meData, meta: { ...meData.meta, derived: [] } });
        await ctx.waitFrames(1);
        check('B9: non-derived @me forecast resets Precipitation tab tooltip',
            precipBtn?.get_tooltip_text() === 'Precipitation',
            `tooltip=${JSON.stringify(precipBtn?.get_tooltip_text())}`);

        // Reverse geocode update refreshes CityPage labels cleanly to resolved name
        const origCityFn = bus.location.city.bind(bus.location);
        const namedFix = {
            id: MY_LOCATION_ID,
            pinned: true,
            name: 'Pokhara',
            countryCode: 'NP',
            latitude: 28.2096,
            longitude: 83.9856,
            timezone: 'Asia/Kathmandu',
        };
        bus.location.city = () => namedFix;
        bus.emit('location-changed', { status: 'ready', fix: namedFix, error: null });
        await ctx.waitFrames(2);

        const refreshedMePage = ctx.findFirst(
            w => w instanceof CityPage && w.city.id === MY_LOCATION_ID);
        const refreshedHeroCity = ctx.findFirst(
            w => w.get_css_classes().includes('hero-city'), refreshedMePage);
        check('B9: @me CityPage updates to resolved city name once reverse geocode succeeds',
            refreshedHeroCity?.label === 'Pokhara',
            `heroCity=${JSON.stringify(refreshedHeroCity?.label)}`);

        bus.location.city = origCityFn;
        transport.release();
    },
});

check('B9 @me fallback and derived-precip tooltip scenario completed cleanly',
    b9Result.error === null && !b9Result.timedOut,
    b9Result.error ? String(b9Result.error) : '');

// ============================================================================
// VISUAL PARITY LOCK: Narrow (390 px) hero location line wraps onto 2 lines
// with WORD_CHAR + ellipsize NONE so long admin1 names + coordinates never
// truncate (e.g. "State of Berlin, Germany · 52.52°N, 13.40°E").
// ============================================================================
section('Visual parity lock: narrow 390 px hero-loc wrapping (no ellipsis)');

const narrowLocResult = runUiTest({
    nowMs: PINNED_MS,
    routes: [
        { match: 'api.open-meteo.com/v1/forecast', file: `${DEF_FIX}/london.json` },
        { match: 'api.weather.gov/alerts/active', file: `${DEF_FIX}/alerts-nws-empty.json` },
        { match: 'api.met.no/weatherapi/metalerts', file: `${DEF_FIX}/alerts-met-empty.json` },
        { match: 'geo.weather.gc.ca/geomet', file: `${DEF_FIX}/alerts-eccc-empty.json` },
        { match: 'feeds.meteoalarm.org/feeds/meteoalarm-legacy-atom-', file: `${DEF_FIX}/alerts-meteoalarm-empty.xml` },
    ],
    config: {
        version: 2,
        cities: [{
            id: 'city-ber',
            name: 'Berlin',
            admin1: 'State of Berlin',
            country: 'Germany',
            countryCode: 'DE',
            latitude: 52.52,
            longitude: 13.40,
            timezone: 'Europe/Berlin',
        }],
        activeCityId: 'city-ber',
        autoLocation: false,
        provider: 'open-meteo',
        backdropStyle: 'animated',
        animateSky: false,
        animateIcons: false,
        units: 'metric',
        hourFormat: '24h',
    },
    scenario: async ctx => {
        await ctx.waitForMapped();
        await ctx.waitForForecasts();
        await ctx.waitFrames(3);

        const split = ctx.findFirst(w => w instanceof Adw.NavigationSplitView);
        const page = ctx.findFirst(w => w instanceof CityPage && w.city.id === 'city-ber');
        const locLabel = ctx.findFirst(w => w.get_css_classes?.().includes('hero-loc'), page);
        check('Berlin CityPage and hero-loc label mounted', Boolean(page && locLabel));
        if (!locLabel) return;

        // Narrow 390 px tier: must wrap cleanly with no ellipsis
        await ctx.resize(390, 844, { settleMs: 160 });
        split?.set_show_content(true);
        await ctx.waitFrames(4);

        const narrowLayout = locLabel.get_layout();
        const narrowAlloc = locLabel.get_allocation();
        const narrowParentAlloc = locLabel.get_parent().get_allocation();
        check('narrow 390 px hero-loc wraps long admin1 + coords without ellipsis (<= 2 lines)',
            locLabel.label === 'State of Berlin, Germany · 52.52°N, 13.40°E'
            && locLabel.get_wrap() === true
            && locLabel.get_wrap_mode() === Pango.WrapMode.WORD_CHAR
            && locLabel.get_ellipsize() === Pango.EllipsizeMode.NONE
            && narrowLayout.is_ellipsized() === false
            && narrowLayout.get_line_count() >= 2
            && narrowLayout.get_line_count() <= 2
            && narrowAlloc.width <= narrowParentAlloc.width + 2,
            JSON.stringify({
                label: locLabel.label,
                wrap: locLabel.get_wrap(),
                wrapMode: locLabel.get_wrap_mode(),
                ellipsize: locLabel.get_ellipsize(),
                isEllipsized: narrowLayout.is_ellipsized(),
                lines: narrowLayout.get_line_count(),
                w: narrowAlloc.width,
                parentW: narrowParentAlloc.width,
            }));

        // Resizing back to medium/wide restores single-line ellipsize mode cleanly
        await ctx.resize(1040, 740, { settleMs: 160 });
        await ctx.waitFrames(4);
        const wideLayout = locLabel.get_layout();
        check('wide/medium 1040 px hero-loc restores single-line mode without truncation',
            locLabel.get_wrap() === false
            && locLabel.get_ellipsize() === Pango.EllipsizeMode.END
            && wideLayout.is_ellipsized() === false
            && wideLayout.get_line_count() === 1,
            JSON.stringify({
                wrap: locLabel.get_wrap(),
                ellipsize: locLabel.get_ellipsize(),
                isEllipsized: wideLayout.is_ellipsized(),
                lines: wideLayout.get_line_count(),
            }));
    },
});

check('Visual parity narrow hero-loc scenario completed cleanly',
    narrowLocResult.error === null && !narrowLocResult.timedOut,
    narrowLocResult.error ? String(narrowLocResult.error) : '');

finish('T1 CITYPAGE');
