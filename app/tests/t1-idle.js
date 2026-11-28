// t1-idle.js — REGRESSION LOCKS for AC-7 (design-doc.md §7.3):
// 1. Backdrop tick leak: with backdropStyle='animated', animateSky=false,
//    animateIcons=false and no fetch in flight, over 5 s:
//    0 live tick callbacks, heartSubscriberCount() === 0, <= 1 paint.
// 2. Glyphs & sky frozen after off -> on: toggling both back on without a
//    widget remap restores live tick callbacks and heart subscribers.
// 3. Double config-changed emission (window.js:474): each toggle emits
//    exactly one `config-changed` event.

import Gtk from 'gi://Gtk?version=4.0';
import { section, check, finish } from './lib/harness.js';
import { runUiTest } from './lib/ui-driver.js';
import {
    installIdleProbe, uninstallIdleProbe,
    liveTickCount, measureIdleWindow,
} from './lib/idle-probe.js';
import { heartSubscriberCount } from '../src/glyph.js';

installIdleProbe();

section('AC-7 regression locks: idle tick accounting, off->on resume, single config-changed');

const result = runUiTest({
    config: {
        version: 2,
        backdropStyle: 'animated',
        animateSky: false,
        animateIcons: false,
    },
    scenario: async ctx => {
        const { window, bus, transport } = ctx;

        await ctx.waitForMapped();
        await ctx.waitForForecasts();
        // Let initial rejudge debounce (80 ms) and final spinner stop settle.
        await ctx.waitMs(300);

        check('fixture run stayed strictly offline',
            transport.requestsTo().every(r => r.outcome !== 'unmatched'));
        check('idle preconditions active (animated backdrop, both motion switches off)',
            bus.config.backdropStyle === 'animated'
            && bus.config.animateSky === false
            && bus.config.animateIcons === false);

        // Verify no fetch is in flight before starting the 5 s window.
        const anyFetching = bus.config.cities.some(c => bus.forecasts.isFetching(c.id));
        check('no fetch in flight during idle measurement', !anyFetching);

        // Track remaps on all mapped DrawingArea scenery (sky backdrop + weather icons).
        let remapCount = 0;
        const sceneryWidgets = ctx.findWidgets(w =>
            w instanceof Gtk.DrawingArea
            && w.get_mapped()
            && !w.get_css_classes().includes('hourly-chart'));
        for (const w of sceneryWidgets) {
            w.connect('unmap', () => { remapCount++; });
            w.connect('map', () => { remapCount++; });
        }
        check('mapped sky backdrop and weather icons exist for observation',
            sceneryWidgets.length >= 2, `scenery=${sceneryWidgets.length}`);

        // ---- Lock 1: 5-second idle window ----------------------------------
        const idle = await measureIdleWindow(window, 5000);
        check('idle 5 s: 0 live tick callbacks',
            idle.liveTicksStart === 0 && idle.liveTicksEnd === 0 && idle.maxLiveTicks === 0,
            JSON.stringify({
                start: idle.liveTicksStart,
                end: idle.liveTicksEnd,
                max: idle.maxLiveTicks,
                details: idle.liveDetails,
            }));
        check('idle 5 s: 0 tick callback invocations',
            idle.tickInvocations === 0,
            `invocations=${idle.tickInvocations}`);
        check('idle 5 s: heartSubscriberCount() === 0',
            idle.heartSubscribers === 0 && heartSubscriberCount() === 0,
            `heart=${idle.heartSubscribers}`);
        check('idle 5 s: at most 1 paint',
            idle.hasFrameClock && idle.paints <= 1,
            `hasFrameClock=${idle.hasFrameClock} paints=${idle.paints} updates=${idle.updates}`);

        // ---- Lock 2 & 3: toggle both back on without remap + single emit ---
        const cfgEvents = [];
        const offCfg = bus.on('config-changed', kind => cfgEvents.push(kind));

        cfgEvents.length = 0;
        bus.config.set('animateSky', true);
        check('set(animateSky, true) emits exactly 1 config-changed',
            cfgEvents.length === 1 && cfgEvents[0] === 'animateSky',
            JSON.stringify(cfgEvents));

        cfgEvents.length = 0;
        bus.config.set('animateIcons', true);
        check('set(animateIcons, true) emits exactly 1 config-changed',
            cfgEvents.length === 1 && cfgEvents[0] === 'animateIcons',
            JSON.stringify(cfgEvents));

        await ctx.waitMs(250);
        const activeProbe = await measureIdleWindow(window, 400);
        check('toggling both back on restores backdrop tick callback without remap',
            remapCount === 0 && liveTickCount() > 0 && activeProbe.tickInvocations > 0,
            `remaps=${remapCount} liveTicks=${liveTickCount()} invocations=${activeProbe.tickInvocations}`);
        check('toggling both back on restores frame-heart subscribers without remap',
            remapCount === 0 && heartSubscriberCount() > 0,
            `remaps=${remapCount} heart=${heartSubscriberCount()}`);
        check('active animation actually paints frames',
            activeProbe.paints > 0,
            `paints=${activeProbe.paints}`);

        // ---- Lock 3b: win.animate action emits once & stops/resumes cleanly -
        const animateAct = window.lookup_action('animate');
        check('win.animate action exists', Boolean(animateAct));
        if (animateAct) {
            cfgEvents.length = 0;
            animateAct.activate(null); // on -> off
            check('win.animate toggle off emits exactly 1 config-changed',
                cfgEvents.length === 1,
                JSON.stringify(cfgEvents));
            await ctx.waitMs(250);
            check('win.animate toggle off drops live ticks and heart subscribers to 0',
                liveTickCount() === 0 && heartSubscriberCount() === 0,
                `liveTicks=${liveTickCount()} heart=${heartSubscriberCount()}`);

            cfgEvents.length = 0;
            animateAct.activate(null); // off -> on (without remap)
            check('win.animate toggle on emits exactly 1 config-changed',
                cfgEvents.length === 1,
                JSON.stringify(cfgEvents));
            await ctx.waitMs(250);
            check('win.animate toggle on restores live ticks and heart subscribers without remap',
                remapCount === 0 && liveTickCount() > 0 && heartSubscriberCount() > 0,
                `remaps=${remapCount} liveTicks=${liveTickCount()} heart=${heartSubscriberCount()}`);
        }

        // ---- Individual off toggles each emit once & return to zero --------
        cfgEvents.length = 0;
        bus.config.set('animateSky', false);
        check('set(animateSky, false) emits exactly 1 config-changed',
            cfgEvents.length === 1 && cfgEvents[0] === 'animateSky',
            JSON.stringify(cfgEvents));

        cfgEvents.length = 0;
        bus.config.set('animateIcons', false);
        check('set(animateIcons, false) emits exactly 1 config-changed',
            cfgEvents.length === 1 && cfgEvents[0] === 'animateIcons',
            JSON.stringify(cfgEvents));

        await ctx.waitMs(250);
        check('individual toggles back off return ticks and heart subscribers to 0',
            liveTickCount() === 0 && heartSubscriberCount() === 0,
            `liveTicks=${liveTickCount()} heart=${heartSubscriberCount()}`);

        // ---- System gtk-enable-animations gate via env-changed -------------
        bus.config.set('animateSky', true);
        bus.config.set('animateIcons', true);
        await ctx.waitMs(200);
        const gtkSettings = Gtk.Settings.get_default();
        if (gtkSettings) {
            gtkSettings.gtk_enable_animations = false;
            await ctx.waitMs(200);
            check('system gtk-enable-animations=false pauses sky and icon motion',
                bus.env.systemAnimations === false
                && liveTickCount() === 0
                && heartSubscriberCount() === 0,
                `sysAnim=${bus.env.systemAnimations} liveTicks=${liveTickCount()} heart=${heartSubscriberCount()}`);

            gtkSettings.gtk_enable_animations = true;
            await ctx.waitMs(200);
            check('system gtk-enable-animations=true resumes sky and icon motion without remap',
                remapCount === 0
                && bus.env.systemAnimations === true
                && liveTickCount() > 0
                && heartSubscriberCount() > 0,
                `remaps=${remapCount} sysAnim=${bus.env.systemAnimations} liveTicks=${liveTickCount()} heart=${heartSubscriberCount()}`);
        }

        offCfg();
    },
});

uninstallIdleProbe();

check('idle scenario completed without error or timeout',
    result.error === null && !result.timedOut,
    result.error ? String(result.error) : '');

finish('T1 IDLE');
