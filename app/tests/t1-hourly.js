// t1-hourly.js — Live GTK4 T1 suite for HourlyZone, HourlyChart (S5), morph,
// Rich & Gauge pills, steppers, tooltips, narrow readout, and raster accounting.
//
// REGRESSION LOCK (design-doc.md §7.3):
//   Imperial config boots with imperial chart labels on the very first paint.
//
// Also verified under GDK_SCALE=2 (`GDK_SCALE=2 wg_t1 t1-hourly.js`).

import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import { section, check, finish } from './lib/harness.js';
import { runUiTest } from './lib/ui-driver.js';
import { HourlyZone } from '../src/hourlyzone.js';
import { readoutModel } from '../src/chart.js';
import { daySlice, cityWallMs } from '../src/timezone.js';
import { fmtTemp } from '../src/format.js';

const gdkScale = GLib.getenv('GDK_SCALE') || '1';
section(`T1 hourly suite (GDK_SCALE=${gdkScale}): imperial-boot lock, crosshair, morph, pills, rasters`);

const result = runUiTest({
    config: {
        version: 2,
        units: 'imperial',
        backdropStyle: 'animated',
        animateSky: true,
        animateIcons: true,
        hourlyView: 'chart',
        conditionStrip: 'icons',
        textEmphasis: 'normal',
    },
    scenario: async ctx => {
        const { window, bus, transport } = ctx;

        await ctx.waitForMapped();
        await ctx.waitForForecasts();
        await ctx.waitFrames(3);
        await ctx.waitMs(200);

        check('fixture run stayed strictly offline',
            transport.requestsTo().every(r => r.outcome !== 'unmatched'));

        const zone = ctx.findFirst(w => w instanceof HourlyZone && w.get_mapped());
        check('mapped HourlyZone exists', Boolean(zone));
        if (!zone) return;

        const chart = zone.chartWidget;
        const activeId = bus.config.activeCityId;
        const activeData = bus.forecasts.getState(activeId)?.data;
        check('active city forecast loaded', Boolean(activeData?.hourly?.time?.length));
        if (!activeData) return;

        const slice = daySlice(activeData.hourly, activeData.daily, 0, cityWallMs(activeData));
        const n = slice.time.length;

        // --- 1. REGRESSION LOCK: imperial boot chart labels on first paint ---
        const expectedImpLabel = fmtTemp(slice.temp[0], 'imperial');
        const metricLabel = fmtTemp(slice.temp[0], 'metric');
        const firstLabels = zone.lastLabels;
        check('REGRESSION LOCK: imperial config boots with imperial chart labels on first paint',
            bus.config.units === 'imperial'
            && chart.units === 'imperial'
            && firstLabels.length > 0
            && firstLabels.includes(expectedImpLabel)
            && expectedImpLabel !== metricLabel
            && !firstLabels.includes(metricLabel),
            `expected=${expectedImpLabel} metric=${metricLabel} painted=${JSON.stringify(firstLabels.slice(0, 6))}`);

        check('imperial readout temp & wind match imperial units on boot',
            zone.readout !== null
            && zone.readout.temp === fmtTemp(slice.temp[zone.cursor_hour], 'imperial')
            && zone.readout.wind.includes('mph'),
            JSON.stringify(zone.readout));

        // --- 2. Accessibility role, focusability, and min width <= 360 -------
        check('HourlyChart is focusable with accessible role SLIDER',
            chart.get_focusable() === true
            && chart.get_accessible_role() === Gtk.AccessibleRole.SLIDER,
            `focusable=${chart.get_focusable()} role=${chart.get_accessible_role()}`);

        const [chartViewMinW] = zone.measure(Gtk.Orientation.HORIZONTAL, -1);
        check('HourlyZone minimum width <= 360 in chart view',
            chartViewMinW <= 360, `minW=${chartViewMinW}`);

        // --- 3. Raster count: 0 while the sky animates -----------------------
        await ctx.waitFrames(2);
        const rastersBeforeSky = zone.rasterCount;
        await ctx.waitMs(550);
        await ctx.waitFrames(2);
        const rastersAfterSky = zone.rasterCount;
        check('raster count: 0 while the sky animates',
            rastersAfterSky === rastersBeforeSky,
            `before=${rastersBeforeSky} after=${rastersAfterSky}`);

        // --- 4. Cursor actions clamp + readout/a11y equality + 0-raster sweep
        const rastersBeforeSweep = zone.rasterCount;

        zone.activate_action('chart.cursor-first', null);
        const atFirst = zone.cursor_hour;
        zone.activate_action('chart.cursor-prev', null);
        const clampedLow = zone.cursor_hour;

        zone.activate_action('chart.cursor-last', null);
        const atLast = zone.cursor_hour;
        zone.activate_action('chart.cursor-next', null);
        const clampedHigh = zone.cursor_hour;

        check('cursor actions clamp at both ends (0 and n-1)',
            atFirst === 0 && clampedLow === 0
            && atLast === n - 1 && clampedHigh === n - 1,
            `first=${atFirst} low=${clampedLow} last=${atLast} high=${clampedHigh} n=${n}`);

        // Sweep across every single hour 0 .. n-1 and verify readout + a11y + 0 rasters
        zone.activate_action('chart.cursor-first', null);
        let readoutExact = true;
        let a11yExact = true;
        for (let i = 0; i < n; i++) {
            const expected = readoutModel(slice, i, {
                units: bus.config.units,
                h12: Boolean(bus.env?.h12),
                narrow: false,
            });
            const got = zone.readout;
            if (!got
                || got.time !== expected.time
                || got.conditionText !== expected.conditionText
                || got.temp !== expected.temp
                || got.precipProb !== expected.precipProb
                || got.wind !== expected.wind
                || got.windDir !== expected.windDir) {
                readoutExact = false;
                printerr(`READOUT MISMATCH at ${i}: got=${JSON.stringify(got)} exp=${JSON.stringify(expected)}`);
                break;
            }
            if (zone.a11yText !== expected.a11yText) {
                a11yExact = false;
                printerr(`A11Y MISMATCH at ${i}: got=${JSON.stringify(zone.a11yText)} exp=${JSON.stringify(expected.a11yText)}`);
                break;
            }
            if (i % 6 === 0) await ctx.waitFrames(1);
            if (i < n - 1) zone.activate_action('chart.cursor-next', null);
        }
        await ctx.waitFrames(2);
        const rastersAfterSweep = zone.rasterCount;
        check('readout model equals slice across full 24-hour sweep', readoutExact);
        check('accessible value text equals slice readoutModel().a11yText', a11yExact);
        check(`raster count: 0 across full ${n}-hour crosshair sweep (GDK_SCALE=${gdkScale})`,
            rastersAfterSweep === rastersBeforeSweep,
            `before=${rastersBeforeSweep} after=${rastersAfterSweep}`);

        // --- 5. Narrow readout omits conditionText (0 rasters on overlay toggle
        // and deterministic behavior across CityPage layout-changed rejudge) --
        const rastersBeforeDirectNarrow = zone.rasterCount;
        zone.narrow = true;
        await ctx.waitFrames(2);
        const directNarrowReadout = zone.readout;
        const directNarrowA11y = zone.a11yText;
        check('toggling narrow readout omits conditionText while preserving a11yText and 0 rasters',
            directNarrowReadout !== null
            && directNarrowReadout.conditionText === null
            && directNarrowA11y.length > 0
            && zone.rasterCount === rastersBeforeDirectNarrow,
            `cond=${JSON.stringify(directNarrowReadout?.conditionText)} rasters=${zone.rasterCount}/${rastersBeforeDirectNarrow}`);
        zone.narrow = false;
        await ctx.waitFrames(2);

        bus.layout = { tier: 'narrow', collapsed: true };
        bus.emit('layout-changed', { tier: 'narrow', collapsed: true });
        await ctx.waitMs(150);
        await ctx.waitFrames(2);
        const narrowReadout = zone.readout;
        const narrowA11y = zone.a11yText;
        const rastersAfterNarrowSettle = zone.rasterCount;
        zone.activate_action('chart.cursor-prev', null);
        await ctx.waitFrames(2);
        check('narrow layout-changed omits conditionText while preserving a11yText and 0 rasters on scrub',
            narrowReadout !== null
            && narrowReadout.conditionText === null
            && narrowA11y.length > 0
            && zone.rasterCount === rastersAfterNarrowSettle,
            `cond=${JSON.stringify(narrowReadout?.conditionText)} rasters=${zone.rasterCount}/${rastersAfterNarrowSettle}`);

        bus.layout = { tier: 'wide', collapsed: false };
        bus.emit('layout-changed', { tier: 'wide', collapsed: false });
        await ctx.waitMs(150);
        await ctx.waitFrames(2);
        check('wide layout-changed restores conditionText',
            typeof zone.readout?.conditionText === 'string' && zone.readout.conditionText.length > 0,
            JSON.stringify(zone.readout?.conditionText));

        // --- 6. Morph raster counts: <= 10 then 0 (metric + day change) ------
        await ctx.waitFrames(2);
        const rastersBeforeMorph = zone.rasterCount;
        zone.metric = 'wind';
        await ctx.waitFor(() => !zone.morphing, { timeoutMs: 3000, pollMs: 25, label: 'metric morph settle' });
        await ctx.waitFrames(2);
        const rastersAfterMorph = zone.rasterCount;
        const morphDelta = rastersAfterMorph - rastersBeforeMorph;
        await ctx.waitMs(500);
        await ctx.waitFrames(2);
        const rastersPostMorph = zone.rasterCount;
        check('morph on metric switch: 1..10 rasterizations then 0',
            morphDelta >= 1 && morphDelta <= 10 && rastersPostMorph === rastersAfterMorph,
            `delta=${morphDelta} after=${rastersAfterMorph} post=${rastersPostMorph}`);

        const dayTiles = ctx.findByClass('day-tile', { mappedOnly: true });
        if (dayTiles.length > 1) {
            const rastersBeforeDayMorph = zone.rasterCount;
            dayTiles[1].set_active(true);
            await ctx.waitFor(() => !zone.morphing, { timeoutMs: 3000, pollMs: 25, label: 'day morph settle' });
            await ctx.waitFrames(2);
            const rastersAfterDayMorph = zone.rasterCount;
            const dayMorphDelta = rastersAfterDayMorph - rastersBeforeDayMorph;
            await ctx.waitMs(450);
            await ctx.waitFrames(2);
            const rastersPostDayMorph = zone.rasterCount;
            check('morph on day switch: 1..10 rasterizations then 0',
                dayMorphDelta >= 1 && dayMorphDelta <= 10 && rastersPostDayMorph === rastersAfterDayMorph,
                `delta=${dayMorphDelta} after=${rastersAfterDayMorph} post=${rastersPostDayMorph}`);
            dayTiles[0].set_active(true);
            await ctx.waitFor(() => !zone.morphing, { timeoutMs: 3000, pollMs: 25, label: 'day return settle' });
            await ctx.waitFrames(2);
        }

        // --- 7. Motion disabled (animateIcons=false): exactly 1 raster -------
        bus.config.set('animateIcons', false);
        await ctx.waitMs(150);
        await ctx.waitFrames(2);
        const rastersBeforeNoIcons = zone.rasterCount;
        zone.metric = 'precip';
        await ctx.waitMs(550);
        await ctx.waitFrames(2);
        const noIconsDelta = zone.rasterCount - rastersBeforeNoIcons;
        check('morph with animateIcons=false performs exactly 1 rasterization',
            noIconsDelta === 1,
            `delta=${noIconsDelta}`);

        // --- 8. Motion disabled (gtk-enable-animations=false): exactly 1 raster
        bus.config.set('animateIcons', true);
        const gtkSettings = Gtk.Settings.get_default();
        check('Gtk.Settings available for gtk-enable-animations lock', Boolean(gtkSettings));
        if (gtkSettings) {
            gtkSettings.gtk_enable_animations = false;
            await ctx.waitMs(150);
            await ctx.waitFrames(2);
            check('bus.env.systemAnimations flipped false', bus.env?.systemAnimations === false);
            const rastersBeforeSysOff = zone.rasterCount;
            zone.metric = 'temp';
            await ctx.waitMs(550);
            await ctx.waitFrames(2);
            const sysOffDelta = zone.rasterCount - rastersBeforeSysOff;
            check('morph with gtk-enable-animations=false performs exactly 1 rasterization',
                sysOffDelta === 1,
                `delta=${sysOffDelta}`);
            gtkSettings.gtk_enable_animations = true;
            await ctx.waitMs(100);
        }

        // --- 9. Precipitation tab tooltip when hourly.precipProb is derived --
        const metricTabs = ctx.findByClass('metric-tab', {}, zone);
        const precipBtn = metricTabs.find(b => b.label === 'Precipitation');
        check('Precipitation tab exists', Boolean(precipBtn));
        if (precipBtn) {
            zone.setData(slice, {
                dayIndex: 0,
                summary: 'Derived precip test',
                meta: { derived: ['hourly.precipProb'] },
            });
            check('Precipitation tab tooltip reads "Estimated from forecast amounts" when derived',
                precipBtn.get_tooltip_text() === 'Estimated from forecast amounts',
                `tooltip=${JSON.stringify(precipBtn.get_tooltip_text())}`);

            zone.setData(slice, {
                dayIndex: 0,
                summary: 'Reported precip test',
                meta: { derived: [] },
            });
            check('Precipitation tab tooltip resets when not derived',
                precipBtn.get_tooltip_text() === 'Precipitation',
                `tooltip=${JSON.stringify(precipBtn.get_tooltip_text())}`);
        }

        // --- 10. Rich pills & Gauge pills view switch, tab hiding, steppers --
        const { tabs } = zone.inkGroups();
        bus.config.set('hourlyView', 'rich-pills');
        await ctx.waitFrames(3);
        const [richMinW] = zone.measure(Gtk.Orientation.HORIZONTAL, -1);
        check('rich-pills hides metric tabs and fits minimum width <= 360',
            zone.view === 'rich-pills'
            && !tabs.get_visible()
            && richMinW <= 360,
            `view=${zone.view} tabsVisible=${tabs.get_visible()} minW=${richMinW}`);

        const prevBtn = zone.pillsPrevButton;
        const nextBtn = zone.pillsNextButton;
        check('rich-pills steppers: prev insensitive at start, next sensitive',
            !prevBtn.get_sensitive() && nextBtn.get_sensitive(),
            `prev=${prevBtn.get_sensitive()} next=${nextBtn.get_sensitive()} scroll=${zone.pillsScrollPx}`);

        // Step forward until end (with motion off for instant deterministic scroll)
        bus.config.set('animateIcons', false);
        nextBtn.emit('clicked');
        await ctx.waitFrames(2);
        check('clicking next stepper advances scroll and enables prev stepper',
            zone.pillsScrollPx > 0 && prevBtn.get_sensitive(),
            `scroll=${zone.pillsScrollPx} prev=${prevBtn.get_sensitive()}`);

        for (let step = 0; step < 20 && nextBtn.get_sensitive(); step++)
            nextBtn.emit('clicked');
        await ctx.waitFrames(2);
        check('rich-pills next stepper becomes insensitive at right scroll bound',
            !nextBtn.get_sensitive() && prevBtn.get_sensitive(),
            `scroll=${zone.pillsScrollPx} prev=${prevBtn.get_sensitive()} next=${nextBtn.get_sensitive()}`);

        bus.config.set('hourlyView', 'gauge-pills');
        await ctx.waitFrames(3);
        const [gaugeMinW] = zone.measure(Gtk.Orientation.HORIZONTAL, -1);
        check('gauge-pills shows metric tabs and fits minimum width <= 360',
            zone.view === 'gauge-pills'
            && tabs.get_visible()
            && gaugeMinW <= 360,
            `view=${zone.view} tabsVisible=${tabs.get_visible()} minW=${gaugeMinW}`);

        // Visual parity lock: zero overlap between steppers and pills at rest
        // (scroll offset 0) at both 1040 px and 390 px in Rich and Gauge views,
        // plus active right-edge fade mask and RTL mirroring.
        const assertPillsGutterAtRest = async (label, { rtl = false } = {}) => {
            zone.activate_action('chart.cursor-first', null);
            await ctx.waitFrames(4);
            const area = zone.pillsArea;
            const lay = zone.pillsLayout;
            const prevA = prevBtn.get_allocation();
            const nextA = nextBtn.get_allocation();
            const ptPrev = prevBtn.translate_coordinates(area, 0, 0);
            const ptNext = nextBtn.translate_coordinates(area, 0, 0);
            const firstPill = lay?.visiblePills?.find(p => p.i === 0) ?? null;
            const prevLeft = ptPrev?.[1] ?? -1;
            const prevRight = prevLeft + prevA.width;
            const nextLeft = ptNext?.[1] ?? -1;
            const nextRight = nextLeft + nextA.width;
            if (!rtl) {
                check(`${label}: prev stepper does not overlap first pill at rest (LTR) & right edge fades cleanly before next stepper`,
                    zone.pillsScrollPx === 0
                    && Boolean(lay) && Boolean(firstPill)
                    && Boolean(ptPrev?.[0]) && Boolean(ptNext?.[0])
                    && prevRight <= firstPill.x
                    && lay.clipRight <= nextLeft
                    && lay.fadeLeft === false
                    && lay.fadeRight === true
                    && lay.fadeW >= 24,
                    JSON.stringify({
                        scrollPx: zone.pillsScrollPx,
                        prev: [prevLeft, prevRight],
                        firstPill: firstPill ? [firstPill.x, firstPill.x + firstPill.pillW] : null,
                        clip: lay ? [lay.clipLeft, lay.clipRight] : null,
                        next: [nextLeft, nextRight],
                        fade: lay ? { left: lay.fadeLeft, right: lay.fadeRight, w: lay.fadeW } : null,
                    }));
            } else {
                check(`${label}: prev stepper does not overlap first pill at rest (RTL) & left edge fades cleanly before next stepper`,
                    zone.pillsScrollPx === 0
                    && Boolean(lay) && Boolean(firstPill)
                    && Boolean(ptPrev?.[0]) && Boolean(ptNext?.[0])
                    && firstPill.x + firstPill.pillW <= prevLeft
                    && nextRight <= lay.clipLeft
                    && lay.fadeRight === false
                    && lay.fadeLeft === true
                    && lay.fadeW >= 24,
                    JSON.stringify({
                        scrollPx: zone.pillsScrollPx,
                        next: [nextLeft, nextRight],
                        clip: lay ? [lay.clipLeft, lay.clipRight] : null,
                        firstPill: firstPill ? [firstPill.x, firstPill.x + firstPill.pillW] : null,
                        prev: [prevLeft, prevRight],
                        fade: lay ? { left: lay.fadeLeft, right: lay.fadeRight, w: lay.fadeW } : null,
                    }));
            }
        };

        await ctx.resize(1040, 740, { settleMs: 140 });
        await ctx.waitFrames(3);
        bus.config.set('hourlyView', 'rich-pills');
        await ctx.waitFrames(3);
        await assertPillsGutterAtRest('1040px rich-pills');
        bus.config.set('hourlyView', 'gauge-pills');
        await ctx.waitFrames(3);
        await assertPillsGutterAtRest('1040px gauge-pills');

        // Narrow 390px pill-stepper touch target lock (FCT-08: >= 44px) + zero-overlap lock
        await ctx.resize(390, 844, { settleMs: 140 });
        const splitView = ctx.findFirst(w => w.constructor?.name === 'Adw_NavigationSplitView');
        if (splitView) splitView.set_show_content(true);
        await ctx.waitFrames(3);
        const prevAlloc = prevBtn.get_allocation();
        const nextAlloc = nextBtn.get_allocation();
        check('narrow 390px hour-nav steppers meet >= 44px minimum touch target',
            prevAlloc.width >= 44 && prevAlloc.height >= 44
            && nextAlloc.width >= 44 && nextAlloc.height >= 44,
            `prev=${prevAlloc.width}x${prevAlloc.height} next=${nextAlloc.width}x${nextAlloc.height}`);
        await assertPillsGutterAtRest('390px gauge-pills');
        bus.config.set('hourlyView', 'rich-pills');
        await ctx.waitFrames(3);
        await assertPillsGutterAtRest('390px rich-pills');

        // RTL narrow rest check
        Gtk.Widget.set_default_direction(Gtk.TextDirection.RTL);
        try {
            await ctx.waitFrames(4);
            await assertPillsGutterAtRest('390px rich-pills RTL', { rtl: true });
        } finally {
            Gtk.Widget.set_default_direction(Gtk.TextDirection.LTR);
            await ctx.waitFrames(2);
        }

        await ctx.resize(1040, 740, { settleMs: 120 });

        // --- 11. Config & env reactivity (conditionStrip, textEmphasis, units, env)
        bus.config.set('hourlyView', 'chart');
        await ctx.waitFrames(2);
        bus.config.set('conditionStrip', 'pills');
        bus.config.set('textEmphasis', 'both');
        bus.config.setUnits('metric');
        await ctx.waitFrames(2);
        const metricExpected = fmtTemp(slice.temp[0], 'metric');
        check('switching units to metric updates chart labels to metric',
            chart.units === 'metric' && zone.lastLabels.includes(metricExpected),
            `expected=${metricExpected} labels=${JSON.stringify(zone.lastLabels.slice(0, 6))}`);

        bus.env = { ...bus.env, fontName: 'Adwaita Sans 11', h12: true };
        bus.emit('env-changed', { ...bus.env });
        await ctx.waitFrames(2);
        check('env-changed updates h12 readout format to 12-hour clock',
            /[AP]M/.test(zone.readout?.time ?? ''),
            `time=${JSON.stringify(zone.readout?.time)}`);

        // Capture a diagnostic screenshot into scratch cwd
        const shot = ctx.screenshot(`t1-hourly-scale${gdkScale}.png`, window);
        check('t1-hourly screenshot captured cleanly', shot.ok, JSON.stringify(shot));
    },
});

check('t1-hourly scenario completed without error or timeout',
    result.error === null && !result.timedOut,
    result.error ? String(result.error) : '');

finish('T1 HOURLY');
