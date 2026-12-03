// t1-addcity.js — Live GTK4 T1 suite & REGRESSION LOCKS for app/src/addcity.js
// (design-doc.md §7.3, AC-2, ADD-01..ADD-10):
// - REGRESSION LOCK: win.add-city presents AddCityDialog with clean stderr
//   (no show_clear_icon crash, no Adwaita-CRITICAL)
// - REGRESSION LOCK: manual coordinate validation marks invalid rows with
//   CSS class `error`, displays alert hint, focuses first invalid row, keeps
//   dialog open; valid submit clears error, calls onPick once, closes
// - Search control anatomy (suffix flat clear button + Adw.Spinner, 0 Gtk.Spinner)
// - 350 ms debounce, immediate Enter cancelling debounce, stale reply drop
// - Saved city duplicate guard via cityKey() (exact & near-identical coords)
// - Empty-results, HTTP 503, and network error states; narrow 390px >= 44px targets
// - Close cancels pending debounce & ignores in-flight reply; open/close soak

import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import Adw from 'gi://Adw?version=1';
import { section, check, finish } from './lib/harness.js';
import { runUiTest } from './lib/ui-driver.js';
import { defaultFixtureRoutes } from './lib/fixture-transport.js';
import { AddCityDialog } from '../src/addcity.js';

const HERE = GLib.filename_from_uri(import.meta.url)[0].replace(/[^/]+$/, '');
const DEF_FIX = `${HERE}fixtures/default`;

const SF_GEO_JSON = {
    results: [
        {
            id: 5391959,
            name: 'San Francisco',
            latitude: 37.7749,
            longitude: -122.4194,
            country_code: 'US',
            country: 'United States',
            admin1: 'California',
            timezone: 'America/Los_Angeles',
        },
        {
            id: 5391960,
            name: 'San Francisco Civic',
            // Within 0.0003 deg -> rounds to identical cityKey (37775,-122419)
            latitude: 37.7752,
            longitude: -122.4191,
            country_code: 'US',
            country: 'United States',
            admin1: 'California',
            timezone: 'America/Los_Angeles',
        },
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

const SLOW_GEO_JSON = {
    results: [
        {
            id: 999999,
            name: 'Slowville',
            latitude: 10.0,
            longitude: 10.0,
            country_code: 'ZZ',
            country: 'Slowland',
            admin1: 'Slow',
            timezone: 'UTC',
        },
    ],
};

const BERLIN_FORECAST = JSON.parse(
    new TextDecoder().decode(GLib.file_get_contents(`${DEF_FIX}/london.json`)[1]));
BERLIN_FORECAST.timezone = 'Europe/Berlin';
BERLIN_FORECAST.utc_offset_seconds = 3600;

const routes = [
    {
        match: url => url.includes('geocoding-api.open-meteo.com/v1/search') && url.includes('name=slow'),
        json: SLOW_GEO_JSON,
        hold: true,
    },
    {
        match: url => url.includes('geocoding-api.open-meteo.com/v1/search') && url.includes('name=san'),
        json: SF_GEO_JSON,
    },
    {
        match: url => url.includes('geocoding-api.open-meteo.com/v1/search') && url.includes('name=zzzz'),
        json: { results: [] },
    },
    {
        match: url => url.includes('geocoding-api.open-meteo.com/v1/search') && url.includes('name=errq'),
        status: 503,
        body: 'upstream down',
    },
    {
        match: url => url.includes('geocoding-api.open-meteo.com/v1/search') && url.includes('name=neterr'),
        error: 'network',
    },
    {
        match: url => url.includes('api.open-meteo.com/v1/forecast') && url.includes('latitude=52.52'),
        json: BERLIN_FORECAST,
    },
    {
        match: url => url.includes('api.open-meteo.com/v1/forecast') && url.includes('latitude=27.71'),
        json: BERLIN_FORECAST,
    },
    ...defaultFixtureRoutes(),
];

function isFocusInside(window, ancestor) {
    const focused = window.get_focus?.();
    if (!focused || !ancestor) return false;
    return focused === ancestor || focused.is_ancestor(ancestor);
}

section('T1 Add City: crash lock, search anatomy, debounce, duplicates, coordinates, narrow, soak');

// Static source checks
{
    const srcText = new TextDecoder().decode(
        GLib.file_get_contents(`${HERE}../src/addcity.js`)[1]);
    check('addcity.js has zero show_clear_icon references',
        !/show_clear_icon/.test(srcText));
    check('addcity.js has zero Gtk.Spinner references',
        !/Gtk\.Spinner/.test(srcText));
    check('addcity.js uses clock.setTimeout and zero GLib.timeout_add*',
        !/GLib\.timeout_add/.test(srcText) && /clock\.setTimeout/.test(srcText));
    check('addcity.js imports and uses cityKey from store.js',
        /import\s+\{[^}]*\bcityKey\b[^}]*\}\s+from\s+['"]\.\/store\.js['"]/.test(srcText)
        && /\bcityKey\s*\(/.test(srcText));
}

const result = runUiTest({
    routes,
    config: {
        version: 2,
        backdropStyle: 'animated',
        animateSky: false,
        animateIcons: false,
    },
    scenario: async ctx => {
        const { app, window, bus, transport, clock } = ctx;

        await ctx.waitForMapped();
        await ctx.waitForForecasts();
        await ctx.waitFrames(2);

        // ---- 1. REGRESSION LOCK: win.add-city & Ctrl+N open AddCityDialog ---
        const accelActions = app.get_actions_for_accel('<Primary>n');
        check('Ctrl+N (<Primary>n) maps to win.add-city',
            accelActions.includes('win.add-city'),
            JSON.stringify(accelActions));

        window.activate_action('add-city', null);
        await ctx.waitFrames(3);
        const dlg = window.get_visible_dialog();
        check('REGRESSION LOCK: activating win.add-city presents AddCityDialog cleanly',
            dlg instanceof AddCityDialog,
            `visible_dialog=${dlg?.constructor?.name}`);
        if (!(dlg instanceof AddCityDialog)) return;

        check('opening AddCityDialog focuses search entry',
            isFocusInside(window, dlg.searchEntry),
            `focus=${window.get_focus?.()?.constructor?.name}`);

        // Second activation does not stack a second dialog
        window.activate_action('add-city', null);
        await ctx.waitFrames(2);
        check('second win.add-city activation does not stack a second dialog',
            window.get_visible_dialog() === dlg);

        // ---- 2. Search control anatomy --------------------------------------
        const gtkSpinners = ctx.findWidgets(w => w instanceof Gtk.Spinner, dlg);
        const adwSpinners = ctx.findWidgets(w => w instanceof Adw.Spinner, dlg);
        check('AddCityDialog uses Adw.Spinner and zero Gtk.Spinner',
            gtkSpinners.length === 0 && adwSpinners.length === 1,
            `gtk=${gtkSpinners.length} adw=${adwSpinners.length}`);
        check('search EntryRow has title, hidden clear button when empty, and Clear search tooltip',
            dlg.searchEntry instanceof Adw.EntryRow
            && dlg.searchEntry.title === 'Search cities or regions'
            && dlg.clearButton.visible === false
            && dlg.clearButton.tooltip_text === 'Clear search'
            && dlg.spinner.visible === false);

        // ---- 3. Debounce (350 ms), immediate Enter, and stale reply drop ----
        const geoCount0 = transport.requestsTo('geocoding-api.open-meteo.com').length;
        dlg.searchEntry.set_text('B');
        await ctx.waitMs(420);
        check('1 character shows clear button and issues 0 geocoder requests after 420 ms',
            dlg.clearButton.visible === true
            && transport.requestsTo('geocoding-api.open-meteo.com').length === geoCount0,
            `reqs=${transport.requestsTo('geocoding-api.open-meteo.com').length}/${geoCount0}`);

        // 2 characters without Enter -> 0 requests before 350 ms, then 1 request after debounce
        dlg.searchEntry.set_text('be');
        await ctx.waitMs(150);
        const geoBeforeDebounce = transport.requestsTo('geocoding-api.open-meteo.com').length;
        await ctx.waitFor(
            () => transport.requestsTo('geocoding-api.open-meteo.com').length === geoCount0 + 1
                && dlg.resultsList.visible,
            { timeoutMs: 3000, label: '350ms debounced search' });
        check('2+ chars fires exactly 1 geocoder request after 350 ms debounce',
            geoBeforeDebounce === geoCount0
            && transport.requestsTo('geocoding-api.open-meteo.com').length === geoCount0 + 1,
            `before=${geoBeforeDebounce} after=${transport.requestsTo('geocoding-api.open-meteo.com').length}`);

        // Typing 'ber' + immediate Enter searches at once and cancels pending debounce
        const geoBeforeEnter = transport.requestsTo('geocoding-api.open-meteo.com').length;
        dlg.searchEntry.set_text('ber');
        dlg.searchEntry.emit('entry-activated');
        await ctx.waitFor(
            () => transport.requestsTo('geocoding-api.open-meteo.com').length === geoBeforeEnter + 1,
            { timeoutMs: 3000, label: 'immediate Enter search' });
        await ctx.waitMs(420);
        check('Enter searches immediately and cancels pending debounce (still 1 request)',
            transport.requestsTo('geocoding-api.open-meteo.com').length === geoBeforeEnter + 1,
            `reqs=${transport.requestsTo('geocoding-api.open-meteo.com').length}/${geoBeforeEnter + 1}`);

        // Start a held query ("slow") via immediate Enter, then supersede with "berlin"
        dlg.searchEntry.set_text('slow');
        dlg.searchEntry.emit('entry-activated');
        await ctx.waitFrames(2);
        check('in-flight search shows suffix Adw.Spinner and holds request',
            dlg.spinner.visible === true && transport.heldCount() >= 1,
            `spinner=${dlg.spinner.visible} held=${transport.heldCount()}`);

        dlg.searchEntry.set_text('berlin');
        dlg.searchEntry.emit('entry-activated');
        await ctx.waitFor(
            () => dlg.resultsList.visible && dlg.resultsList.get_first_child() !== null,
            { timeoutMs: 3000, label: 'berlin search results' });
        await ctx.waitFrames(2);

        // Release stale "slow" response -> must be dropped!
        transport.release('name=slow');
        await ctx.waitFrames(3);
        const berlinRows = ctx.findWidgets(w => w instanceof Adw.ActionRow, dlg.resultsList);
        check('stale geocoder reply is dropped and Berlin results stay listed',
            berlinRows.length === 6
            && berlinRows[0].title === 'Berlin · DE'
            && berlinRows[0].subtitle.includes('State of Berlin, Germany')
            && berlinRows[0].subtitle.includes('52.52, 13.41')
            && !berlinRows.some(r => r.title.includes('Slowville'))
            && dlg.spinner.visible === false,
            `rows=${berlinRows.length} first=${berlinRows[0]?.title} / ${berlinRows[0]?.subtitle}`);

        // Clear button resets entry, results, and idle hint
        dlg.clearButton.emit('clicked');
        await ctx.waitFrames(2);
        check('clear button empties entry/list and restores idle hint',
            dlg.searchEntry.get_text() === ''
            && dlg.clearButton.visible === false
            && dlg.resultsList.visible === false
            && dlg.hintLabel.label.includes('Type at least two letters'));

        // ---- 4. Saved city duplicate guard via cityKey (exact & near coords) -
        dlg.searchEntry.set_text('san');
        dlg.searchEntry.emit('entry-activated');
        await ctx.waitFor(
            () => dlg.resultsList.visible && dlg.resultsList.get_first_child() !== null,
            { timeoutMs: 3000, label: 'san search results' });
        await ctx.waitFrames(2);

        const sanRows = ctx.findWidgets(w => w instanceof Adw.ActionRow, dlg.resultsList);
        const sfRow = sanRows.find(r => r.title === 'San Francisco · US');
        const sfNearRow = sanRows.find(r => r.title === 'San Francisco Civic · US');
        const berlinRow = sanRows.find(r => r.title.startsWith('Berlin'));
        const sfPill = sfRow ? ctx.findFirst(w => w.get_css_classes().includes('added-pill'), sfRow) : null;
        const sfPillLbl = sfPill ? ctx.findFirst(w => w instanceof Gtk.Label, sfPill) : null;
        const nearPill = sfNearRow ? ctx.findFirst(w => w.get_css_classes().includes('added-pill'), sfNearRow) : null;
        const nearPillLbl = nearPill ? ctx.findFirst(w => w instanceof Gtk.Label, nearPill) : null;

        const countBeforeDupActivate = bus.config.cities.length;
        sfRow?.emit('activated');
        await ctx.waitFrames(1);
        check('saved city (exact & near-identical cityKey) is insensitive with Added pill; unsaved is active',
            Boolean(sfRow)
            && sfRow.get_sensitive() === false
            && sfRow.get_activatable() === false
            && sfPillLbl?.label === 'Added'
            && Boolean(sfNearRow)
            && sfNearRow.get_sensitive() === false
            && sfNearRow.get_activatable() === false
            && nearPillLbl?.label === 'Added'
            && bus.config.cities.length === countBeforeDupActivate
            && Boolean(berlinRow)
            && berlinRow.get_sensitive() === true
            && berlinRow.get_activatable() === true,
            `sfSens=${sfRow?.get_sensitive()} nearSens=${sfNearRow?.get_sensitive()} pills=${sfPillLbl?.label}/${nearPillLbl?.label}`);

        // ---- 5. No-results, HTTP 503, and network error states --------------
        dlg.searchEntry.set_text('zzzz');
        dlg.searchEntry.emit('entry-activated');
        await ctx.waitFor(
            () => dlg.hintLabel.label.includes('No matches'),
            { timeoutMs: 3000, label: 'no matches hint' });
        check('empty-results fixture shows no-matches text',
            dlg.hintLabel.label === 'No matches. Try another spelling, or add coordinates below.'
            && dlg.resultsList.visible === false);

        dlg.searchEntry.set_text('errq');
        dlg.searchEntry.emit('entry-activated');
        await ctx.waitFor(
            () => dlg.hintLabel.label.startsWith('Search failed:'),
            { timeoutMs: 3000, label: 'search failed 503 hint' });
        check('HTTP 503 geocoder shows sanitized host-only message and stops spinner',
            dlg.hintLabel.label.includes('geocoding-api.open-meteo.com')
            && !dlg.hintLabel.label.includes('errq')
            && dlg.spinner.visible === false,
            dlg.hintLabel.label);

        dlg.searchEntry.set_text('neterr');
        dlg.searchEntry.emit('entry-activated');
        await ctx.waitFor(
            () => dlg.hintLabel.label.includes('network error'),
            { timeoutMs: 3000, label: 'search failed network hint' });
        check('network-error geocoder shows host-only message, stops spinner, keeps dialog usable',
            dlg.hintLabel.label.startsWith('Search failed:')
            && dlg.hintLabel.label.includes('geocoding-api.open-meteo.com')
            && !dlg.hintLabel.label.includes('neterr')
            && dlg.spinner.visible === false,
            dlg.hintLabel.label);

        // ---- 6. Pick Berlin from search -> adds with timezone & closes ------
        const countBeforePick = bus.config.cities.length;
        dlg.searchEntry.set_text('san');
        dlg.searchEntry.emit('entry-activated');
        await ctx.waitFor(
            () => ctx.findWidgets(w => w instanceof Adw.ActionRow, dlg.resultsList).length === 3,
            { timeoutMs: 3000, label: 'san results again' });
        const pickRow = ctx.findWidgets(w => w instanceof Adw.ActionRow, dlg.resultsList)
            .find(r => r.title.startsWith('Berlin'));
        pickRow.emit('activated');
        await ctx.waitFrames(3);

        const addedBerlin = bus.config.cities.find(c => c.name === 'Berlin');
        bus.config.flushSync();
        const diskCfg = ctx.readConfigFile();
        check('picking search result adds city with geocoder timezone, persists, shows toast, and closes',
            bus.config.cities.length === countBeforePick + 1
            && addedBerlin?.timezone === 'Europe/Berlin'
            && bus.config.activeCityId === addedBerlin?.id
            && diskCfg?.cities?.some(c => c.name === 'Berlin' && c.timezone === 'Europe/Berlin')
            && window.hasToast('add-city')
            && window.get_visible_dialog() === null,
            `count=${bus.config.cities.length} tz=${addedBerlin?.timezone} dlg=${window.get_visible_dialog()}`);

        // ---- 7. REGRESSION LOCK: manual coordinate validation ---------------
        let manualPicked = null;
        let pickCalls = 0;
        const coordDlg = new AddCityDialog(bus, loc => {
            pickCalls++;
            manualPicked = loc;
        });
        coordDlg.present(window);
        await ctx.waitFrames(3);

        coordDlg.manualExpander.set_expanded(true);
        await ctx.waitFrames(2);

        // Typing invalid coords must NOT show error before submit
        coordDlg.latEntry.set_text('999');
        coordDlg.lonEntry.set_text('abc');
        await ctx.waitFrames(1);
        check('coordinate validation runs on submit only (no error while typing)',
            !coordDlg.latEntry.get_css_classes().includes('error')
            && !coordDlg.lonEntry.get_css_classes().includes('error')
            && coordDlg.coordErrorLabel.visible === false);

        // Submit invalid coords -> error on BOTH rows, alert visible, focus on lat, stays open
        coordDlg.manualAddButton.emit('clicked');
        await ctx.waitFrames(2);
        check('REGRESSION LOCK: lat 999 and lon abc put error on both rows, focus lat, and keep dialog open',
            coordDlg.latEntry.get_css_classes().includes('error')
            && coordDlg.lonEntry.get_css_classes().includes('error')
            && coordDlg.coordErrorLabel.visible === true
            && coordDlg.coordErrorLabel.get_accessible_role() === Gtk.AccessibleRole.ALERT
            && coordDlg.coordErrorLabel.label.includes('Enter valid latitude')
            && isFocusInside(window, coordDlg.latEntry)
            && window.get_visible_dialog() === coordDlg
            && pickCalls === 0,
            `latErr=${coordDlg.latEntry.get_css_classes().includes('error')} lonErr=${coordDlg.lonEntry.get_css_classes().includes('error')} latFocus=${isFocusInside(window, coordDlg.latEntry)}`);

        // Out-of-range lat only (90.0001 / 0) -> error only on latEntry
        coordDlg.latEntry.set_text('90.0001');
        coordDlg.lonEntry.set_text('0');
        coordDlg.manualAddButton.emit('clicked');
        await ctx.waitFrames(1);
        check('lat 90.0001 / lon 0 puts error only on latEntry',
            coordDlg.latEntry.get_css_classes().includes('error')
            && !coordDlg.lonEntry.get_css_classes().includes('error')
            && pickCalls === 0);

        // Out-of-range lon only (0 / 180.0001) -> error only on lonEntry and focuses lonEntry
        coordDlg.latEntry.set_text('0');
        coordDlg.lonEntry.set_text('180.0001');
        coordDlg.manualAddButton.emit('clicked');
        await ctx.waitFrames(2);
        check('lat 0 / lon 180.0001 puts error only on lonEntry and focuses lonEntry',
            !coordDlg.latEntry.get_css_classes().includes('error')
            && coordDlg.lonEntry.get_css_classes().includes('error')
            && isFocusInside(window, coordDlg.lonEntry)
            && pickCalls === 0);

        // Empty fields & non-decimal hex literal rejected
        coordDlg.latEntry.set_text('');
        coordDlg.lonEntry.set_text('');
        coordDlg.manualAddButton.emit('clicked');
        await ctx.waitFrames(1);
        const emptyBothErr = coordDlg.latEntry.get_css_classes().includes('error')
            && coordDlg.lonEntry.get_css_classes().includes('error');
        coordDlg.latEntry.set_text('0x10');
        coordDlg.lonEntry.set_text('0');
        coordDlg.manualAddButton.emit('clicked');
        await ctx.waitFrames(1);
        check('empty fields and hex literals (0x10) are rejected',
            emptyBothErr
            && coordDlg.latEntry.get_css_classes().includes('error')
            && !coordDlg.lonEntry.get_css_classes().includes('error')
            && pickCalls === 0);

        // Valid submit clears error, calls onPick once with default label, and closes
        coordDlg.nameEntry.set_text('');
        coordDlg.latEntry.set_text('27.7172');
        coordDlg.lonEntry.set_text('85.324');
        coordDlg.manualAddButton.emit('clicked');
        await ctx.waitFrames(3);
        check('valid coordinate submit clears error, calls onPick once, and closes',
            !coordDlg.latEntry.get_css_classes().includes('error')
            && !coordDlg.lonEntry.get_css_classes().includes('error')
            && coordDlg.coordErrorLabel.visible === false
            && pickCalls === 1
            && manualPicked?.latitude === 27.7172
            && manualPicked?.longitude === 85.324
            && manualPicked?.name === '27.72°N 85.32°E'
            && window.get_visible_dialog() === null,
            JSON.stringify({ pickCalls, manualPicked }));

        // Boundaries (-90/-180, 90/180) and decimal comma + Unicode minus (12,5 / −45,25) accepted
        const boundaryCases = [
            { lat: '-90', lon: '-180', expLat: -90, expLon: -180 },
            { lat: '90', lon: '180', expLat: 90, expLon: 180 },
            { lat: '12,5', lon: '−45,25', expLat: 12.5, expLon: -45.25 },
        ];
        let allBoundariesOk = true;
        for (const bc of boundaryCases) {
            let picked = null;
            const d = new AddCityDialog(bus, loc => { picked = loc; });
            d.present(window);
            await ctx.waitFrames(2);
            d.manualExpander.set_expanded(true);
            d.latEntry.set_text(bc.lat);
            d.lonEntry.set_text(bc.lon);
            d.manualAddButton.emit('clicked');
            await ctx.waitFrames(2);
            if (!picked || picked.latitude !== bc.expLat || picked.longitude !== bc.expLon
                || window.get_visible_dialog() !== null)
                allBoundariesOk = false;
        }
        check('coordinate boundaries (-90/-180, 90/180) and decimal comma / Unicode minus are accepted',
            allBoundariesOk);

        // ---- 8. Narrow 390px layout & close cancellation + soak -------------
        await ctx.resize(390, 844, { settleMs: 140 });
        const narrowDlg = window.offerAddCity();
        await ctx.waitFrames(3);
        narrowDlg.searchEntry.set_text('be');
        narrowDlg.manualExpander.set_expanded(true);
        await ctx.waitFrames(2);
        const [minW] = narrowDlg.measure(Gtk.Orientation.HORIZONTAL, -1);
        const clearAlloc = narrowDlg.clearButton.get_allocation();
        const submitAlloc = narrowDlg.manualAddButton.get_allocation();
        check('narrow 390px AddCityDialog fits <= 360px min-width with >= 44px targets',
            minW <= 360
            && clearAlloc.width >= 44 && clearAlloc.height >= 44
            && submitAlloc.height >= 44,
            `minW=${minW} clear=${clearAlloc.width}x${clearAlloc.height} submit=${submitAlloc.width}x${submitAlloc.height}`);

        // Close mid-debounce -> cancels debounce timer and issues 0 post-close requests
        const geoBeforeClose = transport.requestsTo('geocoding-api.open-meteo.com').length;
        const timersWithDebounce = clock.pendingTimers();
        narrowDlg.close();
        await ctx.waitFrames(2);
        const timersAfterClose = clock.pendingTimers();
        await ctx.waitMs(450);
        check('closing dialog mid-debounce cancels timer and sends 0 post-close geocoder requests',
            timersAfterClose < timersWithDebounce
            && transport.requestsTo('geocoding-api.open-meteo.com').length === geoBeforeClose,
            `timers=${timersWithDebounce}->${timersAfterClose} reqs=${transport.requestsTo('geocoding-api.open-meteo.com').length}/${geoBeforeClose}`);

        // Close while search is in-flight -> releasing held reply after close is ignored cleanly
        const inflightDlg = window.offerAddCity();
        await ctx.waitFrames(2);
        inflightDlg.searchEntry.set_text('slow');
        inflightDlg.searchEntry.emit('entry-activated');
        await ctx.waitFrames(2);
        const wasSpinning = inflightDlg.spinner.visible === true && transport.heldCount() >= 1;
        inflightDlg.close();
        await ctx.waitFrames(2);
        transport.release('name=slow');
        await ctx.waitFrames(3);
        check('closing dialog during in-flight search hides spinner and ignores late reply',
            wasSpinning
            && inflightDlg.spinner.visible === false
            && inflightDlg.resultsList.visible === false
            && window.get_visible_dialog() === null,
            `wasSpinning=${wasSpinning} spinner=${inflightDlg.spinner.visible} resultsVis=${inflightDlg.resultsList.visible}`);

        // Multi-cycle open/type/close soak: every cycle cancels its debounce timer, 0 stray requests
        const geoBeforeSoak = transport.requestsTo('geocoding-api.open-meteo.com').length;
        let soakTimersBalanced = true;
        let soakDetail = '';
        for (let i = 0; i < 5; i++) {
            const sd = window.offerAddCity();
            await ctx.waitFrames(2);
            const tBefore = clock.pendingTimers();
            sd.searchEntry.set_text('be');
            const tWithDebounce = clock.pendingTimers();
            sd.force_close();
            const tAfterClose = clock.pendingTimers();
            await ctx.waitFrames(2);
            if (tWithDebounce !== tBefore + 1 || tAfterClose !== tBefore
                || window.get_visible_dialog() !== null) {
                soakTimersBalanced = false;
                soakDetail = `cycle=${i} timers=${tBefore}->${tWithDebounce}->${tAfterClose}`;
                break;
            }
        }
        await ctx.waitMs(420);
        check('open/type/close 5-cycle soak leaks 0 timers, 0 dialogs, and 0 stray requests',
            soakTimersBalanced
            && window.get_visible_dialog() === null
            && transport.requestsTo('geocoding-api.open-meteo.com').length === geoBeforeSoak,
            `${soakDetail} reqs=${transport.requestsTo('geocoding-api.open-meteo.com').length}/${geoBeforeSoak}`);
    },
});

check('t1-addcity scenario completed without error or timeout',
    result.error === null && !result.timedOut,
    result.error ? String(result.error) : '');

finish('T1 ADDCITY');
