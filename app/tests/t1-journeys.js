// t1-journeys.js — Cross-feature integration journeys & AC-1/3/4/10 locks
// (implementation-plan.json `integration`, design-doc.md §7.3, SOAK-07):
// 1. AC-1: Warm cache paint with held transport (0 resolved responses), expired
//    alert hidden, yesterday's cache never labeled Today, cold loading (Adw.Spinner),
//    and cold error (Try Again).
// 2. AC-3: Non-default Config v2 keys survive quit + relaunch in one sandbox,
//    including imperial chart labels on first paint.
// 3. AC-4: NOAA NWS with US + non-US city: honest footers, non-US not in error,
//    0 repeat /points on cycle 2, HTTP 429 on US -> stale banner (no Open-Meteo fallback).
// 4. AC-10: Every SHORTCUTS row verified (scope app via get_actions_for_accel,
//    scope local via widget action activation & effect), Shortcuts dialog lists
//    every row, pseudo-locale layout width check (390 & 1040), and full RTL
//    mirroring (split view, hero, chart axis, hourly pills & steppers, plates).
// 5. Cross-feature E2E (AC-2/3/4/6/9/12): Add City (search, add, duplicate pill),
//    Preferences (My Location @me auto-fetch, provider switch MET Norway ->
//    Open-Meteo ecmwf_ifs), Sidebar (filter, Organize, keyboard reorder, remove
//    + Undo), window breakpoints (390/600/1040/1440), and light/dark screenshots.

import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import Adw from 'gi://Adw?version=1';
import { section, check, finish } from './lib/harness.js';
import {
    runUiTest, DEFAULT_PINNED_NOW_MS, readConfigFile, widgetRectInRoot,
} from './lib/ui-driver.js';
import { defaultFixtureRoutes } from './lib/fixture-transport.js';
import { installPseudoLocale, uninstallPseudoLocale } from './lib/pseudo-locale.js';
import { openMeteoAdapter } from '../src/providers/open-meteo.js';
import { cityKey } from '../src/store.js';
import { CACHE_VERSION } from '../src/cache.js';
import { marks } from '../src/startup.js';
import { SHORTCUTS } from '../src/shortcuts.js';
import { fmt } from '../src/i18n.js';
import { CityPage } from '../src/citypage.js';
import { HourlyZone } from '../src/hourlyzone.js';
import { SidebarView } from '../src/sidebar.js';
import { AddCityDialog } from '../src/addcity.js';
import { MY_LOCATION_ID, IPINFO_API, REVERSE_GEOCODE_API } from '../src/location.js';
import { chartGeometry, hourAtX } from '../src/chart.js';
import { fmtTemp } from '../src/format.js';
import { daySlice, cityWallMs } from '../src/timezone.js';

const HERE = GLib.filename_from_uri(import.meta.url)[0].replace(/[^/]+$/, '');
const DEF_FIX = `${HERE}fixtures/default`;
const PROV_FIX = `${HERE}fixtures/providers`;
const LOC_FIX = `${HERE}fixtures/location`;
const dec = new TextDecoder();

function readJson(path) {
    const [ok, bytes] = GLib.file_get_contents(path);
    if (!ok) throw new Error(`Cannot read ${path}`);
    return JSON.parse(dec.decode(bytes));
}

const CITIES = [
    {
        id: 'city-blr', name: 'Bengaluru', admin1: 'Karnataka', country: 'India', countryCode: 'IN',
        latitude: 12.9716, longitude: 77.5946, timezone: 'Asia/Kolkata',
    },
    {
        id: 'city-sf', name: 'San Francisco', admin1: 'California', country: 'United States', countryCode: 'US',
        latitude: 37.7749, longitude: -122.4194, timezone: 'America/Los_Angeles',
    },
    {
        id: 'city-lon', name: 'London', admin1: 'England', country: 'United Kingdom', countryCode: 'GB',
        latitude: 51.5072, longitude: -0.1276, timezone: 'Europe/London',
    },
    {
        id: 'city-tyo', name: 'Tokyo', admin1: 'Tokyo', country: 'Japan', countryCode: 'JP',
        latitude: 35.6895, longitude: 139.6917, timezone: 'Asia/Tokyo',
    },
];

const FIXTURE_FILES = {
    'city-blr': 'bengaluru.json',
    'city-sf': 'san-francisco.json',
    'city-lon': 'london.json',
    'city-tyo': 'tokyo.json',
};

function buildWarmCache(fetchedAtWallMs, { expiredAlertOnBlr = false } = {}) {
    const entries = {};
    for (const c of CITIES) {
        const raw = readJson(`${DEF_FIX}/${FIXTURE_FILES[c.id]}`);
        const data = openMeteoAdapter.parse(raw, {
            latitude: c.latitude,
            longitude: c.longitude,
            tz: { iana: c.timezone, source: 'config' },
            nowMs: fetchedAtWallMs,
        });
        if (expiredAlertOnBlr && c.id === 'city-blr') {
            data.alerts = [{
                id: 'expired-s3',
                event: 'Expired Monsoon Warning',
                headline: 'Expired Monsoon Warning',
                level: 3,
                severityLabel: 'Severe',
                startsAt: '2026-11-28T06:00',
                endsAt: '2026-11-28T10:00',
                description: 'Already ended before now.',
                instruction: '',
                areas: ['Bengaluru'],
                sender: 'Test',
                source: 'CAP',
                language: 'en',
            }];
        }
        entries[c.id] = {
            requestedProvider: 'open-meteo',
            requestedOmModel: 'best_match',
            servedProvider: 'open-meteo',
            servedOmModel: 'best_match',
            providerFallback: false,
            modelFallback: false,
            nwsOutOfCoverage: false,
            cityKey: cityKey(c.latitude, c.longitude),
            fetchedAtWallMs,
            data,
        };
    }
    return {
        version: CACHE_VERSION,
        entries,
        nwsPoints: {},
        myLocation: null,
    };
}

// ============================================================================
// JOURNEY 1 (AC-1): Warm cache paint with held transport & expired alert hidden
// ============================================================================
section('Journey 1 (AC-1): Warm cache paint before any network response + expired alert hidden');

const r1 = runUiTest({
    nowMs: DEFAULT_PINNED_NOW_MS,
    routes: defaultFixtureRoutes({ hold: true }),
    config: {
        version: 2,
        cities: CITIES,
        activeCityId: 'city-blr',
        animateSky: false,
        animateIcons: false,
    },
    cache: buildWarmCache(DEFAULT_PINNED_NOW_MS - 5 * 60_000, { expiredAlertOnBlr: true }),
    scenario: async ctx => {
        const { window, bus, transport } = ctx;
        await ctx.waitForMapped();
        await ctx.waitFrames(3);

        const fcMark = marks().find(m => m.name === 'first-content');
        const blrPage = ctx.findFirst(w => w instanceof CityPage && w.city.id === 'city-blr');
        const heroTemp = ctx.findFirst(w => w.get_css_classes().includes('hero-temp'), blrPage);
        const heroUpdated = ctx.findFirst(w => w.get_css_classes().includes('hero-updated'), blrPage);
        const dayTiles = ctx.findWidgets(w => w.get_css_classes().includes('day-tile'), blrPage);
        const zone = ctx.findFirst(w => w instanceof HourlyZone, blrPage);
        const sidebar = ctx.findFirst(w => w instanceof SidebarView);
        const rowTemps = ctx.findWidgets(w => w.get_css_classes().includes('city-temp'), sidebar)
            .map(l => l.label);

        check('AC-1: first-content has contentSource=cache while transport.resolvedCount()===0',
            fcMark?.contentSource === 'cache'
            && fcMark?.cityId === 'city-blr'
            && transport.resolvedCount() === 0,
            JSON.stringify({ fcMark, resolved: transport.resolvedCount() }));

        check('AC-1: hero, 8 day tiles, chart labels, age stamp, and all sidebar rows populated from cache',
            heroTemp?.label && heroTemp.label !== '—'
            && dayTiles.length === 8
            && zone?.lastLabels?.length > 0
            && heroUpdated?.label.includes('5 min ago')
            && rowTemps.length === 4 && rowTemps.every(t => t && t !== '—'),
            JSON.stringify({ hero: heroTemp?.label, tiles: dayTiles.length, upd: heroUpdated?.label, rowTemps }));

        const visibleDots = ctx.findWidgets(
            w => w.get_css_classes().some(c => c.startsWith('adv-dot-s')) && w.get_visible(), window);
        const visibleSlabs = ctx.findWidgets(
            w => w instanceof Adw.ExpanderRow && w.get_visible(), blrPage);
        check('AC-1: expired cached alert shows zero severity dots and zero advisory slabs',
            visibleDots.length === 0 && visibleSlabs.length === 0
            && bus.forecasts.getState('city-blr').data?.alerts?.length === 0,
            `dots=${visibleDots.length} slabs=${visibleSlabs.length}`);
    },
});
check('Journey 1 completed cleanly', r1.error === null && !r1.timedOut, r1.error ? String(r1.error) : '');

// ============================================================================
// JOURNEY 2 (AC-1): Yesterday's cache never labels yesterday as Today
// ============================================================================
section('Journey 2 (AC-1): Yesterday cache re-anchors Today; empty cache loading & cold error');

const r2 = runUiTest({
    nowMs: DEFAULT_PINNED_NOW_MS + 24 * 3600e3,
    routes: defaultFixtureRoutes({ hold: true }),
    config: {
        version: 2,
        cities: CITIES,
        activeCityId: 'city-blr',
        animateSky: false,
        animateIcons: false,
    },
    cache: buildWarmCache(DEFAULT_PINNED_NOW_MS),
    scenario: async ctx => {
        const { bus } = ctx;
        await ctx.waitForMapped();
        await ctx.waitFrames(3);
        const st = bus.forecasts.getState('city-blr');
        const blrPage = ctx.findFirst(w => w instanceof CityPage && w.city.id === 'city-blr');
        const tiles = ctx.findWidgets(w => w.get_css_classes().includes('day-tile'), blrPage);
        const firstTileLabels = tiles[0]
            ? ctx.findWidgets(w => w instanceof Gtk.Label, tiles[0]).map(l => l.label).join(' ')
            : '';
        check('AC-1: day-old cache prunes yesterday so daily[0] is 2026-11-29 and tile 0 reads Today',
            st.source === 'cache'
            && st.data?.daily?.[0]?.date === '2026-11-29'
            && firstTileLabels.includes('Today')
            && firstTileLabels.includes('29'),
            `date=${st.data?.daily?.[0]?.date} tile0=${JSON.stringify(firstTileLabels)}`);
    },
});
check('Journey 2a completed cleanly', r2.error === null && !r2.timedOut, r2.error ? String(r2.error) : '');

const r2b = runUiTest({
    nowMs: DEFAULT_PINNED_NOW_MS,
    routes: [{ match: 'api.open-meteo.com/v1/forecast', status: 503, body: 'down', hold: true }],
    config: {
        version: 2,
        cities: [CITIES[0]],
        activeCityId: 'city-blr',
        animateSky: false,
        animateIcons: false,
    },
    cache: { version: CACHE_VERSION, entries: {}, nwsPoints: {}, myLocation: null },
    scenario: async ctx => {
        const { transport } = ctx;
        await ctx.waitForMapped();
        await ctx.waitFrames(3);

        const blrPage = ctx.findFirst(w => w instanceof CityPage && w.city.id === 'city-blr');
        const adwSpinners = ctx.findWidgets(w => w instanceof Adw.Spinner && w.get_mapped(), blrPage);
        const gtkSpinners = ctx.findWidgets(w => w instanceof Gtk.Spinner, blrPage);
        check('AC-1: empty cache + held transport shows loading sky with Adw.Spinner (0 Gtk.Spinner)',
            blrPage?.skyView().scene === 'loading'
            && adwSpinners.length >= 1
            && gtkSpinners.length === 0,
            `scene=${blrPage?.skyView().scene} adw=${adwSpinners.length} gtk=${gtkSpinners.length}`);

        transport.release();
        await ctx.waitForForecasts();
        await ctx.waitFrames(3);
        const tryAgain = ctx.findFirst(
            w => w instanceof Gtk.Button && w.label === 'Try Again' && w.get_mapped(), blrPage);
        check('AC-1: failing cold transport shows error sky with Try Again button',
            blrPage?.skyView().scene === 'error' && Boolean(tryAgain),
            `scene=${blrPage?.skyView().scene} tryAgain=${Boolean(tryAgain)}`);
    },
});
check('Journey 2b completed cleanly', r2b.error === null && !r2b.timedOut, r2b.error ? String(r2b.error) : '');

// ============================================================================
// JOURNEY 3 (AC-3): Non-default v2 keys survive quit + relaunch + imperial boot
// ============================================================================
section('Journey 3 (AC-3): Non-default v2 preferences survive quit and relaunch (imperial boot)');

const r3a = runUiTest({
    nowMs: DEFAULT_PINNED_NOW_MS,
    routes: defaultFixtureRoutes(),
    config: {
        version: 2,
        cities: CITIES,
        activeCityId: 'city-blr',
        animateSky: false,
        animateIcons: false,
    },
    scenario: async ctx => {
        const { bus } = ctx;
        await ctx.waitForMapped();
        await ctx.waitForForecasts();
        bus.config.set('units', 'imperial');
        bus.config.set('backdropStyle', 'solid');
        bus.config.set('textEmboss', false);
        bus.config.set('skyFloor', true);
        bus.config.set('skyFloorScene', 'chalet');
        bus.config.set('windyThresholdKmh', 45);
        bus.config.flushSync();
        await ctx.waitFrames(2);
    },
});

const r3b = runUiTest({
    nowMs: DEFAULT_PINNED_NOW_MS,
    routes: defaultFixtureRoutes(),
    scenario: async ctx => {
        const { window, bus } = ctx;
        await ctx.waitForMapped();
        await ctx.waitForForecasts();
        await ctx.waitFrames(3);

        const disk = readConfigFile();
        const zone = ctx.findFirst(w => w instanceof HourlyZone && w.get_mapped());
        const data = bus.forecasts.getState(bus.config.activeCityId)?.data;
        const slice = daySlice(data.hourly, data.daily, 0, cityWallMs(data));
        const expectedImp = fmtTemp(slice.temp[0], 'imperial');

        check('AC-3: non-default v2 keys persist across quit + relaunch with imperial chart labels on boot',
            disk?.units === 'imperial'
            && disk?.backdropStyle === 'solid'
            && disk?.textEmboss === false
            && disk?.skyFloor === true
            && disk?.skyFloorScene === 'chalet'
            && disk?.windyThresholdKmh === 45
            && window.get_css_classes().includes('aw-flat')
            && window.get_css_classes().includes('backdrop-solid')
            && zone?.lastLabels?.includes(expectedImp),
            JSON.stringify({
                units: disk?.units, bd: disk?.backdropStyle, emboss: disk?.textEmboss,
                expectedImp, labels: zone?.lastLabels?.slice(0, 4),
            }));
    },
});
check('Journey 3 completed cleanly',
    r3a.error === null && !r3a.timedOut && r3b.error === null && !r3b.timedOut,
    String(r3a.error ?? r3b.error ?? ''));

// ============================================================================
// JOURNEY 4 (AC-4): NWS with US + non-US city, 0 repeat /points, 429 stale
// ============================================================================
section('Journey 4 (AC-4): NWS US + non-US footers, 0 repeat /points on cycle 2, 429 stale banner');

const INVALID_POINT_BODY = JSON.stringify({
    type: 'https://api.weather.gov/problems/InvalidPoint',
    title: 'Data Unavailable For Requested Point',
    status: 404,
});

let failSfGrid429 = false;
const nwsRoutes = [
    {
        match: url => url.includes('api.weather.gov/points/37.7749,-122.4194'),
        file: `${PROV_FIX}/noaa-nws/san-francisco/points.json`,
    },
    {
        match: 'api.weather.gov/points/',
        status: 404,
        body: INVALID_POINT_BODY,
        headers: { 'Content-Type': 'application/problem+json' },
    },
    {
        match: url => failSfGrid429 && url.includes('api.weather.gov/gridpoints/'),
        status: 429,
        body: 'rate limited',
    },
    { match: 'api.weather.gov/gridpoints/MTR/85,105/forecast/hourly', file: `${PROV_FIX}/noaa-nws/san-francisco/hourly.json` },
    { match: 'api.weather.gov/gridpoints/MTR/85,105/forecast', file: `${PROV_FIX}/noaa-nws/san-francisco/daily.json` },
    { match: 'api.weather.gov/stations/KSFO/observations/latest', file: `${PROV_FIX}/noaa-nws/san-francisco/obs.json` },
    { match: 'api.weather.gov/gridpoints/MTR/85,105/stations', file: `${PROV_FIX}/noaa-nws/san-francisco/stations.json` },
    ...defaultFixtureRoutes(),
];

const r4 = runUiTest({
    nowMs: DEFAULT_PINNED_NOW_MS,
    routes: nwsRoutes,
    config: {
        version: 2,
        provider: 'noaa-nws',
        cities: [CITIES[1], CITIES[3]], // SF (US) + Tokyo (non-US)
        activeCityId: 'city-sf',
        animateSky: false,
        animateIcons: false,
    },
    cache: { version: CACHE_VERSION, entries: {}, nwsPoints: {}, myLocation: null },
    scenario: async ctx => {
        const { bus, transport } = ctx;
        await ctx.waitForMapped();
        await ctx.waitForForecasts();
        await ctx.waitFrames(3);

        const pointsAfterCycle1 = transport.requestsTo('api.weather.gov/points/').length;
        const sfPage = ctx.findFirst(w => w instanceof CityPage && w.city.id === 'city-sf');
        const sfFooter = ctx.findFirst(w => w.get_css_classes().includes('attribution-footer'), sfPage);

        bus.config.setActiveCity('city-tyo');
        await ctx.waitFrames(3);
        const tyoPage = ctx.findFirst(w => w instanceof CityPage && w.city.id === 'city-tyo');
        const tyoFooter = ctx.findFirst(w => w.get_css_classes().includes('attribution-footer'), tyoPage);

        check('AC-4: US SF shows NOAA footer and non-US Tokyo shows Open-Meteo fallback footer with error=null',
            sfFooter?.label === 'Forecast by NOAA National Weather Service'
            && tyoFooter?.label === 'Forecast by Open-Meteo.com (outside NWS coverage)'
            && bus.forecasts.getState('city-tyo').error === null
            && pointsAfterCycle1 === 2,
            JSON.stringify({ sf: sfFooter?.label, tyo: tyoFooter?.label, points: pointsAfterCycle1 }));

        // Cycle 2: forced refresh -> 0 new /points calls!
        await bus.forecasts.kick(null, true);
        await ctx.waitForForecasts();
        const pointsAfterCycle2 = transport.requestsTo('api.weather.gov/points/').length;
        check('AC-4: cycle 2 issues zero repeat /points calls',
            pointsAfterCycle2 === pointsAfterCycle1,
            `c1=${pointsAfterCycle1} c2=${pointsAfterCycle2}`);

        // HTTP 429 on US SF -> stale banner, NOAA footer kept, zero Open-Meteo calls for SF
        bus.config.setActiveCity('city-sf');
        await ctx.waitFrames(2);
        const omSfBefore = transport.requestsTo(u => u.includes('api.open-meteo.com') && u.includes('37.77')).length;
        failSfGrid429 = true;
        await bus.forecasts.kick('city-sf', true);
        await ctx.waitForForecasts();
        await ctx.waitFrames(2);
        failSfGrid429 = false;

        const banner = ctx.findFirst(w => w.get_css_classes().includes('warning-banner'), sfPage);
        const bannerLbl = ctx.findFirst(w => w instanceof Gtk.Label, banner);
        const omSfAfter = transport.requestsTo(u => u.includes('api.open-meteo.com') && u.includes('37.77')).length;
        check('AC-4: HTTP 429 on US city shows stale banner, keeps NOAA footer, never falls back to Open-Meteo',
            banner?.get_visible() === true
            && bannerLbl?.label.includes('api.weather.gov')
            && sfFooter?.label === 'Forecast by NOAA National Weather Service'
            && omSfAfter === omSfBefore,
            JSON.stringify({ vis: banner?.get_visible(), msg: bannerLbl?.label, footer: sfFooter?.label }));
    },
});
check('Journey 4 completed cleanly', r4.error === null && !r4.timedOut, r4.error ? String(r4.error) : '');

// ============================================================================
// JOURNEY 5 (AC-10): Every SHORTCUTS row (app + local), Shortcuts dialog,
//                    pseudo-locale (390 & 1040), and RTL mirroring
// ============================================================================
section('Journey 5 (AC-10): Full SHORTCUTS table (app+local), Shortcuts dialog, pseudo-locale, RTL');

const r5 = runUiTest({
    nowMs: DEFAULT_PINNED_NOW_MS,
    routes: defaultFixtureRoutes(),
    config: {
        version: 2,
        cities: CITIES,
        activeCityId: 'city-blr',
        animateSky: false,
        animateIcons: false,
    },
    scenario: async ctx => {
        const { app, window } = ctx;
        await ctx.waitForMapped();
        await ctx.waitForForecasts();
        await ctx.waitFrames(3);

        // 1. Every scope: 'app' row resolves via app.get_actions_for_accel(accel)
        const missingAppAccels = [];
        for (const row of SHORTCUTS) {
            if (row.scope !== 'app') continue;
            for (const accel of row.accels) {
                const actions = app.get_actions_for_accel(accel);
                if (!actions.includes(row.action))
                    missingAppAccels.push(`${accel}->${row.action} (got ${actions.join(',')})`);
            }
        }
        check('REGRESSION LOCK (Shortcuts): every scope=app SHORTCUTS row resolves in app.get_actions_for_accel',
            missingAppAccels.length === 0,
            missingAppAccels.join('; '));

        // 2. Every scope: 'local' row exists on its widget & activating it has effect
        const sidebar = ctx.findFirst(w => w instanceof SidebarView);
        const zone = ctx.findFirst(w => w instanceof HourlyZone && w.get_mapped());

        // win.organize-exit exits organize mode
        window.activate_action('organize', null);
        await ctx.waitFrames(2);
        const inOrg = sidebar.organizing === true;
        window.activate_action('organize-exit', null);
        await ctx.waitFrames(2);
        const exitedOrg = sidebar.organizing === false;

        // chart.cursor-first / next / last / prev move cursor_hour
        zone.activate_action('chart.cursor-first', null);
        const cFirst = zone.cursor_hour;
        zone.activate_action('chart.cursor-next', null);
        const cNext = zone.cursor_hour;
        zone.activate_action('chart.cursor-last', null);
        const cLast = zone.cursor_hour;
        zone.activate_action('chart.cursor-prev', null);
        const cPrev = zone.cursor_hour;

        check('REGRESSION LOCK (Shortcuts): every scope=local SHORTCUTS action exists and takes effect',
            inOrg && exitedOrg
            && cFirst === 0 && cNext === 1 && cLast > 1 && cPrev === cLast - 1,
            JSON.stringify({ inOrg, exitedOrg, cFirst, cNext, cLast, cPrev }));

        // 3. Shortcuts dialog lists every SHORTCUTS row & section group
        window.activate_action('shortcuts', null);
        await ctx.waitFrames(3);
        const scDlg = window.get_visible_dialog();
        const scLabels = new Set(
            scDlg ? ctx.findWidgets(w => w instanceof Gtk.Label, scDlg).map(l => l.label) : []);
        const expectedTitles = SHORTCUTS.map(r => (r.titleVars ? fmt(r.title, r.titleVars) : r.title));
        const expectedGroups = [...new Set(SHORTCUTS.map(r => r.group))];
        const missingTitles = expectedTitles.filter(t => !scLabels.has(t));
        const missingGroups = expectedGroups.filter(g => !scLabels.has(g));
        check('REGRESSION LOCK (Shortcuts): Adw.ShortcutsDialog lists every row from SHORTCUTS',
            scDlg instanceof Adw.ShortcutsDialog
            && missingTitles.length === 0
            && missingGroups.length === 0,
            `dlg=${scDlg?.constructor?.name} missingTitles=${JSON.stringify(missingTitles)} missingGroups=${JSON.stringify(missingGroups)} totalLabels=${scLabels.size}`);
        scDlg?.close();
        await ctx.waitFrames(2);

        // 4. RTL mirroring (split view, hero, chart axis, pills & steppers, plates)
        Gtk.Widget.set_default_direction(Gtk.TextDirection.RTL);
        try {
            await ctx.resize(1040, 740, { settleMs: 140 });
            const closeBtn = ctx.findFirst(w => w.get_css_classes().includes('win-close'));
            const closeRect = widgetRectInRoot(closeBtn, window);
            const sidebarRect = widgetRectInRoot(sidebar, window);
            const page = ctx.findFirst(w => w instanceof CityPage && w.get_mapped());
            const pageRect = widgetRectInRoot(page, window);
            const heroTempLbl = ctx.findFirst(w => w.get_css_classes().includes('hero-temp'), page);
            const heroClockLbl = ctx.findFirst(w => w.get_css_classes().includes('hero-clock'), page);
            const tempRect = widgetRectInRoot(heroTempLbl, window);
            const clockRect = widgetRectInRoot(heroClockLbl, window);
            check('AC-10 RTL: split view mirrors (sidebar right of page) and close plate sits top-left',
                Boolean(closeRect) && Boolean(sidebarRect) && Boolean(pageRect)
                && closeRect.x < window.get_width() / 2
                && sidebarRect.x > pageRect.x,
                JSON.stringify({ winW: window.get_width(), closeX: closeRect?.x, sideX: sidebarRect?.x, pageX: pageRect?.x }));

            check('AC-10 RTL: hero mirrors (temperature right of clock)',
                Boolean(tempRect) && Boolean(clockRect)
                && tempRect.x > clockRect.x,
                JSON.stringify({ tempRect, clockRect }));

            // Chart axis mirroring in RTL: earlier hours sit on the right, later on the left.
            const activeData = ctx.bus.forecasts.getState('city-blr')?.data;
            const rtlSlice = daySlice(activeData.hourly, activeData.daily, 0, cityWallMs(activeData));
            const rtlGeom = chartGeometry(600, 170, rtlSlice.time.length, { rtl: true });
            const idxLeft = hourAtX(rtlGeom.plotLeft + 2, 600, rtlSlice, true);
            const idxRight = hourAtX(rtlGeom.plotRight - 2, 600, rtlSlice, true);
            check('AC-10 RTL: chart axis mirrors (xOf(0) > xOf(last) and left x maps to later hour)',
                rtlGeom.xOf(0) > rtlGeom.xOf(rtlSlice.time.length - 1)
                && idxLeft > idxRight,
                JSON.stringify({ x0: rtlGeom.xOf(0), xEnd: rtlGeom.xOf(rtlSlice.time.length - 1), idxLeft, idxRight }));

            // Hourly pills & steppers mirror in RTL (prev/Earlier on right, next/Later on left).
            ctx.bus.config.set('hourlyView', 'rich-pills');
            await ctx.waitFrames(3);
            const navBtns = ctx.findWidgets(w => w.get_css_classes().includes('hour-nav') && w.get_mapped(), page);
            const earlierBtn = navBtns.find(b => b.get_icon_name?.() === 'go-previous-symbolic');
            const laterBtn = navBtns.find(b => b.get_icon_name?.() === 'go-next-symbolic');
            const earlierRect = widgetRectInRoot(earlierBtn, window);
            const laterRect = widgetRectInRoot(laterBtn, window);
            check('AC-10 RTL: hourly pills steppers mirror (Earlier right of Later)',
                Boolean(earlierRect) && Boolean(laterRect)
                && earlierRect.x > laterRect.x,
                JSON.stringify({ earlierRect, laterRect }));
            ctx.bus.config.set('hourlyView', 'chart');
            await ctx.waitFrames(2);

            await ctx.resize(390, 844, { settleMs: 140 });
            const split = ctx.findFirst(w => w instanceof Adw.NavigationSplitView);
            split?.set_show_content(true);
            await ctx.waitFrames(3);
            const backBtn = ctx.findFirst(w => w.get_css_classes().includes('back-plate'));
            const backRect = widgetRectInRoot(backBtn, window);
            check('AC-10 RTL narrow: back plate mirrors to top-right',
                Boolean(backRect) && backRect.x > window.get_width() / 2,
                JSON.stringify({ winW: window.get_width(), backRect }));
        } finally {
            Gtk.Widget.set_default_direction(Gtk.TextDirection.LTR);
            ctx.bus.config.set('hourlyView', 'chart');
            await ctx.resize(1040, 740, { settleMs: 120 });
        }

        // 5. Pseudo-locale width check at 1040 and 390
        installPseudoLocale({ expansion: 0.3 });
        try {
            for (const [w, h] of [[1040, 740], [390, 844]]) {
                await ctx.resize(w, h, { settleMs: 140 });
                const split = ctx.findFirst(w2 => w2 instanceof Adw.NavigationSplitView);
                if (w <= 600 && split) split.set_show_content(true);
                await ctx.waitFrames(3);
                const overwide = [];
                for (const lbl of ctx.findWidgets(el => el instanceof Gtk.Label && el.get_mapped(), window)) {
                    const parent = lbl.get_parent();
                    if (!parent || !parent.get_mapped()) continue;
                    const la = lbl.get_allocation();
                    const pa = parent.get_allocation();
                    if (pa.width > 0 && la.width > pa.width + 2)
                        overwide.push(`${JSON.stringify(lbl.label.slice(0, 24))}:${la.width}>${pa.width}`);
                }
                check(`AC-10 pseudo-locale (${w}x${h}): no label allocated wider than parent`,
                    overwide.length === 0,
                    overwide.slice(0, 5).join('; '));
            }
        } finally {
            uninstallPseudoLocale();
        }
    },
});
check('Journey 5 completed cleanly', r5.error === null && !r5.timedOut, r5.error ? String(r5.error) : '');

// ============================================================================
// JOURNEY 6 (Cross-Feature E2E): Add City, Preferences, My Location (@me),
//           provider/model switch, sidebar management, breakpoints, screenshots
// ============================================================================
section('Journey 6 (Cross-Feature E2E): Add City, Prefs, @me, Provider/Model, Sidebar, Breakpoints, Matrix');

const BERLIN_GEO_JSON = {
    results: [
        {
            id: 2950159,
            name: 'Berlin',
            latitude: 52.52437,
            longitude: 13.41053,
            country_code: 'DE',
            country: 'Germany',
            admin1: 'State of Berlin',
            timezone: 'Europe/Berlin',
        },
    ],
};
const BERLIN_FORECAST = readJson(`${DEF_FIX}/london.json`);
BERLIN_FORECAST.timezone = 'Europe/Berlin';
BERLIN_FORECAST.utc_offset_seconds = 3600;

let holdMetFirst = false;
const e2eRoutes = [
    {
        match: url => url.includes('geocoding-api.open-meteo.com/v1/search') && url.includes('berlin'),
        json: BERLIN_GEO_JSON,
    },
    {
        match: url => url.includes('api.open-meteo.com/v1/forecast') && url.includes('latitude=52.52'),
        json: BERLIN_FORECAST,
    },
    {
        match: url => holdMetFirst && url.includes('api.met.no/weatherapi/locationforecast'),
        file: `${PROV_FIX}/met-norway/tokyo.json`,
        hold: true,
    },
    {
        match: 'api.met.no/weatherapi/locationforecast',
        file: `${PROV_FIX}/met-norway/tokyo.json`,
    },
    { match: IPINFO_API, file: `${LOC_FIX}/ipinfo-sf.json` },
    { match: REVERSE_GEOCODE_API, file: `${LOC_FIX}/reverse-geocode-sf.json` },
    ...defaultFixtureRoutes(),
];

const r6 = runUiTest({
    nowMs: DEFAULT_PINNED_NOW_MS,
    routes: e2eRoutes,
    config: {
        version: 2,
        cities: [CITIES[0], CITIES[2], CITIES[3]], // Bengaluru, London, Tokyo (SF not saved so @me is distinct)
        activeCityId: 'city-blr',
        autoLocation: false,
        provider: 'open-meteo',
        omModel: 'best_match',
        animateSky: false,
        animateIcons: false,
    },
    cache: { version: CACHE_VERSION, entries: {}, nwsPoints: {}, myLocation: null },
    scenario: async ctx => {
        const { window, bus, transport } = ctx;
        await ctx.waitForMapped();
        await ctx.waitForForecasts();
        await ctx.waitFrames(3);

        const sidebar = ctx.findFirst(w => w instanceof SidebarView);
        const split = ctx.findFirst(w => w instanceof Adw.NavigationSplitView);

        // ---- 1. Add City via AddCityDialog + duplicate guard ----------------
        window.activate_action('add-city', null);
        await ctx.waitFrames(3);
        const addDlg = window.get_visible_dialog();
        check('E2E Add City: win.add-city presents AddCityDialog',
            addDlg instanceof AddCityDialog,
            `dlg=${addDlg?.constructor?.name}`);
        if (addDlg instanceof AddCityDialog) {
            addDlg.searchEntry.set_text('berlin');
            addDlg.searchEntry.emit('entry-activated');
            await ctx.waitFor(
                () => addDlg.resultsList.visible
                    && ctx.findWidgets(w => w instanceof Adw.ActionRow, addDlg.resultsList).length > 0,
                { timeoutMs: 5000, label: 'AddCity Berlin search results' });
            const berlinRow = ctx.findFirst(w => w instanceof Adw.ActionRow, addDlg.resultsList);
            berlinRow.activate();
            await ctx.waitForForecasts();
            await ctx.waitFrames(3);
        }

        const berlinCity = bus.config.cities.find(c => c.name === 'Berlin');
        check('E2E Add City: Berlin added, activated, and forecast loaded',
            Boolean(berlinCity)
            && bus.config.activeCityId === berlinCity?.id
            && Boolean(bus.forecasts.getState(berlinCity.id)?.data)
            && Boolean(sidebar.rowFor(berlinCity.id)),
            JSON.stringify({ id: berlinCity?.id, active: bus.config.activeCityId }));

        // Re-open AddCityDialog and verify duplicate guard marks Berlin as Added
        window.activate_action('add-city', null);
        await ctx.waitFrames(3);
        const addDlg2 = window.get_visible_dialog();
        let dupMarked = false;
        if (addDlg2 instanceof AddCityDialog) {
            addDlg2.searchEntry.set_text('berlin');
            addDlg2.searchEntry.emit('entry-activated');
            await ctx.waitFor(
                () => addDlg2.resultsList.visible
                    && ctx.findWidgets(w => w instanceof Adw.ActionRow, addDlg2.resultsList).length > 0,
                { timeoutMs: 5000, label: 'AddCity duplicate check' });
            const dupRow = ctx.findFirst(w => w instanceof Adw.ActionRow, addDlg2.resultsList);
            const addedPill = ctx.findFirst(w => w.get_css_classes().includes('added-pill'), dupRow);
            dupMarked = Boolean(dupRow && !dupRow.get_sensitive() && addedPill);
            addDlg2.force_close();
            await ctx.waitFrames(2);
        }
        check('E2E Add City: duplicate search marks Berlin with insensitive Added pill', dupMarked);

        // ---- 2. Preferences: My Location (@me) + Provider/Model switch ------
        window.activate_action('preferences', null);
        await ctx.waitFrames(3);
        const prefsDlg = window.get_visible_dialog();
        const pc = prefsDlg?.controls;
        check('E2E Prefs: win.preferences opens Adw.PreferencesDialog',
            prefsDlg instanceof Adw.PreferencesDialog && Boolean(pc));

        if (pc) {
            // Enable My Location -> resolves via IP + reverse geocode and auto-fetches @me
            pc.autoLocRow.active = true;
            await ctx.waitFor(() => {
                const st = bus.forecasts.getState(MY_LOCATION_ID);
                return bus.location.state.status === 'ready' && Boolean(st?.data) && !st.fetching;
            }, { timeoutMs: 12_000, label: '@me auto-location & forecast' });
            await ctx.waitFrames(3);

            const meRow = sidebar.rowFor(MY_LOCATION_ID);
            check('E2E My Location: enabling in Prefs pins @me and fetches forecast automatically',
                bus.config.autoLocation === true
                && bus.location.city()?.id === MY_LOCATION_ID
                && Boolean(meRow)
                && meRow.tempText !== '—',
                JSON.stringify({ status: bus.location.state.status, temp: meRow?.tempText }));

            // Switch provider to MET Norway with first response held -> loading state then MET footer
            holdMetFirst = true;
            pc.providerRow.selected = 1; // met-norway
            await ctx.waitFor(() => transport.heldCount() > 0, { timeoutMs: 5000, label: 'held MET Norway fetch' });
            await ctx.waitFrames(2);
            const activePg = ctx.findFirst(w => w instanceof CityPage && w.city.id === bus.config.activeCityId);
            const wentLoading = activePg?.skyView().scene === 'loading';
            holdMetFirst = false;
            transport.release();
            await ctx.waitForForecasts();
            await ctx.waitFrames(3);
            const metFooter = ctx.findFirst(w => w.get_css_classes().includes('attribution-footer'), activePg);
            check('E2E Provider switch: switching to MET Norway enters loading and renders MET footer',
                wentLoading && metFooter?.label === 'Forecast by MET Norway (CC BY-SA 4.0)',
                JSON.stringify({ wentLoading, footer: metFooter?.label }));

            // Switch back to Open-Meteo with ecmwf_ifs model
            const omModelReqsBefore = transport.requestsTo(u => u.includes('models=ecmwf_ifs')).length;
            pc.providerRow.selected = 0; // open-meteo
            await ctx.waitForForecasts();
            pc.omModelRow.selected = 1; // ecmwf_ifs
            await ctx.waitForForecasts();
            await ctx.waitFrames(2);
            const omModelReqsAfter = transport.requestsTo(u => u.includes('models=ecmwf_ifs')).length;
            const omFooter = ctx.findFirst(w => w.get_css_classes().includes('attribution-footer'), activePg);
            check('E2E Model switch: selecting ecmwf_ifs fetches model and renders Open-Meteo footer',
                bus.config.provider === 'open-meteo'
                && bus.config.omModel === 'ecmwf_ifs'
                && omModelReqsAfter > omModelReqsBefore
                && omFooter?.label?.includes('Open-Meteo.com'),
                JSON.stringify({ reqs: omModelReqsAfter - omModelReqsBefore, footer: omFooter?.label }));

            prefsDlg.force_close();
            await ctx.waitFrames(2);
        }

        // ---- 3. Sidebar: Filter, Organize, Keyboard Reorder, Remove + Undo --
        window.activate_action('filter', null);
        await ctx.waitFrames(2);
        const searchEntry = ctx.findFirst(w => w instanceof Gtk.SearchEntry, sidebar);
        searchEntry?.set_text('Ber');
        await ctx.waitFrames(2);
        const berlinVis = sidebar.rowFor(berlinCity.id)?.get_mapped() === true;
        const blrHidden = sidebar.rowFor('city-blr')?.get_mapped() === false;
        check('E2E Sidebar filter: typing "Ber" shows Berlin and hides Bengaluru',
            sidebar.filterText === 'Ber' && berlinVis && blrHidden,
            `filter=${sidebar.filterText} berlinVis=${berlinVis} blrHidden=${blrHidden}`);
        searchEntry?.set_text('');
        window.activate_action('filter', null);
        await ctx.waitFrames(2);

        // Organize + keyboard move up/down + remove + Undo
        window.activate_action('organize', null);
        await ctx.waitFrames(2);
        bus.config.setActiveCity(berlinCity.id);
        await ctx.waitFrames(2);
        const idxBefore = bus.config.cities.findIndex(c => c.id === berlinCity.id);
        window.activate_action('move-city-up', null);
        await ctx.waitFrames(2);
        const idxUp = bus.config.cities.findIndex(c => c.id === berlinCity.id);
        window.activate_action('move-city-down', null);
        await ctx.waitFrames(2);
        const idxDown = bus.config.cities.findIndex(c => c.id === berlinCity.id);
        check('E2E Sidebar organize: move-city-up/down reorders saved city cleanly',
            sidebar.organizing === true && idxUp === idxBefore - 1 && idxDown === idxBefore,
            JSON.stringify({ idxBefore, idxUp, idxDown }));

        const removeBtn = ctx.findFirst(
            w => w.get_css_classes().includes('city-remove-pill'),
            sidebar.rowFor(berlinCity.id));
        removeBtn?.emit('clicked');
        await ctx.waitFrames(2);
        const removedOk = !bus.config.cityById(berlinCity.id) && bus.undo.pending;
        bus.undo.undo();
        await ctx.waitFrames(2);
        const restoredIdx = bus.config.cities.findIndex(c => c.id === berlinCity.id);
        const restoredHasData = Boolean(bus.forecasts.getState(berlinCity.id)?.data);
        check('E2E Sidebar remove + Undo: restores Berlin at original index with cached forecast',
            removedOk && restoredIdx === idxBefore && restoredHasData,
            JSON.stringify({ removedOk, restoredIdx, idxBefore, restoredHasData }));

        window.activate_action('organize-exit', null);
        await ctx.waitFrames(2);

        // ---- 4. Window Breakpoints + Light/Dark Screenshot Matrix (AC-6/12) -
        const styleMgr = Adw.StyleManager.get_default();
        const fullMatrix = GLib.getenv('WG_JOURNEY_SHOTS') === '1';
        const bpChecks = [];
        const shotPaths = [];

        const takeShot = name => {
            const res = ctx.screenshot(name);
            const exists = res.ok && GLib.file_test(name, GLib.FileTest.EXISTS);
            if (exists) shotPaths.push(name);
            return exists;
        };

        const bpSpec = [
            [390, 844, true, 'narrow'],
            [600, 844, true, 'narrow'],
            [1040, 740, false, 'medium'],
            [1440, 900, false, 'wide'],
        ];
        try {
            for (const [schemeName, scheme] of [
                ['dark', Adw.ColorScheme.FORCE_DARK],
                ['light', Adw.ColorScheme.FORCE_LIGHT],
            ]) {
                styleMgr.set_color_scheme(scheme);
                for (const [w, h, wantCollapsed, wantTier] of bpSpec) {
                    await ctx.resize(w, h, { settleMs: 140 });
                    if (wantCollapsed && split) split.set_show_content(true);
                    await ctx.waitFrames(2);
                    if (schemeName === 'dark') {
                        const ok = split.collapsed === wantCollapsed && bus.layout.tier === wantTier;
                        bpChecks.push(`${w}:${ok ? 'ok' : `c=${split.collapsed}/t=${bus.layout.tier}`}`);
                    }
                    takeShot(`journey-forecast-${w}-${schemeName}.png`);
                    if (fullMatrix || w === 1040) {
                        // Day preview screen
                        const pg = ctx.findFirst(el => el instanceof CityPage && el.city.id === bus.config.activeCityId);
                        const tiles = ctx.findWidgets(el => el.get_css_classes().includes('day-tile'), pg);
                        tiles[2]?.set_active(true);
                        await ctx.waitFrames(2);
                        takeShot(`journey-day-advisories-${w}-${schemeName}.png`);
                        tiles[0]?.set_active(true);
                        await ctx.waitFrames(1);

                        // Organize screen
                        if (wantCollapsed && split) split.set_show_content(false);
                        window.activate_action('organize', null);
                        await ctx.waitFrames(2);
                        takeShot(`journey-organize-${w}-${schemeName}.png`);
                        window.activate_action('organize-exit', null);
                        await ctx.waitFrames(1);

                        // Add City dialog screen
                        window.activate_action('add-city', null);
                        await ctx.waitFrames(2);
                        takeShot(`journey-add-city-${w}-${schemeName}.png`);
                        window.get_visible_dialog()?.force_close();
                        await ctx.waitFrames(1);

                        // Preferences dialog screen
                        window.activate_action('preferences', null);
                        await ctx.waitFrames(2);
                        takeShot(`journey-preferences-${w}-${schemeName}.png`);
                        window.get_visible_dialog()?.force_close();
                        await ctx.waitFrames(1);
                    }
                }
            }
        } finally {
            styleMgr.set_color_scheme(Adw.ColorScheme.DEFAULT);
            await ctx.resize(1040, 740, { settleMs: 120 });
        }

        check('AC-6 breakpoints: 390/600 collapse (narrow), 1040 medium split, 1440 wide split',
            bpChecks.length === 4 && bpChecks.every(s => s.endsWith(':ok')),
            bpChecks.join(', '));
        const expectedMinShots = fullMatrix ? 40 : 16;
        check('AC-6/AC-12 screenshot matrix: PNGs captured across widths and light/dark themes',
            shotPaths.length >= expectedMinShots,
            `captured=${shotPaths.length} expected>=${expectedMinShots}`);
    },
});
check('Journey 6 completed cleanly', r6.error === null && !r6.timedOut, r6.error ? String(r6.error) : '');

finish('T1 JOURNEYS');
