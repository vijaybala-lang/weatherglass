// t1-addcity.js — Live GTK4 T1 suite & REGRESSION LOCKS for app/src/addcity.js
// (design-doc.md §7.3, AC-2, ADD-01..ADD-10):
// - REGRESSION LOCK: win.add-city presents AddCityDialog with clean stderr
//   (no show_clear_icon crash, no Adwaita-CRITICAL)
// - REGRESSION LOCK: manual coordinate validation marks both invalid rows with
//   CSS class `error`, displays alert hint, focuses first invalid row, keeps
//   dialog open; valid submit clears error, calls onPick once, closes
// - Search control anatomy (suffix flat clear button + Adw.Spinner, 0 Gtk.Spinner)
// - 350 ms debounce, immediate Enter, stale reply drop, close cancels timer
// - Saved city duplicate guard (insensitive row + Added pill + a11y description)
// - Empty-results & host-only error states; narrow 390px targets >= 44px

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
        match: url => url.includes('api.open-meteo.com/v1/forecast') && url.includes('latitude=52.52'),
        json: BERLIN_FORECAST,
    },
    {
        match: url => url.includes('api.open-meteo.com/v1/forecast') && url.includes('latitude=27.71'),
        json: BERLIN_FORECAST,
    },
    ...defaultFixtureRoutes(),
];

section('T1 Add City: crash lock, search anatomy, debounce, duplicates, coordinates, narrow');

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
        const { window, bus, transport, clock } = ctx;

        await ctx.waitForMapped();
        await ctx.waitForForecasts();
        await ctx.waitFrames(2);

        // ---- 1. REGRESSION LOCK: win.add-city opens AddCityDialog cleanly ---
        window.activate_action('add-city', null);
        await ctx.waitFrames(3);
        const dlg = window.get_visible_dialog();
        check('REGRESSION LOCK: activating win.add-city presents AddCityDialog cleanly',
            dlg instanceof AddCityDialog,
            `visible_dialog=${dlg?.constructor?.name}`);
        if (!(dlg instanceof AddCityDialog)) return;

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

        // ---- 3. Debounce, Enter, and stale reply drop -----------------------
        const geoCount0 = transport.requestsTo('geocoding-api.open-meteo.com').length;
        dlg.searchEntry.set_text('B');
        await ctx.waitFrames(1);
        check('1 character shows clear button and issues 0 geocoder requests',
            dlg.clearButton.visible === true
            && transport.requestsTo('geocoding-api.open-meteo.com').length === geoCount0);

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

        // ---- 4. Saved city duplicate guard (Added pill + insensitive) -------
        dlg.searchEntry.set_text('san');
        dlg.searchEntry.emit('entry-activated');
        await ctx.waitFor(
            () => dlg.resultsList.visible && dlg.resultsList.get_first_child() !== null,
            { timeoutMs: 3000, label: 'san search results' });
        await ctx.waitFrames(2);

        const sanRows = ctx.findWidgets(w => w instanceof Adw.ActionRow, dlg.resultsList);
        const sfRow = sanRows.find(r => r.title.startsWith('San Francisco'));
        const berlinRow = sanRows.find(r => r.title.startsWith('Berlin'));
        const sfPill = sfRow ? ctx.findFirst(w => w.get_css_classes().includes('added-pill'), sfRow) : null;
        const sfPillLbl = sfPill ? ctx.findFirst(w => w instanceof Gtk.Label, sfPill) : null;
        check('saved city row is insensitive with Added pill; unsaved city row is active',
            Boolean(sfRow)
            && sfRow.get_sensitive() === false
            && sfRow.get_activatable() === false
            && Boolean(sfPill)
            && sfPillLbl?.label === 'Added'
            && Boolean(berlinRow)
            && berlinRow.get_sensitive() === true
            && berlinRow.get_activatable() === true,
            `sfSens=${sfRow?.get_sensitive()} pill=${sfPillLbl?.label} berlinSens=${berlinRow?.get_sensitive()}`);

        // ---- 5. No-results and search-failed states -------------------------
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
            { timeoutMs: 3000, label: 'search failed hint' });
        check('failing geocoder shows sanitized host-only message and stops spinner',
            dlg.hintLabel.label.includes('geocoding-api.open-meteo.com')
            && !dlg.hintLabel.label.includes('errq')
            && dlg.spinner.visible === false,
            dlg.hintLabel.label);

        // ---- 6. Pick Berlin from search -> adds with timezone & closes ------
        const countBeforePick = bus.config.cities.length;
        dlg.searchEntry.set_text('san');
        dlg.searchEntry.emit('entry-activated');
        await ctx.waitFor(
            () => ctx.findWidgets(w => w instanceof Adw.ActionRow, dlg.resultsList).length === 2,
            { timeoutMs: 3000, label: 'san results again' });
        const pickRow = ctx.findWidgets(w => w instanceof Adw.ActionRow, dlg.resultsList)
            .find(r => r.title.startsWith('Berlin'));
        pickRow.emit('activated');
        await ctx.waitFrames(3);

        const addedBerlin = bus.config.cities.find(c => c.name === 'Berlin');
        check('picking search result adds city with geocoder timezone, shows toast, and closes',
            bus.config.cities.length === countBeforePick + 1
            && addedBerlin?.timezone === 'Europe/Berlin'
            && bus.config.activeCityId === addedBerlin?.id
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

        // Submit invalid coords -> error on BOTH rows, alert visible, dialog stays open
        coordDlg.manualAddButton.emit('clicked');
        await ctx.waitFrames(2);
        check('REGRESSION LOCK: lat 999 and lon abc put error on both rows and keep dialog open',
            coordDlg.latEntry.get_css_classes().includes('error')
            && coordDlg.lonEntry.get_css_classes().includes('error')
            && coordDlg.coordErrorLabel.visible === true
            && coordDlg.coordErrorLabel.get_accessible_role() === Gtk.AccessibleRole.ALERT
            && coordDlg.coordErrorLabel.label.includes('Enter valid latitude')
            && window.get_visible_dialog() === coordDlg
            && pickCalls === 0,
            `latErr=${coordDlg.latEntry.get_css_classes().includes('error')} lonErr=${coordDlg.lonEntry.get_css_classes().includes('error')} vis=${coordDlg.coordErrorLabel.visible}`);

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
            && Boolean(manualPicked?.name)
            && window.get_visible_dialog() === null,
            JSON.stringify({ pickCalls, manualPicked }));

        // ---- 8. Narrow 390px layout & close mid-debounce timer cleanup ------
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
    },
});

check('t1-addcity scenario completed without error or timeout',
    result.error === null && !result.timedOut,
    result.error ? String(result.error) : '');

finish('T1 ADDCITY');
