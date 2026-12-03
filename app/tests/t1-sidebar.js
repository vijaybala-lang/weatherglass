// t1-sidebar.js — Live GTK4 T1 suite for SidebarView & CityRow on offline
// FixtureTransport + TestClock (design-doc.md §4.10; AC-8, AC-9).
// Verifies: loading em dash, severity dots (max non-expired level + tooltip,
// absent when expired), foreign-TZ clocks + 20 s ticker, pinned My Location row
// immutability + rebuild on location-changed, header + setCollapsed(true) 44 px
// close button & narrow sizes, filter (6+ default, live filtering without
// mutating config order, "No matching cities", Escape clear-then-close,
// reorder disabled with tooltip while filtering), organize mode + Up/Down
// boundary insensitivity + keyboard move keeping focus, Remove -> toast ->
// TestClock.advance(5000) -> toast-dismiss, minimum width <= 360, and RTL pass.

import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import { section, check, finish } from './lib/harness.js';
import { runUiTest } from './lib/ui-driver.js';
import { defaultFixtureRoutes } from './lib/fixture-transport.js';
import { SidebarView } from '../src/sidebar.js';
import { UNDO_TOAST_ID } from '../src/undo.js';
import { MY_LOCATION_ID } from '../src/location.js';

// Pin wall clock to 2026-11-28T08:15:00Z:
//   Asia/Kolkata        (+05:30) -> 13:45
//   America/Los_Angeles (-08:00) -> 00:15
//   Europe/London       (+00:00) -> 08:15
//   Asia/Tokyo          (+09:00) -> 17:15
// Set a distant host TZ (Pacific/Honolulu, UTC-10) so all four cities run
// under a foreign host TZ (or at least 3+ non-matching zones everywhere).
GLib.setenv('TZ', 'Pacific/Honolulu', true);

const PINNED_NOW_MS = Date.UTC(2026, 10, 28, 8, 15, 0);

const SF_NWS_ALERTS = {
    type: 'FeatureCollection',
    features: [
        {
            type: 'Feature',
            properties: {
                id: 'sf-expired-s3',
                status: 'Actual',
                messageType: 'Alert',
                category: 'Met',
                event: 'High Wind Warning',
                headline: 'High Wind Warning (expired)',
                severity: 'Severe',
                sent: '2026-11-27T16:00:00-08:00',
                onset: '2026-11-27T18:00:00-08:00',
                ends: '2026-11-27T23:30:00-08:00',
                areaDesc: 'San Francisco',
                senderName: 'NWS San Francisco CA',
                description: 'Expired severe wind warning.',
            },
        },
        {
            type: 'Feature',
            properties: {
                id: 'sf-active-s2',
                status: 'Actual',
                messageType: 'Alert',
                category: 'Met',
                event: 'Flood Watch',
                headline: 'Flood Watch in effect for Bay Area',
                severity: 'Moderate',
                sent: '2026-11-27T20:00:00-08:00',
                onset: '2026-11-27T22:00:00-08:00',
                ends: '2026-11-28T00:18:00-08:00',
                areaDesc: 'San Francisco',
                senderName: 'NWS San Francisco CA',
                description: 'Moderate flooding possible.',
            },
        },
        {
            type: 'Feature',
            properties: {
                id: 'sf-active-s1',
                status: 'Actual',
                messageType: 'Alert',
                category: 'Met',
                event: 'Coastal Flood Advisory',
                headline: 'Coastal Flood Advisory along shoreline',
                severity: 'Minor',
                sent: '2026-11-27T20:00:00-08:00',
                onset: '2026-11-27T22:00:00-08:00',
                ends: '2026-11-28T12:00:00-08:00',
                areaDesc: 'San Francisco Bay Shoreline',
                senderName: 'NWS San Francisco CA',
                description: 'Minor tidal flooding.',
            },
        },
    ],
};

function buildRoutes() {
    const base = defaultFixtureRoutes({ hold: false });
    const filtered = base.filter(r => r.match !== 'api.weather.gov/alerts/active');
    return [
        // Hold ONLY the very first Bengaluru forecast request so we can assert
        // the loading em dash on all rows before releasing the refresh cycle.
        {
            match: url => url.includes('api.open-meteo.com/v1/forecast') && url.includes('latitude=12.97'),
            file: 'bengaluru.json',
            hold: true,
            times: 1,
        },
        // Oakland / My Location forecast (reuse SF fixture coordinates/shape)
        {
            match: url => url.includes('api.open-meteo.com/v1/forecast') && url.includes('latitude=37.80'),
            file: 'san-francisco.json',
        },
        // Extra cities added for 6+ default filter threshold test
        {
            match: url => url.includes('api.open-meteo.com/v1/forecast') && url.includes('latitude=48.85'),
            file: 'london.json',
        },
        {
            match: url => url.includes('api.open-meteo.com/v1/forecast') && url.includes('latitude=-33.86'),
            file: 'tokyo.json',
        },
        // NWS alerts: SF gets active s2 + active s1 + expired s3; other points get empty
        {
            match: url => url.includes('api.weather.gov/alerts/active') && url.includes('37.77'),
            json: SF_NWS_ALERTS,
        },
        {
            match: 'api.weather.gov/alerts/active',
            file: 'alerts-nws-empty.json',
        },
        // IP + reverse-geocode routes so autoLocation stays strictly offline
        {
            match: 'ipinfo.io/json',
            json: {
                loc: '37.8044,-122.2712',
                city: 'Oakland',
                country: 'US',
                timezone: 'America/Los_Angeles',
            },
        },
        {
            match: 'api.bigdatacloud.net/data/reverse-geocode-client',
            json: { city: 'Oakland', countryCode: 'US' },
        },
        ...filtered,
    ];
}

function labelsIn(ctx, root) {
    return ctx.findWidgets(w => w instanceof Gtk.Label, root);
}

function rowMoveButtons(ctx, row) {
    const btns = ctx.findByClass('city-move-btn', {}, row);
    const up = btns.find(b => b.get_icon_name?.() === 'go-up-symbolic') ?? null;
    const down = btns.find(b => b.get_icon_name?.() === 'go-down-symbolic') ?? null;
    return { up, down };
}

section('T1 Sidebar: rows, alert dots, My Location pin, filter, organize, reorder, Undo, RTL');

const result = runUiTest({
    nowMs: PINNED_NOW_MS,
    routes: buildRoutes(),
    config: {
        version: 2,
        hourFormat: '24h',
        units: 'metric',
        autoLocation: false,
    },
    scenario: async ctx => {
        const { window, bus, clock, transport } = ctx;

        await ctx.waitForMapped();
        await ctx.waitFrames(2);

        const sidebar = ctx.findFirst(w => w instanceof SidebarView);
        check('SidebarView mounted inside MainWindow', Boolean(sidebar));
        check('SidebarView installed UndoController on bus.undo',
            Boolean(bus.undo) && typeof bus.undo.remove === 'function');

        const cities = bus.config.cities;
        const blr = cities.find(c => c.name === 'Bengaluru');
        const sf = cities.find(c => c.name === 'San Francisco');
        const lon = cities.find(c => c.name === 'London');
        const tyo = cities.find(c => c.name === 'Tokyo');
        check('4 default cities loaded', Boolean(blr && sf && lon && tyo));

        // --------------------------------------------------------------------
        // 1. Loading em dash before network settles
        // --------------------------------------------------------------------
        const sfRow = sidebar.rowFor(sf.id);
        check('loading row shows em dash before forecast arrives',
            sfRow?.tempText === '—', `got="${sfRow?.tempText}"`);

        // Release held forecast routes and wait for all cities to hydrate.
        transport.release();
        await ctx.waitForForecasts();
        await ctx.waitFrames(2);

        const unmatched = transport.requestsTo().filter(r => r.outcome === 'unmatched');
        check('zero unmatched/live network requests',
            unmatched.length === 0, `unmatched=${unmatched.length}`);

        // --------------------------------------------------------------------
        // 2. Severity dots (max non-expired level + tooltip; absent for expired)
        // --------------------------------------------------------------------
        const sfDot = ctx.findFirst(w =>
            w.get_css_classes?.().some(c => c.startsWith('adv-dot-s')), sfRow);
        check('SF severity dot equals max non-expired level (s2, not expired s3)',
            Boolean(sfDot)
            && sfDot.get_visible()
            && sfDot.get_css_classes().includes('adv-dot-s2')
            && !sfDot.get_css_classes().includes('adv-dot-s3')
            && sfRow.alertLevel === 2,
            `classes=${sfDot?.get_css_classes?.().join(',')} level=${sfRow?.alertLevel}`);
        check('SF severity dot tooltip names the active advisory',
            typeof sfDot?.tooltip_text === 'string' && sfDot.tooltip_text.includes('Flood Watch'),
            `tooltip="${sfDot?.tooltip_text}"`);

        // Directly verify CityRow itself ignores an expired s3 alert sitting in data.alerts
        const lonRow = sidebar.rowFor(lon.id);
        const lonData = bus.forecasts.getState(lon.id).data;
        const expiredOnlyData = {
            ...lonData,
            alerts: [{
                id: 'lon-expired-s3',
                event: 'Severe Gale Warning',
                headline: 'Severe Gale Warning',
                level: 3,
                startsAt: '2026-11-28T01:00',
                endsAt: '2026-11-28T07:00', // London local is 08:15 -> expired
            }],
        };
        bus.forecasts.restoreState(lon.id, {
            data: expiredOnlyData, error: null, at: PINNED_NOW_MS, source: 'network', fetching: false,
        });
        bus.emit('forecast-updated', lon.id, expiredOnlyData);
        await ctx.waitFrames(1);
        const lonDot = ctx.findFirst(w =>
            w.get_css_classes?.().some(c => c.startsWith('adv-dot-s')), lonRow);
        check('expired-only alert produces NO severity dot',
            lonRow.alertLevel === 0 && !lonDot,
            `level=${lonRow.alertLevel} dot=${Boolean(lonDot)}`);

        // Verify live expiry on TestClock advance: SF's s2 alert ends at 00:18 LA
        // (3 min after 00:15); s1 ends at 12:00 LA. Advance 4 min -> dot drops to s1!
        clock.advance(4 * 60_000);
        await ctx.waitFrames(1);
        check('advancing TestClock past s2 endsAt demotes SF dot to active s1',
            sfRow.alertLevel === 1
            && sfDot.get_css_classes().includes('adv-dot-s1')
            && sfDot.tooltip_text.includes('Coastal Flood Advisory'),
            `level=${sfRow.alertLevel} tip="${sfDot.tooltip_text}"`);

        // --------------------------------------------------------------------
        // 3. Clocks correct under a foreign TZ (host TZ=Pacific/Honolulu -10)
        //    Wall clock is now 2026-11-28T08:19:00Z (PINNED_NOW_MS + 4 min):
        //      Bengaluru (+05:30) -> 13:49
        //      SF        (-08:00) -> 00:19
        //      London    (+00:00) -> 08:19
        //      Tokyo     (+09:00) -> 17:19
        // --------------------------------------------------------------------
        const blrRow = sidebar.rowFor(blr.id);
        const tyoRow = sidebar.rowFor(tyo.id);
        check('city clocks match exact IANA offsets under foreign host TZ',
            blrRow.timeText === '13:49'
            && sfRow.timeText === '00:19'
            && lonRow.timeText === '08:19'
            && tyoRow.timeText === '17:19',
            `blr=${blrRow.timeText} sf=${sfRow.timeText} lon=${lonRow.timeText} tyo=${tyoRow.timeText}`);

        // Verify 20 s interval ticks clocks forward by 1 min on advance(60_000)
        clock.advance(60_000);
        await ctx.waitFrames(1);
        check('20 s clock.setInterval advances row clocks on TestClock advance',
            blrRow.timeText === '13:50' && tyoRow.timeText === '17:20',
            `blr=${blrRow.timeText} tyo=${tyoRow.timeText}`);

        // --------------------------------------------------------------------
        // 4. Pinned My Location row (unnamed fallback, rebuild on location-changed,
        //    hairline separator, immutable in Organize / move / Undo)
        // --------------------------------------------------------------------
        let mockLocCity = {
            id: MY_LOCATION_ID,
            pinned: true,
            name: '',
            countryCode: 'US',
            latitude: 37.8044,
            longitude: -122.2712,
            timezone: 'America/Los_Angeles',
        };
        const origLocCityFn = bus.location.city.bind(bus.location);
        bus.location.city = () => mockLocCity;
        bus.emit('location-changed', { status: 'ready', fix: mockLocCity, error: null });
        await ctx.waitFrames(1);

        const unnamedPinRow = sidebar.rowFor(MY_LOCATION_ID);
        check('pinned My Location row built on location-changed with "My location" when unnamed',
            Boolean(unnamedPinRow)
            && unnamedPinRow.pinned === true
            && labelsIn(ctx, unnamedPinRow).some(l => l.label === 'My location')
            && labelsIn(ctx, unnamedPinRow).some(l => l.label === 'Current location')
            && ctx.findByClass('city-pin-badge', {}, unnamedPinRow).length === 1,
            labelsIn(ctx, unnamedPinRow).map(l => l.label).join('|'));

        const seps = ctx.findWidgets(w => w instanceof Gtk.Separator, sidebar);
        check('hairline separator sits after pinned My Location row', seps.length >= 1);

        // Emit location-changed with named city -> pinned row rebuilt with resolved name
        mockLocCity = { ...mockLocCity, name: 'Oakland' };
        bus.emit('location-changed', { status: 'ready', fix: mockLocCity, error: null });
        await ctx.waitFrames(1);

        const pinRow = sidebar.rowFor(MY_LOCATION_ID);
        check('pinned row rebuilt on location-changed with resolved city name',
            Boolean(pinRow)
            && pinRow !== unnamedPinRow
            && labelsIn(ctx, pinRow).some(l => l.label === 'Oakland')
            && labelsIn(ctx, pinRow).some(l => l.label === 'Current location'));

        // --------------------------------------------------------------------
        // 5. Header buttons + setCollapsed(true) 44 px close & narrow sizes
        // --------------------------------------------------------------------
        const headerBar = ctx.findFirst(w => w.get_css_classes?.().includes('sidebar-toolbar'), sidebar);
        const filterBtn = ctx.findFirst(w => w.action_name === 'win.filter', headerBar);
        const refreshBtn = ctx.findFirst(w => w.action_name === 'win.refresh', headerBar);
        const menuBtn = ctx.findFirst(w => w instanceof Gtk.MenuButton, headerBar);
        const sidebarCloseBtn = ctx.findFirst(w => w.action_name === 'win.close', headerBar);
        check('header has Filter, Refresh, Menu buttons and hidden Close when wide',
            Boolean(filterBtn && refreshBtn && menuBtn && sidebarCloseBtn)
            && !sidebarCloseBtn.get_visible());

        sidebar.setCollapsed(true);
        await ctx.waitFrames(2);
        const [closeMinW] = sidebarCloseBtn.measure(Gtk.Orientation.HORIZONTAL, -1);
        const [closeMinH] = sidebarCloseBtn.measure(Gtk.Orientation.VERTICAL, -1);
        const [narrowSideMin] = sidebar.measure(Gtk.Orientation.HORIZONTAL, -1);
        check('setCollapsed(true) adds narrow class and visible 44 px close button (win.close)',
            sidebar.get_css_classes().includes('narrow')
            && sidebarCloseBtn.get_visible()
            && closeMinW >= 44 && closeMinH >= 44,
            `close=${closeMinW}x${closeMinH}`);
        check('SidebarView minimum width <= 360 when collapsed',
            narrowSideMin <= 360, `minW=${narrowSideMin}`);

        // B7: setCloseAllowed(false) hides narrow close button even when collapsed
        sidebar.setCloseAllowed(false);
        await ctx.waitFrames(1);
        const hiddenWhenDisallowed = !sidebarCloseBtn.get_visible();
        sidebar.setCollapsed(true);
        await ctx.waitFrames(1);
        const stillHiddenAfterReCollapse = !sidebarCloseBtn.get_visible();
        sidebar.setCloseAllowed(true);
        await ctx.waitFrames(1);
        const visibleWhenReAllowed = sidebarCloseBtn.get_visible();
        check('B7: narrow sidebar close button honors setCloseAllowed(false/true)',
            hiddenWhenDisallowed && stillHiddenAfterReCollapse && visibleWhenReAllowed,
            `hidden=${hiddenWhenDisallowed} stillHidden=${stillHiddenAfterReCollapse} restored=${visibleWhenReAllowed}`);

        sidebar.setCollapsed(false);
        await ctx.waitFrames(1);
        check('setCollapsed(false) hides narrow close button',
            !sidebarCloseBtn.get_visible() && !sidebar.get_css_classes().includes('narrow'));

        // --------------------------------------------------------------------
        // 6. Organize mode toggle, pinned immutability, Done pill, Up/Down ends,
        //    move actions reorder config and keep focus
        // --------------------------------------------------------------------
        const organizeAct = window.lookup_action('organize');
        const moveUpAct = window.lookup_action('move-city-up');
        const moveDownAct = window.lookup_action('move-city-down');
        const organizeExitAct = window.lookup_action('organize-exit');
        const searchBar = ctx.findFirst(w => w instanceof Gtk.SearchBar, sidebar);
        const searchEntry = ctx.findFirst(w => w instanceof Gtk.SearchEntry, sidebar);
        const addBtn = ctx.findFirst(w => w.get_css_classes?.().includes('sidebar-add'), sidebar);
        const doneBtn = ctx.findFirst(w => w.get_css_classes?.().includes('sidebar-done'), sidebar);

        check('filter bar hidden by default at 4 cities (< 6) when not organizing',
            searchBar.get_search_mode() === false
            && window.lookup_action('filter').state.get_boolean() === false);

        organizeAct.activate(null);
        await ctx.waitFrames(2);
        check('win.organize toggles Organize mode ON, Done replaces + Add City, filter shown',
            sidebar.organizing === true
            && organizeAct.state.get_boolean() === true
            && doneBtn.get_visible()
            && !addBtn.get_visible()
            && searchBar.get_search_mode() === true);

        // Pinned row in Organize mode: "Pinned" label, no grip, no Up/Down, no Remove
        const pinLabel = ctx.findFirst(w => w.get_css_classes?.().includes('city-pinned-label'), pinRow);
        check('pinned row in Organize shows "Pinned" and has NO grip/move/remove controls',
            Boolean(pinLabel?.get_visible())
            && pinLabel.label === 'Pinned'
            && ctx.findByClass('city-organize-handle', {}, pinRow).length === 0
            && ctx.findByClass('city-move-btn', {}, pinRow).length === 0
            && ctx.findByClass('city-remove-pill', {}, pinRow).length === 0);

        // Pinned row immutable against move actions and Undo remove
        const orderBeforePinAttempt = bus.config.cities.map(c => c.id).join(',');
        pinRow.grab_focus();
        await ctx.waitFrames(1);
        moveDownAct.activate(null);
        moveUpAct.activate(null);
        const removedPin = bus.undo.remove(MY_LOCATION_ID);
        check('pinned row is immutable (move actions & undo.remove leave it untouched)',
            bus.config.cities.map(c => c.id).join(',') === orderBeforePinAttempt
            && removedPin === null
            && sidebar.rowFor(MY_LOCATION_ID) === pinRow);

        // Up/Down boundary insensitivity on saved cities
        const firstBtns = rowMoveButtons(ctx, sidebar.rowFor(bus.config.cities[0].id));
        const midBtns = rowMoveButtons(ctx, sidebar.rowFor(bus.config.cities[1].id));
        const lastBtns = rowMoveButtons(ctx, sidebar.rowFor(bus.config.cities.at(-1).id));
        check('Up/Down buttons insensitive at list ends, sensitive in middle',
            firstBtns.up.get_sensitive() === false
            && firstBtns.down.get_sensitive() === true
            && midBtns.up.get_sensitive() === true
            && midBtns.down.get_sensitive() === true
            && lastBtns.up.get_sensitive() === true
            && lastBtns.down.get_sensitive() === false);

        // Narrow Organize minimum width check (with 44 px Up/Down/Remove)
        sidebar.setCollapsed(true);
        await ctx.waitFrames(2);
        const [narrowOrgMin] = sidebar.measure(Gtk.Orientation.HORIZONTAL, -1);
        const [upMinW] = midBtns.up.measure(Gtk.Orientation.HORIZONTAL, -1);
        check('collapsed Organize mode uses 44 px move buttons and stays <= 360 min width',
            upMinW >= 44 && narrowOrgMin <= 360,
            `upMinW=${upMinW} narrowOrgMin=${narrowOrgMin}`);
        sidebar.setCollapsed(false);
        await ctx.waitFrames(1);

        // Keyboard move actions reorder config and keep focus on moved row
        const sfIdxBefore = bus.config.cities.findIndex(c => c.id === sf.id);
        sfRow.grab_focus();
        await ctx.waitFrames(1);
        check('focus placed on SF row before move-city-up', window.get_focus() === sfRow);

        moveUpAct.activate(null);
        await ctx.waitFrames(2);
        check('win.move-city-up reorders config and keeps focus on moved row',
            bus.config.cities[sfIdxBefore - 1]?.id === sf.id
            && window.get_focus() === sfRow
            && rowMoveButtons(ctx, sfRow).up.get_sensitive() === false,
            `newIdx=${bus.config.cities.findIndex(c => c.id === sf.id)} focusSame=${window.get_focus() === sfRow}`);

        moveDownAct.activate(null);
        await ctx.waitFrames(2);
        check('win.move-city-down reorders back and keeps focus on moved row',
            bus.config.cities[sfIdxBefore]?.id === sf.id
            && window.get_focus() === sfRow,
            `newIdx=${bus.config.cities.findIndex(c => c.id === sf.id)} focusSame=${window.get_focus() === sfRow}`);

        // Direct click on Up/Down row buttons reorders config and keeps focus on moved row
        const sfDownBtn = rowMoveButtons(ctx, sfRow).down;
        sfDownBtn.emit('clicked');
        await ctx.waitFrames(2);
        check('clicking row Down button reorders config and keeps focus on moved row',
            bus.config.cities[sfIdxBefore + 1]?.id === sf.id
            && window.get_focus() === sfRow);
        rowMoveButtons(ctx, sfRow).up.emit('clicked');
        await ctx.waitFrames(2);
        check('clicking row Up button restores config order and keeps focus on moved row',
            bus.config.cities[sfIdxBefore]?.id === sf.id
            && window.get_focus() === sfRow);

        // --------------------------------------------------------------------
        // 7. Filter hides rows, preserves config order, disables reordering
        //    with tooltip, shows "No matching cities", Escape clears then closes
        // --------------------------------------------------------------------
        const savedOrderBeforeFilter = bus.config.cities.map(c => c.id).join(',');
        searchEntry.set_text('Japan');
        await ctx.waitFrames(2);
        check('filter matches by country, hides non-matching rows, preserves config order',
            sidebar.filterText === 'Japan'
            && tyoRow.get_mapped() === true
            && sfRow.get_mapped() === false
            && blrRow.get_mapped() === false
            && bus.config.cities.map(c => c.id).join(',') === savedOrderBeforeFilter);

        searchEntry.set_text('Karnataka');
        await ctx.waitFrames(2);
        check('filter matches by admin1 and hides non-matching rows',
            blrRow.get_mapped() === true
            && tyoRow.get_mapped() === false
            && sfRow.get_mapped() === false
            && bus.config.cities.map(c => c.id).join(',') === savedOrderBeforeFilter);

        searchEntry.set_text('Japan');
        await ctx.waitFrames(2);

        const tyoBtns = rowMoveButtons(ctx, tyoRow);
        check('while filter is non-empty, move actions & buttons disabled with tooltip',
            moveUpAct.get_enabled() === false
            && moveDownAct.get_enabled() === false
            && tyoBtns.up.get_sensitive() === false
            && tyoBtns.down.get_sensitive() === false
            && Boolean(tyoBtns.up.tooltip_text)
            && Boolean(tyoRow.tooltip_text),
            `upTip="${tyoBtns.up.tooltip_text}" rowTip="${tyoRow.tooltip_text}"`);

        // "No matching cities" caption when nothing matches
        searchEntry.set_text('zzzz-no-such-city');
        await ctx.waitFrames(2);
        const noMatchLbl = labelsIn(ctx, sidebar).find(l => l.label === 'No matching cities');
        check('"No matching cities" caption shown when 0 rows match filter',
            Boolean(noMatchLbl?.get_visible() && noMatchLbl?.get_mapped()));

        // Escape clears text first without closing bar, then closes on 2nd Escape
        searchEntry.emit('stop-search');
        await ctx.waitFrames(1);
        check('1st Escape clears filter text and keeps SearchBar open',
            searchEntry.text === ''
            && sidebar.filterText === ''
            && searchBar.get_search_mode() === true
            && moveUpAct.get_enabled() === true);

        searchEntry.emit('stop-search');
        await ctx.waitFrames(1);
        check('2nd Escape closes SearchBar when filter text is empty',
            searchBar.get_search_mode() === false
            && window.lookup_action('filter').state.get_boolean() === false);

        // --------------------------------------------------------------------
        // 8. Remove pill -> no inline confirm -> toast -> advance(5000) -> dismissed
        // --------------------------------------------------------------------
        const confirmBtns = ctx.findWidgets(w =>
            w instanceof Gtk.Button && (w.label === 'Confirm Remove' || w.label === 'Keep'),
            sidebar);
        check('inline confirm revealer deleted from CityRow', confirmBtns.length === 0);

        const toasts = [];
        const dismissals = [];
        let settled = 0;
        const offT = bus.on('toast', p => toasts.push(p));
        const offD = bus.on('toast-dismiss', id => dismissals.push(id));
        const offS = bus.on('undo-settled', () => { settled++; });

        const timersBeforeRemove = clock.pendingTimers();
        const lonRemoveBtn = ctx.findFirst(w => w.get_css_classes?.().includes('city-remove-pill'), lonRow);
        lonRemoveBtn.emit('clicked');
        await ctx.waitFrames(1);

        check('clicking Remove pill removes city immediately and emits Undo toast',
            bus.config.cityById(lon.id) === null
            && sidebar.rowFor(lon.id) === null
            && bus.undo.pending === true
            && toasts.length === 1
            && toasts[0].id === UNDO_TOAST_ID
            && toasts[0].title === 'Removed London'
            && toasts[0].button === 'Undo'
            && toasts[0].timeoutSec === 0,
            JSON.stringify(toasts[0]));

        clock.advance(5000);
        await ctx.waitFrames(1);
        bus.cache.flushSync();
        check('TestClock.advance(5000) expires Undo and emits toast-dismiss + undo-settled',
            bus.undo.pending === false
            && dismissals.includes(UNDO_TOAST_ID)
            && settled === 1,
            `pending=${bus.undo.pending} dismissals=${dismissals.join(',')} settled=${settled}`);
        check('removing a CityRow clears its clock.setInterval on unmap/dispose',
            clock.pendingTimers() < timersBeforeRemove,
            `before=${timersBeforeRemove} after=${clock.pendingTimers()}`);

        offT();
        offD();
        offS();

        // Exit Organize via win.organize-exit (bound to Escape on local ShortcutController)
        organizeExitAct.activate(null);
        await ctx.waitFrames(1);
        check('win.organize-exit leaves Organize mode cleanly',
            sidebar.organizing === false
            && organizeAct.state.get_boolean() === false
            && addBtn.get_visible()
            && !doneBtn.get_visible());

        // --------------------------------------------------------------------
        // 9. Filter shown by default once 6 or more cities are saved
        // --------------------------------------------------------------------
        bus.config.addCity({
            name: 'London', admin1: 'England', country: 'United Kingdom', countryCode: 'GB',
            latitude: 51.5072, longitude: -0.1276, timezone: 'Europe/London',
        });
        bus.config.addCity({
            name: 'Paris', admin1: 'Ile-de-France', country: 'France', countryCode: 'FR',
            latitude: 48.8566, longitude: 2.3522, timezone: 'Europe/Paris',
        });
        bus.config.addCity({
            name: 'Sydney', admin1: 'New South Wales', country: 'Australia', countryCode: 'AU',
            latitude: -33.8688, longitude: 151.2093, timezone: 'Australia/Sydney',
        });
        await ctx.waitFrames(2);
        check('filter bar shown by default at 6 saved cities',
            bus.config.cities.length === 6
            && searchBar.get_search_mode() === true
            && window.lookup_action('filter').state.get_boolean() === true,
            `count=${bus.config.cities.length} mode=${searchBar.get_search_mode()}`);

        const [wideSideMin] = sidebar.measure(Gtk.Orientation.HORIZONTAL, -1);
        check('SidebarView minimum width <= 360 in wide mode with filter open',
            wideSideMin <= 360, `minW=${wideSideMin}`);

        // --------------------------------------------------------------------
        // 10. RTL pass: mirrored header & row geometry, <= 360 min width, no overflow
        // --------------------------------------------------------------------
        const ltrTitleRect = ctx.rectInRoot(
            ctx.findFirst(w => w instanceof Gtk.Label && w.label === 'WeatherGlass', headerBar),
            sidebar);
        const ltrMenuRect = ctx.rectInRoot(menuBtn, sidebar);
        const ltrSfGlyph = ctx.findFirst(w => w instanceof Gtk.DrawingArea, sfRow);
        const ltrSfTemp = ctx.findFirst(w => w.get_css_classes?.().includes('city-temp'), sfRow);
        const ltrGlyphRect = ctx.rectInRoot(ltrSfGlyph, sfRow);
        const ltrTempRect = ctx.rectInRoot(ltrSfTemp, sfRow);

        Gtk.Widget.set_default_direction(Gtk.TextDirection.RTL);
        window.set_direction(Gtk.TextDirection.RTL);
        sidebar.set_direction(Gtk.TextDirection.RTL);
        await ctx.waitFrames(3);

        const rtlTitleRect = ctx.rectInRoot(
            ctx.findFirst(w => w instanceof Gtk.Label && w.label === 'WeatherGlass', headerBar),
            sidebar);
        const rtlMenuRect = ctx.rectInRoot(menuBtn, sidebar);
        const rtlGlyphRect = ctx.rectInRoot(ltrSfGlyph, sfRow);
        const rtlTempRect = ctx.rectInRoot(ltrSfTemp, sfRow);
        const [rtlSideMin] = sidebar.measure(Gtk.Orientation.HORIZONTAL, -1);

        check('RTL mirrors header bar and city row layout without exceeding 360 px min width',
            rtlSideMin <= 360
            && ltrMenuRect.x > ltrTitleRect.x
            && rtlMenuRect.x < rtlTitleRect.x
            && ltrGlyphRect.x < ltrTempRect.x
            && rtlGlyphRect.x > rtlTempRect.x,
            JSON.stringify({
                rtlSideMin,
                ltrMenuX: ltrMenuRect?.x, ltrTitleX: ltrTitleRect?.x,
                rtlMenuX: rtlMenuRect?.x, rtlTitleX: rtlTitleRect?.x,
                ltrGlyphX: ltrGlyphRect?.x, ltrTempX: ltrTempRect?.x,
                rtlGlyphX: rtlGlyphRect?.x, rtlTempX: rtlTempRect?.x,
            }));

        // Restore LTR and location method cleanly
        Gtk.Widget.set_default_direction(Gtk.TextDirection.LTR);
        window.set_direction(Gtk.TextDirection.LTR);
        sidebar.set_direction(Gtk.TextDirection.LTR);
        bus.location.city = origLocCityFn;

        // --------------------------------------------------------------------
        // 11. N5: Narrow-mode row-selected (Up/Down) + Back + single Enter/click
        //     must NOT be swallowed by stale #justSelectedId, while a synchronous
        //     click pair (row-selected + row-activated) still emits once.
        // --------------------------------------------------------------------
        await ctx.resize(390, 740, { settleMs: 140 });
        await ctx.waitFrames(3);
        const listBox = ctx.findFirst(w => w instanceof Gtk.ListBox, sidebar);
        const splitView = ctx.findFirst(w => w.constructor?.$gtype?.name === 'AdwNavigationSplitView', window);
        const activations = [];
        const actId = sidebar.connect('city-activated', (_s, id) => activations.push(id));

        // Ensure we start on Bengaluru, then select Tokyo via row-selected (arrow-key path:
        // emits row-selected ONLY, no row-activated). Use live rows from sidebar.rowFor().
        const liveBlrRow = sidebar.rowFor(blr.id);
        const liveTyoRow = sidebar.rowFor(tyo.id);
        const liveSfRow = sidebar.rowFor(sf.id);
        listBox.select_row(liveBlrRow);
        await ctx.waitFrames(2);
        activations.length = 0;

        listBox.select_row(liveTyoRow);
        await ctx.waitFrames(2);
        check('N5: narrow row-selected pushes Tokyo content page once',
            activations.length === 1 && activations[0] === tyo.id
            && splitView?.show_content === true,
            `acts=${JSON.stringify(activations)} show=${splitView?.show_content}`);

        // Simulate Alt+Left / win.back back to the city list
        window.activate_action('back', null);
        await ctx.waitFrames(2);
        check('N5: win.back returns to narrow city list with Tokyo still selected',
            splitView?.show_content === false
            && listBox.get_selected_row() === liveTyoRow,
            `show=${splitView?.show_content}`);

        // Single Enter/click on already-selected Tokyo row -> row-activated MUST fire & push
        // on the VERY FIRST attempt (previously swallowed by stale #justSelectedId).
        activations.length = 0;
        liveTyoRow.activate();
        await ctx.waitFrames(2);
        check('N5: first Enter/click on already-selected row after Back re-enters content immediately',
            activations.length === 1 && activations[0] === tyo.id
            && splitView?.show_content === true,
            `acts=${JSON.stringify(activations)} show=${splitView?.show_content}`);

        // Also verify synchronous row-selected + immediate row-activated (mouse click on
        // unselected row) still deduplicates to a single city-activated emission.
        window.activate_action('back', null);
        await ctx.waitFrames(2);
        activations.length = 0;
        listBox.select_row(liveSfRow);
        liveSfRow.activate();
        await ctx.waitFrames(1);
        check('N5: synchronous click pair (row-selected + row-activated) deduplicates to 1 emission',
            activations.length === 1 && activations[0] === sf.id,
            `acts=${JSON.stringify(activations)}`);

        sidebar.disconnect(actId);

        // --------------------------------------------------------------------
        // 12. Visual parity lock: Organize mode at 1040 px keeps sidebar >= 296 px
        //     so city names and default captions never truncate, stays clean across
        //     1440 / 1040 / 600 / 390 px, and restores min_sidebar_width on exit.
        // --------------------------------------------------------------------
        const PARITY_CAPTION_IDS = new Set([blr.id, sf.id, lon.id, tyo.id]);
        const collectOrganizeEllipsis = () => {
            const clippedNames = [];
            const clippedCaptions = [];
            for (const c of bus.config.cities) {
                const row = sidebar.rowFor(c.id);
                if (!row) continue;
                const rowLabels = labelsIn(ctx, row);
                const nameLbl = rowLabels.find(l => l.label === c.name);
                const subLbl = rowLabels.find(l =>
                    l.get_css_classes?.().includes('caption')
                    && Boolean(c.admin1) && l.label.includes(c.admin1));
                if (nameLbl?.get_layout?.().is_ellipsized?.())
                    clippedNames.push(c.name);
                if (PARITY_CAPTION_IDS.has(c.id) && subLbl?.get_layout?.().is_ellipsized?.())
                    clippedCaptions.push(subLbl.label);
            }
            return { clippedNames, clippedCaptions };
        };

        await ctx.resize(1040, 740, { settleMs: 160 });
        await ctx.waitFrames(3);
        const minBeforeOrg = splitView?.min_sidebar_width;

        window.activate_action('organize', null);
        await ctx.waitMs(250);
        await ctx.waitFrames(4);
        const sideW1040 = sidebar.get_allocation().width;
        const { clippedNames: names1040, clippedCaptions: subs1040 } = collectOrganizeEllipsis();
        check('Visual parity lock: Organize mode at 1040 px widens sidebar >= 296 px with zero name/caption truncation',
            minBeforeOrg === 220
            && splitView?.min_sidebar_width === 296
            && sideW1040 >= 296
            && names1040.length === 0
            && subs1040.length === 0,
            JSON.stringify({ minBeforeOrg, minDuringOrg: splitView?.min_sidebar_width, sideW1040, names1040, subs1040 }));

        for (const [w, h, expectCollapsed] of [[1440, 740, false], [600, 740, true], [390, 844, true]]) {
            await ctx.resize(w, h, { settleMs: 160 });
            if (expectCollapsed && splitView?.show_content)
                splitView.set_show_content(false);
            await ctx.waitMs(200);
            await ctx.waitFrames(4);
            const { clippedNames, clippedCaptions } = collectOrganizeEllipsis();
            const [winMinW] = window.measure(Gtk.Orientation.HORIZONTAL, -1);
            const sideAllocW = sidebar.get_allocation().width;
            check(`Visual parity lock: Organize mode clean at ${w}x${h} (no truncation, winMinW <= 360)`,
                splitView?.collapsed === expectCollapsed
                && winMinW <= 360
                && clippedNames.length === 0
                && clippedCaptions.length === 0
                && (expectCollapsed ? splitView?.min_sidebar_width === 220 : sideAllocW >= 296),
                JSON.stringify({
                    w, h, collapsed: splitView?.collapsed,
                    minSide: splitView?.min_sidebar_width,
                    sideAllocW, winMinW, clippedNames, clippedCaptions,
                }));
        }

        await ctx.resize(1040, 740, { settleMs: 160 });
        await ctx.waitFrames(3);
        window.activate_action('organize-exit', null);
        await ctx.waitFrames(3);
        check('Visual parity lock: exiting Organize restores min_sidebar_width to 220',
            sidebar.organizing === false
            && splitView?.min_sidebar_width === 220,
            JSON.stringify({ organizing: sidebar.organizing, minSide: splitView?.min_sidebar_width }));
    },
});

check('T1 sidebar scenario completed without error or timeout',
    result.error === null && !result.timedOut,
    result.error ? String(result.error) : '');

finish('T1 SIDEBAR');
