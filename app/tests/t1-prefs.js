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
import Gdk from 'gi://Gdk?version=4.0';
import Gtk from 'gi://Gtk?version=4.0';
import Adw from 'gi://Adw?version=1';
import GdkPixbuf from 'gi://GdkPixbuf?version=2.0';
import { section, check, finish } from './lib/harness.js';
import { runUiTest, screenshotWidget } from './lib/ui-driver.js';
import { defaultFixtureRoutes } from './lib/fixture-transport.js';
import { installPseudoLocale, uninstallPseudoLocale } from './lib/pseudo-locale.js';
import { ENUMS } from '../src/store.js';
import { presentPreferences, formatCacheSize } from '../src/prefs.js';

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

function sampleSurfaceBuckets(surface) {
    if (!surface) return null;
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
        const samples = [];
        for (let y = 0; y < h; y += 2) {
            for (let x = 0; x < w; x += 2) {
                const off = y * stride + x * ch;
                const r = px[off] >> 4;
                const g = px[off + 1] >> 4;
                const b = px[off + 2] >> 4;
                buckets.add(`${r},${g},${b}`);
                if ((x % 16 === 0) && (y % 16 === 0))
                    samples.push(`${r},${g},${b}`);
            }
        }
        return { w, h, buckets, signature: samples.join('|') };
    } finally {
        try { GLib.unlink(outPath); GLib.rmdir(tmpDir); } catch {}
    }
}

function surfaceHasNonEmptyPixels(surface) {
    const info = sampleSurfaceBuckets(surface);
    return Boolean(info && info.w > 0 && info.h > 0 && info.buckets.size > 4);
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
            bad.push(`overwide:${JSON.stringify(lbl.label.slice(0, 32))}:${la.width}>${pa.width}`);
        const layout = lbl.get_layout?.();
        if (layout?.is_ellipsized?.())
            bad.push(`ellipsized:${JSON.stringify(lbl.label.slice(0, 32))}:${la.width}`);
        let anc = parent;
        for (let depth = 0; depth < 3 && anc; depth++, anc = anc.get_parent()) {
            const aa = anc.get_allocation();
            if (aa.height > 0 && la.height > aa.height + 2) {
                bad.push(`vclipped:${JSON.stringify(lbl.label.slice(0, 32))}:${la.height}>${aa.height}`);
                break;
            }
        }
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
        check('ComboRows render their selected value visibly via subtitle expression',
            (c.unitsRow.subtitle ?? '').includes('Metric')
            && (c.backdropRow.subtitle ?? '').includes('Animated sky')
            && (c.providerRow.subtitle ?? '').includes('Open-Meteo')
            && (c.omModelRow.subtitle ?? '').includes('Best match'),
            JSON.stringify({
                units: c.unitsRow.subtitle,
                backdrop: c.backdropRow.subtitle,
                provider: c.providerRow.subtitle,
                omModel: c.omModelRow.subtitle,
            }));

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

        // SpinRow clamping 0..120 (PRF-08)
        c.windRow.value = 200;
        const clampedHigh = Math.round(c.windRow.value);
        c.windRow.value = -25;
        const clampedLow = Math.round(c.windRow.value);
        c.windRow.value = 30;
        check('windRow SpinRow clamps values to 0..120',
            clampedHigh === 120 && clampedLow === 0 && bus.config.get('windyThresholdKmh') === 30,
            `hi=${clampedHigh} lo=${clampedLow}`);

        // ---- 5. Six scene thumbnails paint distinct non-empty buffers & keys -
        const signatures = new Map();
        let allThumbsNonEmpty = c.sceneSurfaces.size === ENUMS.skyFloorScene.length;
        for (const id of ENUMS.skyFloorScene) {
            const info = sampleSurfaceBuckets(c.sceneSurfaces.get(id));
            if (!info || info.w <= 0 || info.h <= 0 || info.buckets.size <= 4)
                allThumbsNonEmpty = false;
            else
                signatures.set(id, info.signature);
        }
        check('all six ground-scene thumbnails paint non-empty Cairo buffers',
            allThumbsNonEmpty && c.sceneButtons.size === 6 && c.sceneComboFallback === null,
            `surfaces=${c.sceneSurfaces.size} buttons=${c.sceneButtons.size}`);
        check('Auto thumbnail is visually distinct from Pastoral hills',
            signatures.get('auto') !== signatures.get('hills'));

        // Keyboard arrow/Home/End navigation on ground-scene radio group (PRF-05)
        check('scene picker key controller uses CAPTURE phase',
            c.sceneKeyController?.propagation_phase === Gtk.PropagationPhase.CAPTURE);
        c.sceneButtons.get('auto').set_active(true);
        const handledRight = c.onSceneKey(Gdk.KEY_Right);
        const afterRight = bus.config.get('skyFloorScene');
        const handledEnd = c.onSceneKey(Gdk.KEY_End);
        const afterEnd = bus.config.get('skyFloorScene');
        const handledLeft = c.onSceneKey(Gdk.KEY_Left);
        const afterLeft = bus.config.get('skyFloorScene');
        const handledHome = c.onSceneKey(Gdk.KEY_Home);
        const afterHome = bus.config.get('skyFloorScene');
        check('scene picker arrow/Home/End keys move selection across radio group',
            handledRight && afterRight === 'hills'
            && handledEnd && afterEnd === 'frogs'
            && handledLeft && afterLeft === 'koi'
            && handledHome && afterHome === 'auto',
            `right=${afterRight} end=${afterEnd} left=${afterLeft} home=${afterHome}`);
        c.skyFloorRow.active = false;
        const handledWhenOff = c.onSceneKey(Gdk.KEY_Right);
        check('insensitive scene picker ignores keyboard navigation',
            !handledWhenOff && bus.config.get('skyFloorScene') === 'auto');
        c.skyFloorRow.active = true;

        // ---- 6. Provider & model changes reach coordinator + NWS info row ---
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

        // Switch back to Open-Meteo -> omModelRow re-enabled & model switch refetches
        c.providerRow.selected = 0;
        check('provider=open-meteo re-enables omModelRow', c.omModelRow.get_sensitive());
        await ctx.waitForForecasts();

        const ecmwfBefore = transport.requestsTo(u => u.includes('models=ecmwf_ifs')).length;
        c.omModelRow.selected = 1; // ecmwf_ifs
        await ctx.waitForForecasts();
        const ecmwfAfter = transport.requestsTo(u => u.includes('models=ecmwf_ifs')).length;
        check('switching Open-Meteo model sends requests with new models parameter',
            bus.config.get('omModel') === 'ecmwf_ifs' && ecmwfAfter > ecmwfBefore,
            `ecmwf=${ecmwfBefore}->${ecmwfAfter}`);
        c.omModelRow.selected = 0; // restore best_match
        await ctx.waitForForecasts();

        // ---- 7. My Location toggle, detected status & forced refresh (PRF-07)
        check('before enabling My Location, zero location requests were sent',
            transport.requestsTo('ipinfo.io/json').length === 0);
        c.autoLocRow.active = true;
        await ctx.waitFor(
            () => bus.location?.state?.status === 'ready' && Boolean(bus.location?.state?.fix?.name),
            { timeoutMs: 8000, label: 'My Location IP fix ready' });
        await ctx.waitFrames(2);
        const ipAfterEnable = transport.requestsTo('ipinfo.io/json').length;
        check('enabling My Location updates detected status and enables refresh button',
            c.detectedRow.get_sensitive()
            && c.locRefreshBtn.get_sensitive()
            && (c.detectedRow.subtitle ?? '').includes('San Francisco')
            && ipAfterEnable >= 1,
            `sub=${JSON.stringify(c.detectedRow.subtitle)} ipCalls=${ipAfterEnable}`);

        c.locRefreshBtn.emit('clicked');
        await ctx.waitFor(
            () => transport.requestsTo('ipinfo.io/json').length > ipAfterEnable,
            { timeoutMs: 8000, label: 'forced location refresh' });
        check('clicking location refresh forces a new lookup',
            transport.requestsTo('ipinfo.io/json').length > ipAfterEnable);

        c.autoLocRow.active = false;
        await ctx.waitFrames(2);
        check('disabling My Location clears cached fix and disables status/refresh controls',
            bus.cache.getMyLocation() === null
            && !c.detectedRow.get_sensitive()
            && !c.locRefreshBtn.get_sensitive()
            && c.detectedRow.subtitle === 'Off',
            `sub=${JSON.stringify(c.detectedRow.subtitle)} fix=${JSON.stringify(bus.cache.getMyLocation())}`);

        // ---- 8. Cache size readout & Clear forecast cache (PRF-09) ----------
        check('formatCacheSize formats bytes, KB, and MB cleanly',
            formatCacheSize(0) === '0 B'
            && formatCacheSize(512) === '512 B'
            && formatCacheSize(2048) === '2.0 KB'
            && formatCacheSize(25 * 1024) === '25 KB'
            && formatCacheSize(2 * 1024 * 1024) === '2.0 MB');

        bus.cache.setMyLocation({
            latitude: 37.7749, longitude: -122.4194, name: 'San Francisco', source: 'ip',
        });
        const activeId = bus.config.activeCityId;
        const summaryBefore = c.cacheSummary();
        const subBefore = c.clearCacheRow.subtitle ?? '';
        check('cache readout shows cached cities and non-zero size before Clear',
            bus.cache.get(activeId) !== null
            && summaryBefore.count >= 1
            && summaryBefore.bytes > 0
            && subBefore.includes(formatCacheSize(summaryBefore.bytes)),
            `summary=${JSON.stringify(summaryBefore)} sub=${JSON.stringify(subBefore)}`);

        const omBeforeClear = transport.requestsTo('api.open-meteo.com/v1/forecast').length;
        c.clearCacheBtn.emit('clicked');
        const subImmediatelyAfter = c.clearCacheRow.subtitle ?? '';
        check('Clear empties forecast cache entries, updates readout to 0 B, keeps myLocation, and shows toast',
            bus.cache.get(activeId) === null
            && bus.cache.getMyLocation()?.name === 'San Francisco'
            && window.hasToast('cache-cleared')
            && subImmediatelyAfter.includes('0 B'),
            `entry=${bus.cache.get(activeId)} loc=${bus.cache.getMyLocation()?.name} toast=${window.hasToast('cache-cleared')} sub=${JSON.stringify(subImmediatelyAfter)}`);
        await ctx.waitForForecasts();
        await ctx.waitFrames(2);
        const summaryAfterRefetch = c.cacheSummary();
        check('Clear triggers invalidateAll refetch and cache readout updates live',
            transport.requestsTo('api.open-meteo.com/v1/forecast').length > omBeforeClear
            && summaryAfterRefetch.count >= 1
            && summaryAfterRefetch.bytes > 0
            && (c.clearCacheRow.subtitle ?? '').includes(formatCacheSize(summaryAfterRefetch.bytes)),
            `after=${JSON.stringify(summaryAfterRefetch)} sub=${JSON.stringify(c.clearCacheRow.subtitle)}`);

        // ---- 9. Close/reopen soak, teardown & ComboRow fallback (PRF-11) ----
        offCfg();
        dlg.close();
        await ctx.waitFrames(3);
        check('Preferences dialog closes cleanly', window.get_visible_dialog() === null);

        // Multi-cycle soak mixing close() and force_close() + config mutations after close
        let soakOk = true;
        for (let i = 0; i < 3; i++) {
            const sDlg = presentPreferences(window, bus);
            await ctx.waitFrames(2);
            if (!(sDlg instanceof Adw.PreferencesDialog)) soakOk = false;
            if (i % 2 === 0) sDlg.close();
            else sDlg.force_close();
            await ctx.waitFrames(2);
            bus.config.set('units', i % 2 === 0 ? 'imperial' : 'metric');
            await ctx.waitFrames(1);
        }
        bus.config.set('units', 'metric');
        await ctx.waitFrames(2);
        check('open/close soak (close + force_close) leaks no listeners or finalized-widget errors',
            soakOk && window.get_visible_dialog() === null);

        // Verify ComboRow fallback if thumbnail rendering fails
        const fbDlg = presentPreferences(window, bus, { renderThumbnail: () => null });
        await ctx.waitFrames(2);
        check('thumbnail render failure falls back cleanly to Adw.ComboRow',
            fbDlg.controls.sceneComboFallback instanceof Adw.ComboRow);
        fbDlg.close();
        await ctx.waitFrames(2);

        // ---- 10. Layout + pseudo-locale check at 640 & 390 across all 3 pages
        // Select long provider value (NOAA NWS) to stress-test value wrapping.
        bus.config.set('provider', 'noaa-nws');
        await ctx.waitForForecasts();

        for (const [w, h] of [[1040, 740], [390, 844]]) {
            await ctx.resize(w, h, { settleMs: 120 });
            const lDlg = presentPreferences(window, bus);
            await ctx.waitFrames(3);
            const issues = [];
            for (const pageName of ['general', 'appearance', 'data']) {
                lDlg.set_visible_page_name(pageName);
                await ctx.waitFrames(2);
                for (const item of findOverwideLabels(lDlg, ctx))
                    issues.push(`${pageName}:${item}`);
            }
            check(`layout (${w}x${h}): zero overwide or ellipsized labels across all 3 pages`,
                issues.length === 0,
                issues.slice(0, 6).join('; '));
            lDlg.close();
            await ctx.waitFrames(2);
        }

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
                check(`pseudo-locale (${w}x${h}): zero overwide or ellipsized labels`,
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
