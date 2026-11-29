// t1-shell.js — Live-GTK4 T1 suite & REGRESSION LOCKS for workstream `shell`
// (app/src/window.js, app/src/shortcuts.js; design-doc.md §§4.9–4.12, 5, 7.3):
// - REGRESSION LOCK (red on f7f1e2f): Responsive width matrix at actual
//   get_width() for 390, 600, 601, 1040, 1440 (text scale 1.0) + 750/751
//   (text scale 1.25): split.collapsed, visible page, back-plate visibility,
//   win.back pop, plate-menu & close plate, and no child wider than window.
// - Close affordance hiding on gtk-decoration-layout omitting close.
// - Backdrop styles (animated | solid | accent): distinct classes & captures,
//   wg-dark/wg-light, aw-flat, and non-empty ground pixels for all 6 skyFloorScene.
// - Adw.ToastOverlay: toast, action callback, toast-dismiss, add-city toasts,
//   config-save-failed, and startup Config.loadNotice corrupt-backup toast.
// - REGRESSION LOCK (red on f7f1e2f): Shell-owned scope-app SHORTCUTS accels,
//   actions, 6-item app menu, Shortcuts dialog, and About (1.0.0, repo URL, credits).
// - RTL mirroring: close plate, hero end padding, narrow back/menu/close plates.
// - Lazy CityPage construction (1 page before first-content, rest on idle).
// - Empty state gating on bus.undo.pending / undo-settled + Enable My Location.
// - Window geometry stability across 3 relaunches in one sandbox + monitor clamp.

import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import Gdk from 'gi://Gdk?version=4.0';
import Gtk from 'gi://Gtk?version=4.0';
import Adw from 'gi://Adw?version=1';
import GdkPixbuf from 'gi://GdkPixbuf?version=2.0';
import { section, check, finish } from './lib/harness.js';
import {
    runUiTest, configFilePath, readConfigFile, screenshotWidget,
} from './lib/ui-driver.js';
import { ENUMS } from '../src/store.js';
import { SHORTCUTS, ABOUT_CREDITS } from '../src/shortcuts.js';
import { MainWindow } from '../src/window.js';
import { SidebarView } from '../src/sidebar.js';
import { MY_LOCATION_ID } from '../src/location.js';
import { marks } from '../src/startup.js';

const SHELL_OWNED_ACTION_IDS = new Set([
    'add-city', 'refresh', 'preferences', 'shortcuts', 'close', 'back',
    'select-city-1', 'select-city-2', 'select-city-3',
    'select-city-4', 'select-city-5', 'select-city-6',
    'select-city-7', 'select-city-8', 'select-city-9',
]);

/** Resize window so its ACTUAL `get_width()` matches `targetW` under Xvfb
 *  (compensating for the X11 10 px CSD margin delta noted in feasibility.md §3.3). */
async function resizeToActualWidth(ctx, targetW, targetH = 700) {
    const win = ctx.window;
    let res = await ctx.resize(targetW, targetH, { settleMs: 140 });
    if (res.width !== targetW) {
        const delta = targetW - res.width;
        res = await ctx.resize(targetW + delta, targetH, { settleMs: 160 });
    }
    await ctx.waitFrames(2);
    return {
        requested: targetW,
        width: win.get_width(),
        height: win.get_height(),
    };
}

/** Find any mapped widget inside window content wider than window width. */
function findOverflowingWidgets(ctx) {
    const win = ctx.window;
    const winW = win.get_width();
    const content = win.get_content();
    const offenders = [];
    ctx.walkWidgets(w => {
        if (!w || w === win || w === content) return;
        if (!w.get_mapped?.()) return;
        if (w instanceof Gtk.Popover) return false;
        const a = w.get_allocation();
        if (a.width > winW + 1) {
            offenders.push(`${w.constructor?.name ?? 'Widget'}(${(w.get_css_classes?.() ?? []).join('.')}) w=${a.width} > win=${winW}`);
        }
    }, content);
    return offenders;
}

/** Pixel difference statistics between two same-size or different-size PNG files. */
function comparePngs(pathA, pathB, { yStartFrac = 0, yEndFrac = 1 } = {}) {
    const a = GdkPixbuf.Pixbuf.new_from_file(pathA);
    const b = GdkPixbuf.Pixbuf.new_from_file(pathB);
    const w = Math.min(a.get_width(), b.get_width());
    const h = Math.min(a.get_height(), b.get_height());
    const pa = a.get_pixels();
    const pb = b.get_pixels();
    const ca = a.get_n_channels();
    const cb = b.get_n_channels();
    const sa = a.get_rowstride();
    const sb = b.get_rowstride();

    const y0 = Math.floor(h * yStartFrac);
    const y1 = Math.max(y0 + 1, Math.floor(h * yEndFrac));
    let total = 0;
    let changed = 0;
    let sumAbsDiff = 0;
    const buckets = new Set();

    for (let y = y0; y < y1; y += 2) {
        for (let x = 0; x < w; x += 2) {
            const oa = y * sa + x * ca;
            const ob = y * sb + x * cb;
            const dr = Math.abs(pa[oa] - pb[ob]);
            const dg = Math.abs(pa[oa + 1] - pb[ob + 1]);
            const db = Math.abs(pa[oa + 2] - pb[ob + 2]);
            const diff = dr + dg + db;
            sumAbsDiff += diff;
            if (diff > 6) changed++;
            total++;
            if (buckets.size < 16)
                buckets.add(`${pb[ob] >> 4},${pb[ob + 1] >> 4},${pb[ob + 2] >> 4}`);
        }
    }
    return {
        total,
        changed,
        changedFrac: total > 0 ? changed / total : 0,
        meanDiff: total > 0 ? sumAbsDiff / (total * 3) : 0,
        distinctBucketsB: buckets.size,
    };
}

/** Collect all labels recursively from a Gio.MenuModel. */
function collectMenuLabels(model, out = []) {
    if (!model) return out;
    const n = model.get_n_items();
    for (let i = 0; i < n; i++) {
        const label = model.get_item_attribute_value(
            i, Gio.MENU_ATTRIBUTE_LABEL, new GLib.VariantType('s'));
        if (label) out.push(label.get_string()[0]);
        for (const linkName of [Gio.MENU_LINK_SECTION, Gio.MENU_LINK_SUBMENU]) {
            const sub = model.get_item_link(i, linkName);
            if (sub) collectMenuLabels(sub, out);
        }
    }
    return out;
}

function primaryMonitorSize() {
    try {
        const mons = Gdk.Display.get_default()?.get_monitors();
        if (mons && mons.get_n_items() > 0) {
            const geo = mons.get_item(0).get_geometry();
            return { width: geo.width, height: geo.height };
        }
    } catch { /* fallback */ }
    return { width: 1500, height: 1000 };
}

// ============================================================================
// RUN 1: Breakpoints, plates, backdrop styles, ground scenes, toasts, actions,
//        SHORTCUTS, About, and RTL mirroring
// ============================================================================
section('Shell core: breakpoints, plates, backdrops, ground scenes, toasts, shortcuts, About, RTL');

const r1 = runUiTest({
    config: {
        version: 2,
        backdropStyle: 'animated',
        animateSky: false,
        animateIcons: false,
        skyFloor: false,
        skyFloorScene: 'auto',
        textEmboss: true,
        window: { width: 1040, height: 700, maximized: false },
    },
    scenario: async ctx => {
        const { app, window, bus } = ctx;
        const gtkSettings = Gtk.Settings.get_default();
        if (gtkSettings)
            gtkSettings.gtk_xft_dpi = 96 * 1024; // pin text-scaling-factor = 1.0

        await ctx.waitForMapped();
        await ctx.waitForForecasts();
        await ctx.waitFrames(3);

        const split = ctx.findFirst(w => w instanceof Adw.NavigationSplitView);
        const sidebar = ctx.findFirst(w => w instanceof SidebarView);
        const toastOverlay = ctx.findFirst(w => w instanceof Adw.ToastOverlay);
        const windowSky = window.get_content()?.get_child?.();
        const backPlate = ctx.findFirst(w => w.get_css_classes?.().includes('back-plate'));
        const closeBtn = ctx.findFirst(w => w.get_css_classes?.().includes('win-close'));
        const backAct = window.lookup_action('back');

        check('shell structure has NavigationSplitView inside Adw.ToastOverlay',
            Boolean(split) && Boolean(toastOverlay) && Boolean(sidebar)
            && Boolean(backPlate) && Boolean(closeBtn) && Boolean(backAct));

        const [winMinW] = window.measure(Gtk.Orientation.HORIZONTAL, -1);
        check('MainWindow minimum width <= 360 px', winMinW <= 360, `minW=${winMinW}`);

        // ---- REGRESSION LOCK 1: Responsive width matrix (scale 1.0 + 1.25) ---
        const layoutEvents = [];
        const offLayout = bus.on('layout-changed', ev => layoutEvents.push(ev));

        const matrix1x = [
            { req: 1440, collapsed: false, tier: 'wide' },
            { req: 1040, collapsed: false, tier: 'medium' },
            { req: 601, collapsed: false, tier: 'medium' },
            { req: 600, collapsed: true, tier: 'narrow' },
            { req: 390, collapsed: true, tier: 'narrow' },
        ];

        const firstCityId = bus.config.cities[0].id;

        for (const row of matrix1x) {
            const sz = await resizeToActualWidth(ctx, row.req, 700);
            const hasNarrowClass = window.get_css_classes().includes('narrow');
            check(`width ${row.req} (scale 1.0): actual=${sz.width}, collapsed=${row.collapsed}, tier=${row.tier}`,
                sz.width === row.req
                && split.collapsed === row.collapsed
                && bus.layout?.tier === row.tier
                && bus.layout?.collapsed === row.collapsed
                && hasNarrowClass === row.collapsed,
                `actual=${sz.width} collapsed=${split.collapsed} layout=${JSON.stringify(bus.layout)} narrowCls=${hasNarrowClass}`);

            if (row.collapsed) {
                // Ensure city list root first
                if (split.show_content) {
                    split.set_show_content(false);
                    await ctx.waitFrames(2);
                }
                const listOverflow = findOverflowingWidgets(ctx);
                check(`width ${row.req} list root: sidebar visible, back-plate hidden, no overflow`,
                    split.show_content === false
                    && !backPlate.get_visible()
                    && backAct.enabled === false
                    && listOverflow.length === 0,
                    `show=${split.show_content} backVis=${backPlate.get_visible()} backEn=${backAct.enabled} ovf=${listOverflow.join('; ')}`);

                // Push city page via sidebar city-activated
                sidebar.emit('city-activated', firstCityId);
                await ctx.waitFrames(3);
                if (row.req === 390)
                    ctx.screenshot('shell-narrow-390.png');
                const plateMenu = ctx.findFirst(w => w.get_css_classes?.().includes('plate-menu'));
                const backAlloc = backPlate.get_allocation();
                const closeAlloc = closeBtn.get_allocation();
                const menuAlloc = plateMenu?.get_allocation?.() ?? { width: 0, height: 0 };
                const cityOverflow = findOverflowingWidgets(ctx);

                check(`width ${row.req} city page: pushed, 44 px back/menu/close plates visible, win.back enabled, no overflow`,
                    split.show_content === true
                    && backPlate.get_visible() && backPlate.get_mapped()
                    && backAlloc.width >= 44 && backAlloc.height >= 44
                    && Boolean(plateMenu) && plateMenu.get_visible() && plateMenu.get_mapped()
                    && menuAlloc.width >= 44 && menuAlloc.height >= 44
                    && closeBtn.get_visible() && closeBtn.get_mapped()
                    && closeAlloc.width >= 44 && closeAlloc.height >= 44
                    && backAct.enabled === true
                    && cityOverflow.length === 0,
                    `show=${split.show_content} back=${backAlloc.width}x${backAlloc.height} menu=${menuAlloc.width}x${menuAlloc.height} close=${closeAlloc.width}x${closeAlloc.height} ovf=${cityOverflow.join('; ')}`);

                // Pop back via win.back
                window.activate_action('back', null);
                await ctx.waitFrames(3);
                check(`width ${row.req}: win.back pops to city list root`,
                    split.show_content === false
                    && !backPlate.get_visible()
                    && backAct.enabled === false,
                    `show=${split.show_content} backVis=${backPlate.get_visible()} backEn=${backAct.enabled}`);
            } else {
                const wideOverflow = findOverflowingWidgets(ctx);
                check(`width ${row.req} split: back-plate hidden, win.back disabled, close visible, no overflow`,
                    !backPlate.get_visible()
                    && backAct.enabled === false
                    && closeBtn.get_visible()
                    && wideOverflow.length === 0,
                    `backVis=${backPlate.get_visible()} closeVis=${closeBtn.get_visible()} ovf=${wideOverflow.join('; ')}`);
            }
        }

        check('layout-changed emitted across wide -> medium -> narrow transitions',
            layoutEvents.some(e => e.tier === 'medium' && !e.collapsed)
            && layoutEvents.some(e => e.tier === 'narrow' && e.collapsed),
            JSON.stringify(layoutEvents));
        offLayout();

        // Text-scaling-factor 1.25: 600sp collapses at 750 px!
        if (gtkSettings) {
            gtkSettings.gtk_xft_dpi = Math.round(96 * 1024 * 1.25);
            await ctx.waitMs(120);
            const sz750 = await resizeToActualWidth(ctx, 750, 700);
            const ovf750 = findOverflowingWidgets(ctx);
            check('text-scaling-factor 1.25 at actual 750 px collapses (600sp = 750 px)',
                sz750.width === 750
                && split.collapsed === true
                && bus.layout?.tier === 'narrow'
                && window.get_css_classes().includes('narrow')
                && ovf750.length === 0,
                `actual=${sz750.width} collapsed=${split.collapsed} layout=${JSON.stringify(bus.layout)} ovf=${ovf750.join('; ')}`);

            sidebar.emit('city-activated', firstCityId);
            await ctx.waitFrames(2);
            const pushed750 = split.show_content === true && backPlate.get_visible() && backAct.enabled;
            window.activate_action('back', null);
            await ctx.waitFrames(2);
            check('text-scaling-factor 1.25 at 750 px: push + back-plate + win.back pop',
                pushed750 && split.show_content === false && !backPlate.get_visible());

            const sz751 = await resizeToActualWidth(ctx, 751, 700);
            const ovf751 = findOverflowingWidgets(ctx);
            check('text-scaling-factor 1.25 at actual 751 px stays uncollapsed',
                sz751.width === 751
                && split.collapsed === false
                && bus.layout?.tier === 'medium'
                && ovf751.length === 0,
                `actual=${sz751.width} collapsed=${split.collapsed} layout=${JSON.stringify(bus.layout)} ovf=${ovf751.join('; ')}`);

            gtkSettings.gtk_xft_dpi = 96 * 1024;
            await ctx.waitMs(100);
        }

        await resizeToActualWidth(ctx, 1040, 700);

        // ---- Close affordance hiding on gtk-decoration-layout ----------------
        if (gtkSettings) {
            const origDeco = gtkSettings.gtk_decoration_layout;
            gtkSettings.gtk_decoration_layout = 'menu:minimize,maximize';
            await ctx.waitFrames(2);
            const hiddenNoClose = !closeBtn.get_visible();
            gtkSettings.gtk_decoration_layout = origDeco || 'menu:minimize,maximize,close';
            await ctx.waitFrames(2);
            const restoredClose = closeBtn.get_visible();
            check('win-close hides when gtk-decoration-layout has no close button',
                hiddenNoClose && restoredClose,
                `hidden=${hiddenNoClose} restored=${restoredClose}`);

            // B7: narrow city-list root sidebar close button also honors gtk-decoration-layout
            await resizeToActualWidth(ctx, 390, 700);
            if (split.show_content) {
                split.set_show_content(false);
                await ctx.waitFrames(2);
            }
            const narrowSidebarClose = ctx.findFirst(
                w => w.get_css_classes?.().includes('sidebar-close'), sidebar);
            const visibleByDefault = Boolean(narrowSidebarClose?.get_visible()) && !closeBtn.get_visible();
            gtkSettings.gtk_decoration_layout = 'menu:';
            await ctx.waitFrames(2);
            const hiddenInNarrowDeco = !narrowSidebarClose?.get_visible() && !closeBtn.get_visible();
            gtkSettings.gtk_decoration_layout = origDeco || 'menu:minimize,maximize,close';
            await ctx.waitFrames(2);
            const restoredInNarrowDeco = Boolean(narrowSidebarClose?.get_visible()) && !closeBtn.get_visible();
            check('B7: narrow sidebar close button honors gtk-decoration-layout',
                visibleByDefault && hiddenInNarrowDeco && restoredInNarrowDeco,
                `default=${visibleByDefault} hidden=${hiddenInNarrowDeco} restored=${restoredInNarrowDeco}`);

            // B7: narrow sidebar close button also hides when window is fullscreened
            window.fullscreen();
            await ctx.waitMs(100);
            await ctx.waitFrames(2);
            let simulatedFullscreen = false;
            if (!window.fullscreened) {
                // Headless Xvfb has no WM to honor _NET_WM_STATE_FULLSCREEN; exercise
                // the real notify::fullscreened -> #syncChrome -> #isCloseAllowed path.
                simulatedFullscreen = true;
                Object.defineProperty(window, 'fullscreened', {
                    configurable: true,
                    get: () => true,
                });
                window.notify('fullscreened');
                await ctx.waitFrames(1);
            }
            const hiddenFullscreen = !narrowSidebarClose?.get_visible() && !closeBtn.get_visible();
            if (simulatedFullscreen) {
                delete window.fullscreened;
                window.notify('fullscreened');
            }
            window.unfullscreen();
            await ctx.waitFrames(2);
            const restoredUnfullscreen = Boolean(narrowSidebarClose?.get_visible());
            check('B7: narrow sidebar close button hides while fullscreened and restores on unfullscreen',
                hiddenFullscreen && restoredUnfullscreen,
                `hidden=${hiddenFullscreen} restored=${restoredUnfullscreen} simulated=${simulatedFullscreen}`);

            await resizeToActualWidth(ctx, 1040, 700);
        }

        // ---- Backdrop styles: animated | solid | accent ----------------------
        const styleManager = Adw.StyleManager.get_default();
        styleManager.color_scheme = Adw.ColorScheme.FORCE_LIGHT;
        await ctx.waitFrames(2);
        check('wg-light class reflects light StyleManager',
            window.get_css_classes().includes('wg-light')
            && !window.get_css_classes().includes('wg-dark'));

        styleManager.color_scheme = Adw.ColorScheme.FORCE_DARK;
        await ctx.waitFrames(2);
        check('wg-dark class reflects dark StyleManager',
            window.get_css_classes().includes('wg-dark')
            && !window.get_css_classes().includes('wg-light'));

        styleManager.color_scheme = Adw.ColorScheme.FORCE_LIGHT;
        await ctx.waitFrames(2);

        // textEmboss -> aw-flat
        bus.config.set('textEmboss', false);
        await ctx.waitFrames(1);
        const flatOn = window.get_css_classes().includes('aw-flat');
        bus.config.set('textEmboss', true);
        await ctx.waitFrames(1);
        const flatOff = !window.get_css_classes().includes('aw-flat');
        check('textEmboss=false applies aw-flat and true removes it',
            flatOn && flatOff, `on=${flatOn} off=${flatOff}`);

        // Distinct classes & distinct captures for animated, solid, accent
        const captures = {};
        for (const style of ['animated', 'solid', 'accent']) {
            bus.config.set('backdropStyle', style);
            await ctx.waitFrames(3);
            const cls = window.get_css_classes();
            const wantSkyWin = style !== 'accent';
            check(`backdropStyle=${style}: window classes & sky visibility`,
                cls.includes(`backdrop-${style}`)
                && cls.includes('sky-window') === wantSkyWin
                && windowSky.get_visible() === wantSkyWin,
                `cls=${cls.join(',')} skyVis=${windowSky.get_visible()}`);
            const shotPath = `shell-backdrop-${style}.png`;
            const shot = ctx.screenshot(shotPath);
            check(`backdropStyle=${style}: screenshot captured`, shot.ok, JSON.stringify(shot));
            captures[style] = shotPath;
        }
        const diffAnimSolid = comparePngs(captures.animated, captures.solid);
        const diffAnimAccent = comparePngs(captures.animated, captures.accent);
        const diffSolidAccent = comparePngs(captures.solid, captures.accent);
        check('three backdrop styles produce distinct pixel captures',
            diffAnimSolid.changedFrac > 0.05
            && diffAnimAccent.changedFrac > 0.05
            && diffSolidAccent.changedFrac > 0.05,
            `a-s=${diffAnimSolid.changedFrac.toFixed(3)} a-c=${diffAnimAccent.changedFrac.toFixed(3)} s-c=${diffSolidAccent.changedFrac.toFixed(3)}`);

        // ---- Ground scenes: every skyFloorScene paints non-empty ground ------
        bus.config.set('backdropStyle', 'animated');
        bus.config.set('skyFloor', false);
        await ctx.waitFrames(3);
        const baseSkyPath = 'shell-sky-nofloor.png';
        const baseShot = screenshotWidget(windowSky, baseSkyPath);
        check('baseline sky (skyFloor=false) captured', baseShot.ok);

        bus.config.set('skyFloor', true);
        for (const scene of ENUMS.skyFloorScene) {
            bus.config.set('skyFloorScene', scene);
            await ctx.waitFrames(3);
            const scenePath = `shell-floor-${scene}.png`;
            const sShot = screenshotWidget(windowSky, scenePath);
            const cmp = comparePngs(baseSkyPath, scenePath, { yStartFrac: 0.65, yEndFrac: 1.0 });
            check(`skyFloorScene=${scene} paints non-empty ground pixels`,
                sShot.ok && cmp.changed > 100 && cmp.distinctBucketsB > 1,
                `changed=${cmp.changed}/${cmp.total} meanDiff=${cmp.meanDiff.toFixed(1)} buckets=${cmp.distinctBucketsB}`);
        }
        bus.config.set('skyFloor', false);
        await ctx.waitFrames(2);

        // ---- ToastOverlay: toast, button callback, toast-dismiss, add-city ---
        let toastActionCalled = false;
        bus.emit('toast', {
            id: 'test-toast-action',
            title: 'Actionable toast title',
            button: 'Undo Now',
            onAction: () => { toastActionCalled = true; },
            timeoutSec: 0,
        });
        await ctx.waitFrames(3);
        const toastLbl = ctx.findFirst(
            w => w instanceof Gtk.Label && w.label === 'Actionable toast title' && w.get_mapped(),
            toastOverlay);
        const toastBtn = ctx.findFirst(
            w => w instanceof Gtk.Button && w.label === 'Undo Now' && w.get_mapped(),
            toastOverlay);
        check('toast event displays title and action button in ToastOverlay',
            window.hasToast('test-toast-action') && Boolean(toastLbl) && Boolean(toastBtn));
        if (toastBtn) {
            toastBtn.emit('clicked');
            await ctx.waitFrames(2);
        }
        check('toast action button invokes onAction callback', toastActionCalled);

        bus.emit('toast', {
            id: 'test-toast-dismiss',
            title: 'Dismiss me by id',
            timeoutSec: 0,
        });
        await ctx.waitFrames(3);
        const seenBeforeDismiss = window.hasToast('test-toast-dismiss')
            && Boolean(ctx.findFirst(
                w => w instanceof Gtk.Label && w.label === 'Dismiss me by id' && w.get_mapped(),
                toastOverlay));
        bus.emit('toast-dismiss', 'test-toast-dismiss');
        await ctx.waitMs(350);
        await ctx.waitFrames(2);
        const goneAfterDismiss = !window.hasToast('test-toast-dismiss')
            && !ctx.findFirst(
                w => w instanceof Gtk.Label && w.label === 'Dismiss me by id' && w.get_mapped(),
                toastOverlay);
        check('toast-dismiss removes active toast by id',
            seenBeforeDismiss && goneAfterDismiss,
            `before=${seenBeforeDismiss} after=${goneAfterDismiss}`);

        // add-city onPick handler toasts: Added {city} and duplicate guard
        const addedRes = window.addCityFromPicker({
            name: 'Berlin', admin1: 'Berlin', country: 'Germany', countryCode: 'DE',
            latitude: 52.52, longitude: 13.405, timezone: 'Europe/Berlin',
        });
        await ctx.waitFrames(3);
        const addedToastOk = Boolean(addedRes?.created) && Boolean(ctx.findFirst(
            w => w instanceof Gtk.Label && w.label === 'Added Berlin' && w.get_mapped(),
            toastOverlay));
        const dupRes = window.addCityFromPicker({
            name: 'Berlin', admin1: 'Berlin', country: 'Germany', countryCode: 'DE',
            latitude: 52.52, longitude: 13.405, timezone: 'Europe/Berlin',
        });
        await ctx.waitFrames(3);
        const dupToastOk = dupRes?.created === false && Boolean(ctx.findFirst(
            w => w instanceof Gtk.Label && w.label === 'Berlin is already in your list' && w.get_mapped(),
            toastOverlay));
        check('win.add-city onPick emits Added and duplicate-city toasts',
            addedToastOk && dupToastOk,
            `added=${addedToastOk} dup=${dupToastOk}`);
        if (addedRes?.id)
            bus.config.removeCity(addedRes.id);
        bus.emit('toast-dismiss', 'add-city');

        // config-save-failed toast
        bus.emit('config-save-failed');
        await ctx.waitFrames(2);
        check('config-save-failed emits save-error toast',
            window.hasToast('config-save-failed'));
        bus.emit('toast-dismiss', 'config-save-failed');

        // ---- REGRESSION LOCK 2: Shell SHORTCUTS, actions, menu, About --------
        const shellAppRows = SHORTCUTS.filter(
            r => r.scope === 'app' && SHELL_OWNED_ACTION_IDS.has(r.id));
        const badAccels = [];
        const missingActions = [];
        for (const row of shellAppRows) {
            const actionName = row.action.replace(/^win\./, '').replace(/\(.*\)$/, '');
            if (!window.lookup_action(actionName))
                missingActions.push(row.action);
            for (const acc of row.accels) {
                const got = app.get_actions_for_accel(acc);
                if (!got.includes(row.action))
                    badAccels.push(`${acc}->expected ${row.action} got [${got.join(',')}]`);
            }
        }
        check('all shell-owned scope-app SHORTCUTS match get_actions_for_accel and exist on window',
            shellAppRows.length === 15 && badAccels.length === 0 && missingActions.length === 0,
            `rows=${shellAppRows.length} badAccels=${badAccels.join('; ')} missing=${missingActions.join(',')}`);

        // win.select-city(2) switches active city
        const c0 = bus.config.cities[0].id;
        const c1 = bus.config.cities[1].id;
        window.activate_action('select-city', new GLib.Variant('i', 2));
        await ctx.waitFrames(2);
        const switchedTo2 = bus.config.activeCityId === c1;
        window.activate_action('select-city', new GLib.Variant('i', 1));
        await ctx.waitFrames(2);
        check('win.select-city(i) switches active city',
            switchedTo2 && bus.config.activeCityId === c0);

        // win.units toggles metric/imperial
        window.activate_action('units', new GLib.Variant('s', 'imperial'));
        const wentImperial = bus.config.units === 'imperial';
        window.activate_action('units', new GLib.Variant('s', 'metric'));
        check('win.units changes units in config',
            wentImperial && bus.config.units === 'metric');

        // App menu items
        const sidebarMenuBtn = ctx.findFirst(w => w instanceof Gtk.MenuButton, sidebar);
        const menuLabels = collectMenuLabels(sidebarMenuBtn?.get_menu_model?.());
        const requiredMenu = [
            'Organize Cities', 'Refresh All', 'Units',
            'Preferences…', 'Keyboard Shortcuts', 'About WeatherGlass',
        ];
        const missingMenu = requiredMenu.filter(l => !menuLabels.includes(l));
        check('app menu contains all 6 required items',
            missingMenu.length === 0,
            `got=[${menuLabels.join(', ')}] missing=[${missingMenu.join(', ')}]`);

        // About dialog website, version, and provider + advisory credits
        window.activate_action('about', null);
        await ctx.waitFrames(2);
        const aboutDlg = window.get_visible_dialog();
        const allCreditEntries = ABOUT_CREDITS.flatMap(s => s.entries).join(' | ');
        check('About dialog has version 1.0.0, official repo website, and data+advisory credits',
            aboutDlg instanceof Adw.AboutDialog
            && aboutDlg.version === '1.0.0'
            && aboutDlg.website === 'https://github.com/vijaybala-lang/weatherglass'
            && allCreditEntries.includes('Open-Meteo')
            && allCreditEntries.includes('MET Norway (CC BY-SA 4.0)')
            && allCreditEntries.includes('NOAA National Weather Service')
            && allCreditEntries.includes('ECCC')
            && allCreditEntries.includes('MeteoAlarm'),
            `v=${aboutDlg?.version} url=${aboutDlg?.website}`);
        aboutDlg?.force_close();
        await ctx.waitFrames(1);

        // ---- RTL mirroring: close plate, hero end padding, narrow plates -----
        await resizeToActualWidth(ctx, 1040, 700);
        const winW = window.get_width();
        const ltrCloseRect = ctx.rectInRoot(closeBtn);
        const heroTemp = ctx.findFirst(
            w => w.get_css_classes?.().includes('hero-temp') && w.get_mapped());
        const heroClock = ctx.findFirst(
            w => w.get_css_classes?.().includes('hero-clock') && w.get_mapped());
        const ltrTempRect = ctx.rectInRoot(heroTemp);
        const ltrClockRect = ctx.rectInRoot(heroClock);

        // Measure narrow plates in LTR
        await resizeToActualWidth(ctx, 390, 700);
        sidebar.emit('city-activated', c0);
        await ctx.waitFrames(3);
        const ltrBackRect = ctx.rectInRoot(backPlate);
        const ltrNarrowCloseRect = ctx.rectInRoot(closeBtn);

        // Flip to RTL
        Gtk.Widget.set_default_direction(Gtk.TextDirection.RTL);
        window.set_direction(Gtk.TextDirection.RTL);
        await ctx.waitFrames(3);
        const rtlBackRect = ctx.rectInRoot(backPlate);
        const rtlNarrowCloseRect = ctx.rectInRoot(closeBtn);
        const narrowW = window.get_width();

        await resizeToActualWidth(ctx, 1040, 700);
        const rtlCloseRect = ctx.rectInRoot(closeBtn);
        const rtlTempRect = ctx.rectInRoot(heroTemp);
        const rtlClockRect = ctx.rectInRoot(heroClock);
        const rtlWinW = window.get_width();

        // In LTR: close on right (> W/2), temp left of clock.
        // In RTL: close on left (< W/2), temp right of clock, and hero end clearance flips to left!
        const rtlHeroLeftPad = rtlClockRect ? rtlClockRect.x : 9999;
        const ltrHeroRightPad = ltrClockRect ? (winW - (ltrClockRect.x + ltrClockRect.width)) : 0;

        check('RTL mirrors wide close plate corner and hero layout/end padding',
            Boolean(ltrCloseRect) && Boolean(rtlCloseRect)
            && ltrCloseRect.x > winW / 2
            && rtlCloseRect.x + rtlCloseRect.width < rtlWinW / 2
            && Boolean(ltrTempRect) && Boolean(ltrClockRect)
            && Boolean(rtlTempRect) && Boolean(rtlClockRect)
            && ltrTempRect.x < ltrClockRect.x
            && rtlTempRect.x > rtlClockRect.x
            && ltrHeroRightPad >= 40 && rtlHeroLeftPad >= 40,
            `ltrClose=${ltrCloseRect?.x} rtlClose=${rtlCloseRect?.x} ltrClockRightPad=${ltrHeroRightPad} rtlClockLeftPad=${rtlHeroLeftPad}`);

        check('RTL mirrors collapsed narrow back-plate and close-plate corners',
            Boolean(ltrBackRect) && Boolean(rtlBackRect)
            && Boolean(ltrNarrowCloseRect) && Boolean(rtlNarrowCloseRect)
            && ltrBackRect.x < narrowW / 2
            && ltrNarrowCloseRect.x > narrowW / 2
            && rtlBackRect.x > narrowW / 2
            && rtlNarrowCloseRect.x + rtlNarrowCloseRect.width < narrowW / 2,
            `ltrBack=${ltrBackRect?.x} rtlBack=${rtlBackRect?.x} ltrClose=${ltrNarrowCloseRect?.x} rtlClose=${rtlNarrowCloseRect?.x}`);

        // Restore LTR
        Gtk.Widget.set_default_direction(Gtk.TextDirection.LTR);
        window.set_direction(Gtk.TextDirection.LTR);
        await ctx.waitFrames(2);
    },
});

check('shell core scenario completed without error or timeout',
    r1.error === null && !r1.timedOut,
    r1.error ? String(r1.error) : '');

// ============================================================================
// RUN 2: Lazy CityPage construction + startup marks (held transport)
// ============================================================================
section('Lazy pages (only active built in sync, rest on idle after first-content)');

const r2 = runUiTest({
    holdRoutes: true,
    config: {
        version: 2,
        backdropStyle: 'animated',
        animateSky: false,
        animateIcons: false,
        window: { width: 1040, height: 700, maximized: false },
    },
    scenario: async ctx => {
        const { window, bus, transport } = ctx;
        await ctx.waitForMapped();
        await ctx.waitFrames(2);

        const initialPages = window.pageCount;
        const marksBefore = marks();
        check('before first-content: only active CityPage is built (pageCount === 1)',
            initialPages === 1
            && bus.config.cities.length === 4
            && marksBefore.some(m => m.name === 'window-mapped')
            && !marksBefore.some(m => m.name === 'first-content'),
            `pages=${initialPages} cities=${bus.config.cities.length} marks=${JSON.stringify(marksBefore)}`);

        // Selecting another city before first-content builds ONLY that page on demand
        const c0 = bus.config.cities[0].id;
        const c2 = bus.config.cities[2].id;
        bus.config.setActiveCity(c2);
        await ctx.waitFrames(1);
        const onSelectPages = window.pageCount;
        check('selecting another city before first-content builds it on demand (pageCount === 2)',
            onSelectPages === 2,
            `pages=${onSelectPages}`);
        bus.config.setActiveCity(c0);
        await ctx.waitFrames(1);

        // Release held city-0 forecast + alerts -> first-content fires -> rest build lazily on idle
        transport.release();
        await ctx.waitFor(() => {
            if (transport.heldCount() > 0) transport.release();
            return marks().some(m => m.name === 'first-content');
        }, { timeoutMs: 6000, pollMs: 25, label: 'first-content mark' });
        await ctx.waitFor(() => window.pageCount === bus.config.cities.length,
            { timeoutMs: 5000, label: 'lazy pages built after first-content' });

        check('after first-content: remaining CityPages build lazily via idle',
            window.pageCount === bus.config.cities.length
            && marks().some(m => m.name === 'first-content'),
            `pages=${window.pageCount}`);
    },
});

check('lazy pages scenario completed without error or timeout',
    r2.error === null && !r2.timedOut,
    r2.error ? String(r2.error) : '');

// ============================================================================
// RUN 3: Empty state gating on bus.undo.pending / undo-settled + Enable My Location
// ============================================================================
section('Empty state gating (undo-settled) and Enable My Location CTA');

const r3 = runUiTest({
    config: {
        version: 2,
        autoLocation: false,
        animateSky: false,
        animateIcons: false,
        cities: [{
            id: 'only-city',
            name: 'Bengaluru',
            admin1: 'Karnataka',
            country: 'India',
            countryCode: 'IN',
            latitude: 12.9716,
            longitude: 77.5946,
            timezone: 'Asia/Kolkata',
        }],
        activeCityId: 'only-city',
        window: { width: 1040, height: 700, maximized: false },
    },
    scenario: async ctx => {
        const { window, bus } = ctx;
        await ctx.waitForMapped();
        await ctx.waitForForecasts();
        await ctx.waitFrames(2);

        // Simulate UndoController holding a pending removal of the last city
        bus.undo = { pending: true };
        bus.config.removeCity('only-city');
        await ctx.waitFrames(2);

        const emptyPage = ctx.findFirst(w => w.get_css_classes?.().includes('empty-state-page'));
        check('empty state stays hidden while bus.undo.pending is true',
            bus.config.cities.length === 0
            && (!emptyPage || !emptyPage.get_mapped()),
            `mapped=${emptyPage?.get_mapped?.()}`);

        // Now settle Undo -> empty state MUST appear!
        bus.undo.pending = false;
        bus.emit('undo-settled');
        await ctx.waitFrames(3);
        ctx.screenshot('shell-empty.png');

        const heading = ctx.findFirst(
            w => w instanceof Gtk.Label && w.label === 'No cities yet.' && w.get_mapped(),
            emptyPage);
        const subtitle = ctx.findFirst(
            w => w instanceof Gtk.Label
                && w.label === 'Add a city or region to see its forecast here.'
                && w.get_mapped(),
            emptyPage);
        const addBtn = ctx.findFirst(
            w => w instanceof Gtk.Button && w.label === 'Add a City' && w.get_mapped(),
            emptyPage);
        const locBtn = ctx.findFirst(
            w => w instanceof Gtk.Button && w.get_css_classes?.().includes('empty-secondary') && w.get_mapped(),
            emptyPage);
        const privacy = ctx.findFirst(
            w => w instanceof Gtk.Label && w.label.includes('GNOME Location Services') && w.get_mapped(),
            emptyPage);
        const glyph84 = ctx.findFirst(
            w => w instanceof Gtk.DrawingArea && w.get_mapped()
                && w.get_content_width?.() === 84 && w.get_content_height?.() === 84,
            emptyPage);

        const locRect = ctx.rectInRoot(locBtn);
        const privRect = ctx.rectInRoot(privacy);
        check('empty state appears after undo-settled with 84 px glyph, copy, 44 px CTAs, and privacy caption below CTAs',
            Boolean(emptyPage?.get_mapped?.())
            && Boolean(glyph84)
            && Boolean(heading) && Boolean(subtitle)
            && Boolean(addBtn) && addBtn.get_allocation().height >= 44
            && Boolean(locBtn) && locBtn.get_allocation().height >= 44
            && Boolean(privacy)
            && Boolean(locRect) && Boolean(privRect) && privRect.y > locRect.y,
            `mapped=${emptyPage?.get_mapped?.()} glyph=${Boolean(glyph84)} addH=${addBtn?.get_allocation?.().height} locH=${locBtn?.get_allocation?.().height} locY=${locRect?.y} privY=${privRect?.y}`);

        // Clicking Enable My Location sets autoLocation=true and leaves empty state
        locBtn?.emit('clicked');
        await ctx.waitFrames(3);
        check('Enable My Location button enables autoLocation and leaves empty state',
            bus.config.autoLocation === true && !emptyPage?.get_mapped?.(),
            `autoLoc=${bus.config.autoLocation} emptyMapped=${emptyPage?.get_mapped?.()}`);
    },
});

check('empty state scenario completed without error or timeout',
    r3.error === null && !r3.timedOut,
    r3.error ? String(r3.error) : '');

// ============================================================================
// RUN 4: Startup Config.loadNotice corrupt-backup toast
// ============================================================================
section('Startup Config.loadNotice corrupt-backup toast');

const r4 = runUiTest({
    beforeRun: () => {
        // Write intentionally corrupt JSON to config.json before startup
        const cfgPath = configFilePath();
        const file = Gio.File.new_for_path(cfgPath);
        const parent = file.get_parent();
        if (parent) GLib.mkdir_with_parents(parent.get_path(), 0o700);
        file.replace_contents(
            new TextEncoder().encode('{ not valid json !!!'),
            null, false, Gio.FileCreateFlags.NONE, null);
    },
    scenario: async ctx => {
        const { window, bus } = ctx;
        await ctx.waitForMapped();
        await ctx.waitFrames(3);
        check('corrupt config triggers Config.loadNotice and startup toast',
            bus.config.loadNotice?.kind === 'corrupt-backup'
            && window.hasToast('config-load-notice'),
            `notice=${JSON.stringify(bus.config.loadNotice)} hasToast=${window.hasToast('config-load-notice')}`);
    },
});

check('corrupt config startup toast scenario completed cleanly',
    r4.error === null && !r4.timedOut,
    r4.error ? String(r4.error) : '');

// ============================================================================
// RUN 5–7: Geometry persistence stable across 3 relaunches in one sandbox
// ============================================================================
section('Window geometry: stable across 3 relaunches & clamped when oversized');

const geomTarget = { width: 920, height: 660, maximized: false };
let relaunch1Size = null;
let relaunch2Size = null;
let relaunch3Size = null;

// Launch 1 (seeded 920x660)
const g1 = runUiTest({
    config: {
        version: 2,
        animateSky: false,
        animateIcons: false,
        window: { ...geomTarget },
    },
    scenario: async ctx => {
        await ctx.waitForMapped();
        await ctx.waitFrames(2);
        relaunch1Size = ctx.window.get_default_size();
    },
});
const diskAfter1 = readConfigFile()?.window;

// Launch 2 (reuse same sandbox config — no re-seed!)
const g2 = runUiTest({
    scenario: async ctx => {
        await ctx.waitForMapped();
        await ctx.waitFrames(2);
        relaunch2Size = ctx.window.get_default_size();
    },
});
const diskAfter2 = readConfigFile()?.window;

// Launch 3 (reuse same sandbox config — no re-seed, then resize & verify persistence!)
const g3 = runUiTest({
    scenario: async ctx => {
        await ctx.waitForMapped();
        await ctx.waitFrames(2);
        relaunch3Size = ctx.window.get_default_size();
        ctx.window.set_default_size(860, 620);
        await ctx.waitMs(420); // beat geometry save debounce
    },
});
const diskAfter3 = readConfigFile()?.window;

check('window geometry stays exact 920x660 across 3 relaunches (no 10 px shrink loop)',
    g1.error === null && g2.error === null && g3.error === null
    && relaunch1Size?.[0] === 920 && relaunch1Size?.[1] === 660
    && relaunch2Size?.[0] === 920 && relaunch2Size?.[1] === 660
    && relaunch3Size?.[0] === 920 && relaunch3Size?.[1] === 660
    && diskAfter1?.width === 920 && diskAfter1?.height === 660
    && diskAfter2?.width === 920 && diskAfter2?.height === 660
    && diskAfter3?.width === 860 && diskAfter3?.height === 620,
    JSON.stringify({ relaunch1Size, relaunch2Size, relaunch3Size, diskAfter1, diskAfter2, diskAfter3 }));

// Launch 4: Oversized geometry clamped to monitor bounds
const g4 = runUiTest({
    config: {
        version: 2,
        animateSky: false,
        animateIcons: false,
        window: { width: 4800, height: 3200, maximized: false },
    },
    scenario: async ctx => {
        await ctx.waitForMapped();
        await ctx.waitFrames(2);
        const mon = primaryMonitorSize();
        const [dw, dh] = ctx.window.get_default_size();
        const aw = ctx.window.get_width();
        const ah = ctx.window.get_height();
        check('oversized saved geometry is clamped to monitor bounds',
            dw <= mon.width && dh <= mon.height
            && aw <= mon.width && ah <= mon.height
            && dw >= 360 && dh >= 480,
            `def=${dw}x${dh} alloc=${aw}x${ah} mon=${mon.width}x${mon.height}`);
    },
});

check('oversized geometry clamp scenario completed cleanly',
    g4.error === null && !g4.timedOut,
    g4.error ? String(g4.error) : '');

// ============================================================================
// RUN 8 (B7): MainWindow.vfunc_dispose() tears down SidebarView & CityRow
// subscriptions and tickers (zero leaked bus listeners after window destroy)
// ============================================================================
section('B7: MainWindow.vfunc_dispose() cleans up SidebarView & CityRow subscriptions');

const rDispose = runUiTest({
    config: {
        version: 2,
        animateSky: false,
        animateIcons: false,
        window: { width: 1040, height: 700, maximized: false },
    },
    scenario: async ctx => {
        const { app, bus, clock } = ctx;
        await ctx.waitForMapped();
        await ctx.waitForForecasts();
        await ctx.waitFrames(2);

        // Attach a mock pinned @me city so SidebarView creates BOTH #pinnedRow and saved CityRows.
        const origLocCity = bus.location.city.bind(bus.location);
        const mockMe = {
            id: MY_LOCATION_ID,
            pinned: true,
            name: 'San Francisco',
            countryCode: 'US',
            latitude: 37.7749,
            longitude: -122.4194,
            timezone: 'America/Los_Angeles',
        };
        bus.location.city = () => mockMe;

        // Track every bus.on() subscription created during w2's lifetime.
        const tracked = [];
        const origOn = bus.on.bind(bus);
        let capturing = true;
        let postDisposeCalls = 0;
        let disposed = false;

        bus.on = (event, fn) => {
            if (!capturing)
                return origOn(event, fn);
            const rec = { event, active: true };
            const wrapped = (...args) => {
                if (disposed) postDisposeCalls++;
                return fn(...args);
            };
            const unsub = origOn(event, wrapped);
            tracked.push(rec);
            return () => {
                rec.active = false;
                unsub();
            };
        };

        const timersBefore = clock.pendingTimers();
        const w2 = new MainWindow(app);
        w2.present();
        await ctx.waitFor(() => w2.get_mapped(), { timeoutMs: 5000, label: 'w2 mapped' });
        await ctx.waitFrames(2);
        capturing = false;

        const w2Sidebar = ctx.findFirst(w => w instanceof SidebarView, w2);
        const sidebarRowsCount = bus.config.cities.length + 1; // saved cities + pinned @me
        const registeredCount = tracked.length;
        const timersWhileOpen = clock.pendingTimers();
        check('B7 setup: second MainWindow subscribes SidebarView + pinned & saved CityRows',
            Boolean(w2Sidebar)
            && Boolean(w2Sidebar.rowFor(MY_LOCATION_ID))
            && registeredCount >= sidebarRowsCount * 7 + 2
            && timersWhileOpen > timersBefore,
            `registered=${registeredCount} rows=${sidebarRowsCount} timers=${timersBefore}->${timersWhileOpen}`);

        // Destroy w2 -> MainWindow teardown MUST dispose SidebarView, CityRows, CityPages, HourlyZone
        disposed = true;
        w2.destroy();
        await ctx.waitFrames(3);

        // Measure timers BEFORE emitting synthetic events to the still-open primary window
        const timersAfterDestroy = clock.pendingTimers();
        check('B7: destroying MainWindow clears all CityRow & CityPage clock timers',
            timersAfterDestroy <= timersBefore,
            `before=${timersBefore} whileOpen=${timersWhileOpen} after=${timersAfterDestroy}`);

        // Emit events that SidebarView and CityRow listen to; none of w2's handlers may fire
        const firstCityId = bus.config.cities[0].id;
        const sampleData = bus.forecasts.getState(firstCityId)?.data;
        if (sampleData)
            bus.emit('forecast-updated', firstCityId, sampleData);
        bus.emit('forecast-status', firstCityId, false);
        bus.emit('forecasts-invalidated');
        bus.emit('units-changed', bus.config.units);
        bus.emit('location-changed', { status: 'ready', fix: mockMe, error: null });
        bus.emit('cities-changed', {});
        bus.emit('config-changed', 'hourFormat');
        await ctx.waitFrames(1);

        const leakedEvents = tracked.filter(r => r.active).map(r => r.event);
        check('B7: MainWindow teardown unsubscribes all SidebarView/CityRow/window bus listeners on destroy()',
            leakedEvents.length === 0 && postDisposeCalls === 0,
            `leaked=${JSON.stringify(leakedEvents)} postDisposeCalls=${postDisposeCalls}`);

        // Also verify real user close() path (close-request -> unrealize -> #teardown)
        const trackedClose = [];
        let closePostCalls = 0;
        let closed = false;
        capturing = true;
        bus.on = (event, fn) => {
            if (!capturing)
                return origOn(event, fn);
            const rec = { event, active: true };
            const wrapped = (...args) => {
                if (closed) closePostCalls++;
                return fn(...args);
            };
            const unsub = origOn(event, wrapped);
            trackedClose.push(rec);
            return () => {
                rec.active = false;
                unsub();
            };
        };
        const w3 = new MainWindow(app);
        w3.present();
        await ctx.waitFor(() => w3.get_mapped(), { timeoutMs: 5000, label: 'w3 mapped' });
        await ctx.waitFrames(2);
        capturing = false;

        closed = true;
        w3.close();
        await ctx.waitFrames(3);
        bus.emit('units-changed', bus.config.units);
        bus.emit('cities-changed', {});
        const leakedClose = trackedClose.filter(r => r.active).map(r => r.event);
        check('B7: MainWindow.close() also unsubscribes all SidebarView/CityRow/window bus listeners',
            trackedClose.length > 0 && leakedClose.length === 0 && closePostCalls === 0,
            `registered=${trackedClose.length} leaked=${JSON.stringify(leakedClose)} calls=${closePostCalls}`);

        bus.on = origOn;
        bus.location.city = origLocCity;
    },
});

check('B7 MainWindow dispose teardown scenario completed cleanly',
    rDispose.error === null && !rDispose.timedOut,
    rDispose.error ? String(rDispose.error) : '');

finish('T1 SHELL');
