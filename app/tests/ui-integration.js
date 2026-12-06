// Offline UI integration test (S1 FixtureTransport + S2 TestClock + S7 truthful exit):
// Boots the real WeatherGlassApp on deterministic default fixtures with zero live
// network requests, asserts city CRUD, furniture plumbing, v2 config persistence,
// tz-based city clocks, startup marks, actions, and monolith-split structure.

import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import Adw from 'gi://Adw?version=1';
import { section, check, finish } from './lib/harness.js';
import { runUiTest } from './lib/ui-driver.js';
import { pseudoTranslate } from './lib/pseudo-locale.js';
import { isValidZone, cityWallMs } from '../src/timezone.js';
import { marks } from '../src/startup.js';
import { SHORTCUTS } from '../src/shortcuts.js';
import { SidebarView } from '../src/sidebar.js';
import { HourlyZone } from '../src/hourlyzone.js';

const HERE = GLib.filename_from_uri(import.meta.url)[0]
    .replace(/[^/]+$/, '');

section('Offline UI integration (FixtureTransport + TestClock)');

const result = runUiTest({
    scenario: async ctx => {
        const { app, window, bus, transport } = ctx;

        await ctx.waitForMapped();
        await ctx.waitForForecasts();
        await ctx.waitFrames(3);

        const before = bus.config.cities.slice();
        const cities = bus.config.cities;

        // --- Fixture transport isolation ------------------------------------
        const unmatched = transport.requestsTo().filter(r => r.outcome === 'unmatched');
        check('zero live/unmatched network requests',
            unmatched.length === 0 && transport.resolvedCount() >= cities.length,
            `resolved=${transport.resolvedCount()} unmatched=${unmatched.length}`);

        // --- Seeded config & schema-2 forecasts -----------------------------
        check('seeded 4 cities', cities.length === 4, `got ${cities.length}`);
        check('default units metric', bus.config.units === 'metric');
        check('default refresh 15', bus.config.refreshMinutes === 15);
        check('default backdropStyle animated', bus.config.backdropStyle === 'animated');

        let withData = 0;
        for (const c of cities)
            if (bus.forecasts.getState(c.id)?.data) withData++;
        check('forecasts fetched for all cities', withData === cities.length,
            `${withData}/${cities.length}`);

        const st0 = bus.forecasts.getState(cities[0].id);
        if (st0?.data) {
            const d = st0.data;
            check('normalized current shape',
                d.schema === 2
                && typeof d.current.temp === 'number'
                && typeof d.current.code === 'number'
                && d.hourly.time.length > 24
                && d.daily.length >= 8,
                `schema=${d.schema} t=${d.current.temp} h=${d.hourly.time.length} d=${d.daily.length}`);
            check('tz-based city clock sanity',
                Boolean(d.tz?.iana)
                && isValidZone(d.tz.iana)
                && Number.isFinite(d.tz.utcOffsetSec)
                && Math.abs(d.tz.utcOffsetSec) < 14 * 3600
                && Number.isFinite(cityWallMs(d)),
                `tz=${JSON.stringify(d.tz)}`);
        } else {
            check('normalized current shape', false, 'missing st0.data');
            check('tz-based city clock sanity', false, 'missing st0.data');
        }

        // --- Startup marks (S6) ---------------------------------------------
        const seenMarks = marks();
        const mappedMark = seenMarks.find(m => m.name === 'window-mapped');
        const firstContent = seenMarks.find(m => m.name === 'first-content');
        check('window-mapped and first-content marks emitted',
            Boolean(mappedMark) && Boolean(firstContent)
            && (firstContent.contentSource === 'cache' || firstContent.contentSource === 'network')
            && firstContent.cityId === cities[0].id
            && firstContent.monoUs >= mappedMark.monoUs,
            JSON.stringify(seenMarks));

        // --- Config & city CRUD mutations -----------------------------------
        bus.config.setUnits('imperial');
        check('units mutation', bus.config.units === 'imperial');
        bus.config.setUnits('metric');

        bus.config.addCity({
            name: 'Testville', latitude: 1.35, longitude: 103.82,
            country: 'Singapore', countryCode: 'SG', timezone: 'Asia/Singapore',
        });
        check('add city appends + activates',
            bus.config.cities.length === before.length + 1
            && bus.config.activeCityId === bus.config.cities.at(-1).id);
        bus.config.removeCity(bus.config.cities.at(-1).id);
        check('remove city', bus.config.cities.length === before.length);

        bus.config.moveCity(before[1].id, -1);
        check('move city reorder', bus.config.cities[0].id === before[1].id);
        bus.config.moveCity(before[1].id, 1);
        check('move city restores', bus.config.cities[0].id === before[0].id);

        check('moveCityTo exists for drag reorder',
            typeof bus.config.moveCityTo === 'function');
        if (typeof bus.config.moveCityTo === 'function') {
            bus.config.moveCityTo(before[2].id, 0);
            check('moveCityTo lands on final index',
                bus.config.cities[0].id === before[2].id);
        }

        // --- Actions & canonical shortcut table (S8) ------------------------
        const organizeAct = window?.lookup_action('organize');
        check('organize action exists and starts off',
            Boolean(organizeAct) && organizeAct.state?.get_boolean() === false);
        if (organizeAct) {
            organizeAct.activate(null);
            check('organize action toggles on',
                organizeAct.state?.get_boolean() === true);
        }

        check('win.preferences and app.quit actions exist',
            Boolean(window?.lookup_action('preferences'))
            && Boolean(app.lookup_action('quit')));
        const missingAccels = SHORTCUTS
            .filter(r => r.scope === 'app')
            .filter(r => !r.accels.every(acc =>
                app.get_actions_for_accel(acc).includes(r.action)));
        check('canonical SHORTCUTS app accels registered',
            missingAccels.length === 0,
            missingAccels.map(r => r.id).join(','));

        check('window exists', Boolean(window));
        await ctx.waitFrames(2);

        // --- Furniture plumbing regression locks ----------------------------
        const seen = {
            close: null, tiles: [], scenery: [],
            organizeHandles: [], organizeRemoves: [], cityRows: [],
            heroTemps: [], heroCities: [], sectionTitles: [],
            metricTabs: [], detailsToggles: [], menuButtons: [],
            nowBadges: [], currentStrips: [], currentGrids: [],
        };
        ctx.walkWidgets(w => {
            const cls = w.get_css_classes ? w.get_css_classes() : [];
            if (cls.includes('win-close')) seen.close = w;
            if (cls.includes('city-organize-handle')) seen.organizeHandles.push(w);
            if (cls.includes('city-remove-pill')) seen.organizeRemoves.push(w);
            if (w instanceof Gtk.ListBoxRow && w.city?.id) seen.cityRows.push(w);
            if (cls.includes('day-tile')) seen.tiles.push(w);
            if (w.get_mapped?.() && cls.includes('hero-temp')) seen.heroTemps.push(w);
            if (w.get_mapped?.() && cls.includes('hero-city')) seen.heroCities.push(w);
            if (w.get_mapped?.() && cls.includes('section-title')) seen.sectionTitles.push(w);
            if (w.get_mapped?.() && cls.includes('metric-tab')) seen.metricTabs.push(w);
            if (w.get_mapped?.() && cls.includes('details-toggle')) seen.detailsToggles.push(w);
            if (w instanceof Gtk.MenuButton) seen.menuButtons.push(w);
            if (cls.includes('now-badge')) seen.nowBadges.push(w);
            if (cls.includes('current-strip')) seen.currentStrips.push(w);
            if (cls.includes('current-grid')) seen.currentGrids.push(w);
            if (w instanceof Gtk.DrawingArea && !cls.includes('hourly-chart'))
                seen.scenery.push(w);
        });

        check('close button exists', Boolean(seen.close));
        if (seen.close) {
            check('close button sensitive + mapped',
                seen.close.get_sensitive() && seen.close.get_mapped());
            const a = seen.close.get_allocation();
            const winA = window.get_content().get_allocation();
            check('close button is TOP-RIGHT furniture',
                a.y < 80 && (a.x + a.width) > winA.width - 90,
                `x=${a.x} y=${a.y} winw=${winA.width}`);
        }
        check('day tiles present and clickable',
            seen.tiles.length >= 5 && seen.tiles.every(t =>
                t.get_sensitive() && t.get_can_target()),
            `n=${seen.tiles.length}`);
        check('scenery never takes pointer targets',
            seen.scenery.length > 0 && seen.scenery.every(d => !d.get_can_target()),
            `${seen.scenery.filter(d => d.get_can_target()).length}/${seen.scenery.length} claim targets`);

        {
            const titles = seen.sectionTitles.map(w => w.label);
            const tabs = seen.metricTabs.map(w => w.label);
            check('Sky-first panel sections are present',
                seen.heroTemps.length === 1
                && seen.heroCities.length === 1
                && Boolean(seen.heroCities[0].label)
                && titles.includes('8-day forecast')
                && titles.some(t => t.endsWith("'s details"))
                && titles.includes('Current conditions')
                && tabs.join('|') === 'Temperature|Precipitation|Wind'
                && seen.detailsToggles.length === 1,
                `titles=${titles.join('|')} tabs=${tabs.join('|')}`);
            const content = window.get_content();
            const yOf = w => w?.translate_coordinates(content, 0, 0)?.[2] ?? null;
            const firstTile = seen.tiles.find(t => t.get_mapped());
            const ys = [yOf(seen.heroTemps[0]), yOf(seen.heroCities[0]),
                yOf(firstTile), yOf(seen.metricTabs[0])];
            check('Sky-first order is hero, city, days, then chart tabs',
                ys.every(y => y != null)
                && ys[0] < ys[1] && ys[1] < ys[2] && ys[2] < ys[3],
                `ys=${ys.join(',')}`);
            check('whole-window sky class follows backdropStyle',
                window.get_css_classes().includes('sky-window')
                    === (bus.config.backdropStyle !== 'accent'),
                `backdropStyle=${bus.config.backdropStyle}`);
        }

        check('city rows have no three-dot menu (only the app menu remains)',
            seen.menuButtons.length === 1,
            `menuButtons=${seen.menuButtons.length}`);
        check('organize mode shows a grip and remove pill per city',
            seen.organizeHandles.length === before.length
            && seen.organizeRemoves.length === before.length
            && [...seen.organizeHandles, ...seen.organizeRemoves]
                .every(w => w.get_visible() && w.get_mapped()),
            `grips=${seen.organizeHandles.length} removes=${seen.organizeRemoves.length}`);
        if (organizeAct) {
            organizeAct.activate(null);
            check('organize action toggles off and hides affordances',
                organizeAct.state?.get_boolean() === false
                && [...seen.organizeHandles, ...seen.organizeRemoves]
                    .every(w => !w.get_visible()));
        }

        {
            const mappedTiles = seen.tiles.filter(t => t.get_mapped());
            if (mappedTiles.length > 1) mappedTiles[1].set_active(true);
            check('future day swaps live grid for the Now strip',
                mappedTiles.length > 1
                && seen.nowBadges.some(w => w.get_visible())
                && seen.currentStrips.some(w => w.get_visible())
                && seen.currentGrids.some(w => !w.get_visible())
                && seen.sectionTitles.some(w =>
                    w.label.endsWith("'s details") && w.label !== "Today's details"),
                `tiles=${mappedTiles.length}`);
            if (mappedTiles.length > 0) mappedTiles[0].set_active(true);
            check('returning to Today restores the live grid',
                seen.currentStrips.every(w => !w.get_visible())
                && seen.currentGrids.some(w => w.get_visible()));
        }

        // --- Source locks: shared sky + clean monolith splits ---------------
        {
            const dec = new TextDecoder();
            const pageSrc = dec.decode(GLib.file_get_contents(`${HERE}../src/citypage.js`)[1]);
            const winSrc = dec.decode(GLib.file_get_contents(`${HERE}../src/window.js`)[1]);
            const sideSrc = dec.decode(GLib.file_get_contents(`${HERE}../src/sidebar.js`)[1]);
            check('window owns the shared sky; pages stay transparent',
                winSrc.includes('makeSkyBackdrop')
                && winSrc.includes('#activeSkyView')
                && pageSrc.includes('skyView()')
                && !pageSrc.includes('makeSkyBackdrop')
                && !pageSrc.includes('#updRow'));
            check('monoliths split cleanly (no sidebar-row, shortcut-dialog, or chart-zone code)',
                !winSrc.includes('WCityRow')
                && !winSrc.includes('Gtk.ShortcutsWindow')
                && !winSrc.includes('Adw.AboutDialog')
                && !pageSrc.includes('new HourlyChart')
                && !pageSrc.includes('metric-tabs')
                && !pageSrc.includes('day-summary')
                && !sideSrc.includes('./window.js'));
        }

        // --- Config v2 disk persistence (backdropStyle) ---------------------
        await ctx.waitMs(650); // beat the 400 ms config debounce after earlier mutations
        const parsed = ctx.readConfigFile();
        check('config v2 flushed to disk',
            parsed?.version === 2 && parsed?.cities?.length === before.length,
            `version=${parsed?.version} disk=${parsed?.cities?.length}`);

        bus.config.set('backdropStyle', 'accent');
        await ctx.waitMs(650);
        const parsed2 = ctx.readConfigFile();
        check('v2 backdropStyle=accent persisted',
            parsed2?.version === 2
            && parsed2?.backdropStyle === 'accent'
            && !('sky' in parsed2),
            JSON.stringify({ version: parsed2?.version, backdropStyle: parsed2?.backdropStyle, sky: parsed2?.sky }));

        // --- Reordered city rows compact allocation -------------------------
        {
            const measured = seen.cityRows.map(row => {
                const allocation = row.get_allocation();
                const [, natural] = row.measure(
                    Gtk.Orientation.VERTICAL, allocation.width || -1);
                return { allocation, natural };
            }).sort((a, b) => a.allocation.y - b.allocation.y);
            const allocations = measured.map(({ allocation }) => allocation);
            const gaps = allocations.slice(1).map((a, i) =>
                a.y - (allocations[i].y + allocations[i].height));
            const excess = measured.map(({ allocation, natural }) =>
                allocation.height - natural);
            check('reordered city rows allocate compactly from the top',
                allocations.length === before.length
                && allocations[0].y >= 0 && allocations[0].y <= 2
                && gaps.every(gap => gap >= 0 && gap <= 2)
                && excess.every(extra => extra >= 0 && extra <= 2),
                `top=${allocations[0]?.y} gaps=${gaps.join(',')} extra-height=${excess.join(',')}`);
        }

        if (typeof bus.config.moveCityTo === 'function') {
            bus.config.moveCityTo(before[2].id, 2);
            check('moveCityTo restore preserves city order',
                bus.config.cities.map(c => c.id).join(',')
                    === before.map(c => c.id).join(','));
        }
        bus.config.set('backdropStyle', 'animated');
        await ctx.waitFrames(2);

        // --- Shortcuts, About, Preferences dialogs & split-widget contracts -
        window.activate_action('shortcuts', null);
        await ctx.waitFrames(2);
        const scDlg = window.get_visible_dialog();
        check('win.shortcuts presents Adw.ShortcutsDialog',
            scDlg instanceof Adw.ShortcutsDialog);
        scDlg?.force_close();
        await ctx.waitFrames(1);

        window.activate_action('about', null);
        await ctx.waitFrames(2);
        const aboutDlg = window.get_visible_dialog();
        check('win.about presents Adw.AboutDialog with 1.0.0 and repo URL',
            aboutDlg instanceof Adw.AboutDialog
            && aboutDlg.version === '1.0.0'
            && aboutDlg.website === 'https://github.com/vijaybala-lang/weatherglass',
            `v=${aboutDlg?.version} url=${aboutDlg?.website}`);
        aboutDlg?.force_close();
        await ctx.waitFrames(1);

        window.activate_action('preferences', null);
        await ctx.waitFrames(2);
        const prefsDlg = window.get_visible_dialog();
        const pc = prefsDlg?.controls;
        check('win.preferences presents Preferences dialog with General, Appearance, and Data controls',
            prefsDlg instanceof Adw.PreferencesDialog
            && pc?.pages?.general?.title === 'General'
            && pc?.pages?.appearance?.title === 'Appearance'
            && pc?.pages?.data?.title === 'Data'
            && pc?.unitsRow instanceof Adw.ComboRow
            && pc?.backdropRow instanceof Adw.ComboRow
            && pc?.embossRow instanceof Adw.SwitchRow
            && pc?.providerRow instanceof Adw.ComboRow
            && pc?.clearCacheBtn instanceof Gtk.Button,
            `dlg=${prefsDlg?.constructor?.name} pages=${Object.keys(pc?.pages ?? {}).join(',')}`);
        prefsDlg?.force_close();
        await ctx.waitFrames(1);

        const sidebarWidget = ctx.findFirst(w => w instanceof SidebarView);
        const hourlyWidget = ctx.findFirst(w => w instanceof HourlyZone && w.get_mapped());
        const [sideMin] = sidebarWidget ? sidebarWidget.measure(Gtk.Orientation.HORIZONTAL, -1) : [9999];
        const [hourlyMin] = hourlyWidget ? hourlyWidget.measure(Gtk.Orientation.HORIZONTAL, -1) : [9999];
        check('SidebarView and HourlyZone satisfy minimum width <= 360 px',
            Boolean(sidebarWidget) && Boolean(hourlyWidget)
            && sideMin <= 360 && hourlyMin <= 360,
            `sidebarMin=${sideMin} hourlyMin=${hourlyMin}`);
        if (hourlyWidget) {
            hourlyWidget.activate_action('chart.cursor-last', null);
            const lastIdx = hourlyWidget.cursor_hour;
            hourlyWidget.activate_action('chart.cursor-first', null);
            const firstIdx = hourlyWidget.cursor_hour;
            hourlyWidget.activate_action('chart.cursor-next', null);
            const nextIdx = hourlyWidget.cursor_hour;
            check('HourlyZone chart action group drives cursor-hour property',
                lastIdx > 0 && firstIdx === 0 && nextIdx === 1,
                `last=${lastIdx} first=${firstIdx} next=${nextIdx}`);
        }

        // --- In-process screenshot + pseudo-locale helper sanity ------------
        const shot = ctx.screenshot('ui-integration-shot.png');
        const shotOk = shot.ok && GLib.file_test('ui-integration-shot.png', GLib.FileTest.EXISTS);
        check('ui-driver in-process PNG screenshot writes image',
            shotOk && shot.width > 0 && shot.height > 0,
            JSON.stringify(shot));

        const pl = pseudoTranslate('Removed {city} in {n} min');
        check('pseudo-locale preserves {placeholders} and expands >=30%',
            pl.includes('{city}') && pl.includes('{n}')
            && pl.length >= Math.ceil('Removed {city} in {n} min'.length * 1.3),
            pl);

        // --- Close button verb check ----------------------------------------
        if (seen.close) {
            let requested = false;
            const hid = window.connect('close-request', () => {
                requested = true;
                return true;
            });
            seen.close.emit('clicked');
            window.disconnect(hid);
            check('clicking close requests window close', requested);
        } else {
            check('clicking close requests window close', false,
                'close button was never found');
        }
    },
});

check('driver scenario completed without error or timeout',
    result.error === null && !result.timedOut,
    result.error ? String(result.error) : '');

finish('UI INTEGRATION');
