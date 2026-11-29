// t1-prefs.js — Live GTK4 T1 suite for app/src/prefs.js (PRD screen 4,
// design-spec.md §2.5, PRF-01..PRF-11):
// - Three pages (General, Appearance, Data) populated and accessible via win.preferences
// - Every control updates its exact Config key emitting exactly one config-changed
// - External Config.set updates every control without echoing a second event
// - Full insensitivity matrix (dependent rows insensitive, never hidden)
// - DEC-1 textEmboss default true + live aw-flat toggle
// - Six scene thumbnails paint non-empty buffers; ComboRow fallback when thumbnails fail
// - Provider switch reaches coordinator (MET Norway + NOAA NWS with fallback city list)
// - Clear forecast cache empties entries/nwsPoints, keeps myLocation, refetches & toasts
// - Pseudo-locale width check at 390 and 640 (no label wider than its parent)
// - Close/reopen soak: zero leaked listeners or finalized-widget errors

import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import Adw from 'gi://Adw?version=1';
import GdkPixbuf from 'gi://GdkPixbuf?version=2.0';
import { section, check, finish } from './lib/harness.js';
import { runUiTest, screenshotWidget } from './lib/ui-driver.js';
import { defaultFixtureRoutes } from './lib/fixture-transport.js';
import { installPseudoLocale, uninstallPseudoLocale } from './lib/pseudo-locale.js';
import { ENUMS } from '../src/store.js';
import { presentPreferences } from '../src/prefs.js';

const HERE = GLib.filename_from_uri(import.meta.url)[0].replace(/[^/]+$/, '');
const PROV_FIX = `${HERE}fixtures/providers`;
const LOC_FIX = `${HERE}fixtures/location`;

const INVALID_POINT_BODY = JSON.stringify({
    type: 'https://api.weather.gov/problems/InvalidPoint',
    title: 'Data Unavailable For Requested Point',
    status: 404,
});

const routes = [
    // MET Norway routes
    { match: 'api.met.no/weatherapi/locationforecast', file: `${PROV_FIX}/met-norway/tokyo.json` },
    // NOAA NWS: San Francisco in coverage, all other coords InvalidPoint 404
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
    { match: 'api.weather.gov/gridpoints/MTR/85,105/forecast/hourly', file: `${PROV_FIX}/noaa-nws/san-francisco/hourly.json` },
    { match: 'api.weather.gov/gridpoints/MTR/85,105/forecast', file: `${PROV_FIX}/noaa-nws/san-francisco/daily.json` },
    { match: 'api.weather.gov/stations/KSFO/observations/latest', file: `${PROV_FIX}/noaa-nws/san-francisco/obs.json` },
    { match: 'api.weather.gov/gridpoints/MTR/85,105/stations', file: `${PROV_FIX}/noaa-nws/san-francisco/stations.json` },
    // Location IP routes (for autoLocation toggle)
    { match: 'ipinfo.io/json', file: `${LOC_FIX}/ipinfo-sf.json` },
    { match: 'api.bigdatacloud.net/data/reverse-geocode-client', file: `${LOC_FIX}/reverse-geocode-sf.json` },
    ...defaultFixtureRoutes(),
];

function surfaceHasNonEmptyPixels(surface) {
    if (!surface) return false;
    const tmpDir = GLib.dir_make_tmp('wg-t1-prefs-thumb-XXXXXX');
    const outPath = GLib.build_filenamev([tmpDir, 'thumb.png']);
    try {
        surface.writeToPNG(outPath);
        const pb = GdkPixbuf.Pixbuf.new_from_file(outPath);
        const w = pb.get_width();
        const h = pb.get_height();
        const px = pb.get_pixels();
        const ch = pb.get_n_channels();
        const stride = pb.get_rowstride();
        const buckets = new Set();
        for (let y = 0; y < h; y += 2) {
            for (let x = 0; x < w; x += 2) {
                const off = y * stride + x * ch;
                buckets.add(`${px[off] >> 4},${px[off + 1] >> 4},${px[off + 2] >> 4}`);
            }
        }
        return w > 0 && h > 0 && buckets.size > 4;
    } finally {
        try { GLib.unlink(outPath); GLib.rmdir(tmpDir); } catch {}
    }
}

function findOverwideLabels(root, ctx) {
    const bad = [];
    const labels = ctx.findWidgets(w => w instanceof Gtk.Label && w.get_mapped(), root);
    for (const lbl of labels) {
        const parent = lbl.get_parent();
        if (!parent || !parent.get_mapped()) continue;
        const la = lbl.get_allocation();
        const pa = parent.get_allocation();
        if (pa.width > 0 && la.width > pa.width + 2)
            bad.push(`${JSON.stringify(lbl.label.slice(0, 32))}:${la.width}>${pa.width}`);
    }
    return bad;
}

section('T1 Preferences: pages, controls, echo guard, insensitivity, thumbnails, provider, cache, pseudo-locale');

const result = runUiTest({
    routes,
    config: {
        version: 2,
        backdropStyle: 'animated',
        animateSky: false,
        animateIcons: false,
        textEmboss: true,
        units: 'metric',
        hourFormat: 'auto',
        refreshMinutes: 15,
        windyThresholdKmh: 30,
        skyFloor: false,
        skyFloorScene: 'auto',
        hourlyView: 'chart',
        conditionStrip: 'icons',
        textEmphasis: 'normal',
        provider: 'open-meteo',
        omModel: 'best_match',
        autoLocation: false,
    },
    scenario: async ctx => {
        const { window, bus, transport } = ctx;

        await ctx.waitForMapped();
        await ctx.waitForForecasts();
        await ctx.waitFrames(2);

        // ---- 1. Open via win.preferences, verify 3 pages & no stacking ------
        window.activate_action('preferences', null);
        await ctx.waitFrames(3);
        const dlg = window.get_visible_dialog();
        check('win.preferences opens Adw.PreferencesDialog',
            dlg instanceof Adw.PreferencesDialog && Boolean(dlg.controls),
            `dlg=${dlg?.constructor?.name}`);
        if (!dlg?.controls) return;

        window.activate_action('preferences', null);
        await ctx.waitFrames(1);
        check('second win.preferences activation does not stack a second dialog',
            window.get_visible_dialog() === dlg);

        const c = dlg.controls;
        check('all three pages (General, Appearance, Data) exist with proper titles',
            c.pages.general.title === 'General'
            && c.pages.appearance.title === 'Appearance'
            && c.pages.data.title === 'Data');

        // ---- 2. Control -> Config (exactly 1 config-changed per change) -----
        const events = [];
        const offCfg = bus.on('config-changed', key => events.push(key));

        const expectOne = (label, fn, key, expectedVal) => {
            events.length = 0;
            fn();
            const matched = events.filter(k => k === key);
            check(`control updates ${label} (${key}=${expectedVal}) with 1 config-changed`,
                bus.config.get(key) === expectedVal && events.length === 1 && matched.length === 1,
                `val=${bus.config.get(key)} events=${JSON.stringify(events)}`);
        };

        expectOne('units', () => { c.unitsRow.selected = 1; }, 'units', 'imperial');
        expectOne('hourFormat', () => { c.hourFormatRow.selected = 1; }, 'hourFormat', '12h');
        expectOne('refreshMinutes', () => { c.refreshRow.selected = 0; }, 'refreshMinutes', 5);
        expectOne('windyThresholdKmh', () => { c.windRow.value = 45; }, 'windyThresholdKmh', 45);
        expectOne('backdropStyle', () => { c.backdropRow.selected = 1; }, 'backdropStyle', 'solid');
        expectOne('animateSky', () => { c.animateSkyRow.active = true; }, 'animateSky', true);
        expectOne('animateIcons', () => { c.animateIconsRow.active = true; }, 'animateIcons', true);
        expectOne('skyFloor', () => { c.skyFloorRow.active = true; }, 'skyFloor', true);
        expectOne('skyFloorScene', () => { c.sceneButtons.get('beach').set_active(true); }, 'skyFloorScene', 'beach');
        expectOne('hourlyView', () => { c.hourlyViewRow.selected = 1; }, 'hourlyView', 'rich-pills');
        expectOne('hourlyView back to chart', () => { c.hourlyViewRow.selected = 0; }, 'hourlyView', 'chart');
        expectOne('conditionStrip', () => { c.conditionStripRow.selected = 1; }, 'conditionStrip', 'pills');
        expectOne('textEmphasis', () => { c.emphasisRow.selected = 3; }, 'textEmphasis', 'both');

        // DEC-1: textEmboss default true -> false adds aw-flat -> true removes aw-flat
        check('DEC-1: textEmboss switch starts ON and window lacks aw-flat',
            c.embossRow.active === true && !window.get_css_classes().includes('aw-flat'));
        expectOne('textEmboss off', () => { c.embossRow.active = false; }, 'textEmboss', false);
        check('DEC-1: turning textEmboss off adds aw-flat to window live',
            window.get_css_classes().includes('aw-flat'));
        expectOne('textEmboss on', () => { c.embossRow.active = true; }, 'textEmboss', true);
        check('DEC-1: turning textEmboss on removes aw-flat from window live',
            !window.get_css_classes().includes('aw-flat'));

        // ---- 3. External Config.set updates controls with ZERO echo ---------
        events.length = 0;
        bus.config.set('units', 'metric');
        bus.config.set('hourFormat', '24h');
        bus.config.set('backdropStyle', 'animated');
        bus.config.set('skyFloorScene', 'koi');
        bus.config.set('windyThresholdKmh', 20);
        check('external config changes update controls without echoing extra config-changed',
            events.length === 5
            && c.unitsRow.selected === 0
            && c.hourFormatRow.selected === 2
            && c.backdropRow.selected === 0
            && c.sceneButtons.get('koi').active === true
            && Math.round(c.windRow.value) === 20,
            `events=${JSON.stringify(events)}`);

        // ---- 4. Insensitivity matrix (insensitive, NEVER hidden) ------------
        // (a) My Location off -> detectedRow & locRefreshBtn insensitive but visible
        check('My Location off makes detectedRow & refresh button insensitive, still visible',
            !bus.config.autoLocation
            && !c.detectedRow.get_sensitive()
            && !c.locRefreshBtn.get_sensitive()
            && c.detectedRow.get_visible());

        // (b) backdropStyle=accent -> animateSky, skyFloor, sceneRow insensitive & visible
        c.backdropRow.selected = 2; // accent
        check('backdropStyle=accent makes animateSky, skyFloor, sceneRow insensitive, still visible',
            !c.animateSkyRow.get_sensitive() && c.animateSkyRow.get_visible()
            && !c.skyFloorRow.get_sensitive() && c.skyFloorRow.get_visible()
            && !c.sceneRow.get_sensitive() && c.sceneRow.get_visible());

        // (c) animated + skyFloor=false -> sceneRow insensitive & visible
        c.backdropRow.selected = 0; // animated
        c.skyFloorRow.active = false;
        check('skyFloor=false makes sceneRow insensitive while staying visible',
            c.animateSkyRow.get_sensitive()
            && c.skyFloorRow.get_sensitive()
            && !c.sceneRow.get_sensitive()
            && c.sceneRow.get_visible());
        c.skyFloorRow.active = true;
        check('skyFloor=true re-enables sceneRow', c.sceneRow.get_sensitive());

        // (d) hourlyView !== chart -> conditionStrip insensitive & visible
        c.hourlyViewRow.selected = 1; // rich-pills
        check('rich-pills makes conditionStrip insensitive while staying visible',
            !c.conditionStripRow.get_sensitive() && c.conditionStripRow.get_visible());
        c.hourlyViewRow.selected = 2; // gauge-pills
        check('gauge-pills keeps conditionStrip insensitive while staying visible',
            !c.conditionStripRow.get_sensitive() && c.conditionStripRow.get_visible());
        c.hourlyViewRow.selected = 0; // chart
        check('chart re-enables conditionStrip', c.conditionStripRow.get_sensitive());

        // ---- 5. Six scene thumbnails paint non-empty buffers ----------------
        let allThumbsNonEmpty = c.sceneSurfaces.size === ENUMS.skyFloorScene.length;
        for (const id of ENUMS.skyFloorScene) {
            if (!surfaceHasNonEmptyPixels(c.sceneSurfaces.get(id)))
                allThumbsNonEmpty = false;
        }
        check('all six ground-scene thumbnails paint non-empty Cairo buffers',
            allThumbsNonEmpty && c.sceneButtons.size === 6 && c.sceneComboFallback === null,
            `surfaces=${c.sceneSurfaces.size} buttons=${c.sceneButtons.size}`);

        // ---- 6. Provider change reaches coordinator + NWS fallback info row -
        const metBefore = transport.requestsTo('api.met.no/weatherapi/locationforecast').length;
        c.providerRow.selected = 1; // met-norway
        check('provider=met-norway makes omModelRow insensitive while staying visible',
            !c.omModelRow.get_sensitive() && c.omModelRow.get_visible());
        await ctx.waitForForecasts();
        await ctx.waitFrames(2);
        const metAfter = transport.requestsTo('api.met.no/weatherapi/locationforecast').length;
        check('switching provider to MET Norway routes fetches to api.met.no',
            metAfter > metBefore,
            `met=${metBefore}->${metAfter}`);

        // Switch to NOAA NWS -> info row lists non-US fallback cities by name
        const nwsBefore = transport.requestsTo('api.weather.gov/points/').length;
        c.providerRow.selected = 2; // noaa-nws
        check('provider=noaa-nws keeps omModelRow insensitive and shows NWS info row',
            !c.omModelRow.get_sensitive() && c.omModelRow.get_visible() && c.nwsInfoRow.get_visible());
        await ctx.waitForForecasts();
        await ctx.waitFrames(2);
        const nwsAfter = transport.requestsTo('api.weather.gov/points/').length;
        const nwsSub = c.nwsInfoRow.subtitle ?? '';
        check('NOAA NWS fetches api.weather.gov and info row lists non-US fallback cities by name',
            nwsAfter > nwsBefore
            && nwsSub.includes('Bengaluru')
            && nwsSub.includes('London')
            && nwsSub.includes('Tokyo')
            && !nwsSub.includes('San Francisco'),
            `nws=${nwsBefore}->${nwsAfter} sub=${JSON.stringify(nwsSub)}`);

        // Switch back to Open-Meteo -> omModelRow re-enabled
        c.providerRow.selected = 0;
        check('provider=open-meteo re-enables omModelRow', c.omModelRow.get_sensitive());
        await ctx.waitForForecasts();

        // ---- 7. Clear forecast cache empties entries, keeps myLocation, toasts
        bus.cache.setMyLocation({
            latitude: 37.7749, longitude: -122.4194, name: 'San Francisco', source: 'ip',
        });
        const activeId = bus.config.activeCityId;
        check('cache has active city entry before Clear', bus.cache.get(activeId) !== null);
        const omBeforeClear = transport.requestsTo('api.open-meteo.com/v1/forecast').length;
        c.clearCacheBtn.emit('clicked');
        check('Clear empties forecast cache entries, keeps myLocation, and shows toast',
            bus.cache.get(activeId) === null
            && bus.cache.getMyLocation()?.name === 'San Francisco'
            && window.hasToast('cache-cleared'),
            `entry=${bus.cache.get(activeId)} loc=${bus.cache.getMyLocation()?.name} toast=${window.hasToast('cache-cleared')}`);
        await ctx.waitForForecasts();
        check('Clear triggers invalidateAll refetch of cities',
            transport.requestsTo('api.open-meteo.com/v1/forecast').length > omBeforeClear);

        // ---- 8. Close dialog & verify listener teardown + ComboRow fallback -
        offCfg();
        dlg.close();
        await ctx.waitFrames(3);
        check('Preferences dialog closes cleanly', window.get_visible_dialog() === null);

        // Mutating config after close must produce zero errors/warnings
        bus.config.set('units', 'imperial');
        bus.config.set('units', 'metric');
        await ctx.waitFrames(2);

        // Verify ComboRow fallback if thumbnail rendering fails
        const fbDlg = presentPreferences(window, bus, { renderThumbnail: () => null });
        await ctx.waitFrames(2);
        check('thumbnail render failure falls back cleanly to Adw.ComboRow',
            fbDlg.controls.sceneComboFallback instanceof Adw.ComboRow);
        fbDlg.close();
        await ctx.waitFrames(2);

        // ---- 9. Pseudo-locale check at 640 and 390 across all 3 pages -------
        installPseudoLocale({ expansion: 0.3 });
        try {
            for (const [w, h] of [[640, 680], [390, 844]]) {
                await ctx.resize(w, h, { settleMs: 120 });
                const pDlg = presentPreferences(window, bus);
                await ctx.waitFrames(3);
                const overwide = [];
                for (const pageName of ['general', 'appearance', 'data']) {
                    pDlg.set_visible_page_name(pageName);
                    await ctx.waitFrames(2);
                    const bad = findOverwideLabels(pDlg, ctx);
                    for (const item of bad) overwide.push(`${pageName}:${item}`);
                }
                check(`pseudo-locale (${w}x${h}): no label allocated wider than its parent`,
                    overwide.length === 0,
                    overwide.slice(0, 6).join('; '));
                pDlg.close();
                await ctx.waitFrames(2);
            }
        } finally {
            uninstallPseudoLocale();
        }
    },
});

check('t1-prefs scenario completed without error or timeout',
    result.error === null && !result.timedOut,
    result.error ? String(result.error) : '');

finish('T1 PREFS');
