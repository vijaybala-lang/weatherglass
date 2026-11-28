// tests/lib/ui-driver.js — T1 live-GTK4 test driver base.
// Rules enforced here (feasibility.md §3.3, design-doc.md §7.2):
// - Static imports only; NEVER call app.run() after a top-level await.
// - Installs FixtureTransport and TestClock before app.run().
// - Seeds config/cache into private XDG dirs.
// - Resizes via set_default_size() and reports actual get_width()/get_height().
// - Provides widget-tree walk helpers and in-process PNG screenshots.

import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import Gsk from 'gi://Gsk?version=4.0';
import Graphene from 'gi://Graphene?version=1.0';
import { WeatherGlassApp } from '../../src/application.js';
import { setTransport, resetTransport } from '../../src/http.js';
import { setClock, resetClock } from '../../src/clock.js';
import { resetMarks } from '../../src/startup.js';
import { FixtureTransport, defaultFixtureRoutes } from './fixture-transport.js';
import { TestClock } from './fake-clock.js';

const HERE = GLib.filename_from_uri(import.meta.url)[0].replace(/[^/]+$/, '');
export const DEFAULT_FIXTURES_DIR = `${HERE}../fixtures/default`;

function loadDefaultPinnedNowMs() {
    try {
        const [ok, bytes] = GLib.file_get_contents(`${DEFAULT_FIXTURES_DIR}/MANIFEST.json`);
        if (ok) {
            const manifest = JSON.parse(new TextDecoder().decode(bytes));
            if (Number.isFinite(manifest?.pinnedNowMs))
                return manifest.pinnedNowMs;
        }
    } catch { /* fallback below */ }
    return Date.UTC(2026, 10, 28, 7, 5, 48);
}

export const DEFAULT_PINNED_NOW_MS = loadDefaultPinnedNowMs();

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function configFilePath({ xdgConfigHome = null } = {}) {
    const root = xdgConfigHome
        || GLib.getenv('XDG_CONFIG_HOME')
        || GLib.build_filenamev([GLib.get_home_dir(), '.config']);
    return GLib.build_filenamev([root, 'weatherglass', 'config.json']);
}

export function cacheFilePath({ xdgCacheHome = null } = {}) {
    const root = xdgCacheHome
        || GLib.getenv('XDG_CACHE_HOME')
        || GLib.build_filenamev([GLib.get_home_dir(), '.cache']);
    return GLib.build_filenamev([root, 'weatherglass', 'cache.json']);
}

function writeJsonFile(filePath, data) {
    const file = Gio.File.new_for_path(filePath);
    const parent = file.get_parent();
    if (parent) GLib.mkdir_with_parents(parent.get_path(), 0o700);
    const text = typeof data === 'string' ? data : `${JSON.stringify(data, null, 2)}\n`;
    file.replace_contents(textEncoder.encode(text), null, false, Gio.FileCreateFlags.NONE, null);
    return filePath;
}

function readJsonFile(filePath) {
    const [ok, bytes] = GLib.file_get_contents(filePath);
    if (!ok) return null;
    return JSON.parse(textDecoder.decode(bytes));
}

export function seedConfig(configObj, opts = {}) {
    return writeJsonFile(configFilePath(opts), configObj);
}

export function readConfigFile(opts = {}) {
    return readJsonFile(configFilePath(opts));
}

export function seedCache(cacheObj, opts = {}) {
    return writeJsonFile(cacheFilePath(opts), cacheObj);
}

export function readCacheFile(opts = {}) {
    return readJsonFile(cacheFilePath(opts));
}

// --- Real main-loop waiting helpers (independent of TestClock) ---------------

export function waitMs(ms) {
    return new Promise(resolve => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(1, Math.round(ms)), () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    });
}

export function waitFrames(widget, count = 2, fallbackTimeoutMs = 1500) {
    const n = Math.max(1, Math.trunc(count));
    return new Promise(resolve => {
        const fc = widget?.get_frame_clock?.() ?? null;
        if (!fc) {
            waitMs(n * 40).then(resolve);
            return;
        }
        let seen = 0;
        let done = false;
        let hid = 0;
        let tid = 0;
        const finishWait = () => {
            if (done) return;
            done = true;
            if (hid) { fc.disconnect(hid); hid = 0; }
            if (tid) { GLib.Source.remove(tid); tid = 0; }
            resolve();
        };
        hid = fc.connect('after-paint', () => {
            seen++;
            if (seen >= n) finishWait();
        });
        widget.queue_draw?.();
        tid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, fallbackTimeoutMs, () => {
            tid = 0;
            finishWait();
            return GLib.SOURCE_REMOVE;
        });
    });
}

export async function waitFor(predicate, {
    timeoutMs = 15_000,
    pollMs = 25,
    label = 'condition',
} = {}) {
    const deadlineUs = GLib.get_monotonic_time() + timeoutMs * 1000;
    while (true) {
        const val = predicate();
        if (val) return val;
        if (GLib.get_monotonic_time() >= deadlineUs)
            throw new Error(`Timed out after ${timeoutMs} ms waiting for ${label}`);
        await waitMs(pollMs);
    }
}

export async function waitForMapped(window, timeoutMs = 10_000) {
    await waitFor(
        () => window?.get_mapped?.() && window.get_width() > 0 && window.get_height() > 0,
        { timeoutMs, pollMs: 20, label: 'window mapped' });
    await waitFrames(window, 2);
}

export async function waitForForecasts(bus, { timeoutMs = 15_000 } = {}) {
    await waitFor(() => {
        const cities = bus.config?.cities ?? [];
        if (cities.length === 0) return true;
        return cities.every(c => {
            const st = bus.forecasts?.getState(c.id);
            return Boolean(st && !st.fetching && (st.data || st.error));
        });
    }, { timeoutMs, pollMs: 30, label: 'all cities settled' });
    if (bus.forecasts?.settled)
        await bus.forecasts.settled();
}

// --- Window resize helper (feasibility.md §3.3) ------------------------------

export async function resizeWindow(window, width, height = null, { settleMs = 120 } = {}) {
    const [, curH] = window.get_default_size();
    const targetH = height ?? (curH > 0 ? curH : 740);
    window.set_default_size(Math.round(width), Math.round(targetH));
    await waitMs(settleMs);
    await waitFrames(window, 2);
    return {
        requestedWidth: Math.round(width),
        requestedHeight: Math.round(targetH),
        width: window.get_width(),
        height: window.get_height(),
    };
}

// --- Widget-tree walk helpers ------------------------------------------------

export function walkWidgets(root, visitor) {
    if (!root) return;
    if (visitor(root) === false) return;
    for (let child = root.get_first_child?.(); child; child = child.get_next_sibling?.())
        walkWidgets(child, visitor);
}

export function findWidgets(root, predicate) {
    const out = [];
    walkWidgets(root, w => {
        if (predicate(w)) out.push(w);
    });
    return out;
}

export function findFirst(root, predicate) {
    let hit = null;
    walkWidgets(root, w => {
        if (hit) return false;
        if (predicate(w)) {
            hit = w;
            return false;
        }
        return true;
    });
    return hit;
}

export function findByClass(root, cssClass, { mappedOnly = false } = {}) {
    return findWidgets(root, w => {
        const cls = w.get_css_classes ? w.get_css_classes() : [];
        if (!cls.includes(cssClass)) return false;
        return mappedOnly ? Boolean(w.get_mapped?.()) : true;
    });
}

export function widgetRectInRoot(widget, root) {
    if (!widget || !root) return null;
    const translated = widget.translate_coordinates?.(root, 0, 0);
    if (!translated || !translated[0]) return null;
    const a = widget.get_allocation();
    return {
        x: translated[1],
        y: translated[2],
        width: a.width,
        height: a.height,
    };
}

// --- In-process PNG screenshot via WidgetPaintable + Gsk.CairoRenderer -------

export function screenshotWidget(widget, outPath) {
    const w = widget?.get_width?.() ?? 0;
    const h = widget?.get_height?.() ?? 0;
    if (w <= 0 || h <= 0)
        return { ok: false, path: outPath, width: w, height: h, error: 'widget has zero size' };

    const file = Gio.File.new_for_path(outPath);
    const parent = file.get_parent();
    if (parent) GLib.mkdir_with_parents(parent.get_path(), 0o755);

    const paintable = Gtk.WidgetPaintable.new(widget);
    const snapshot = Gtk.Snapshot.new();
    paintable.snapshot(snapshot, w, h);
    const node = snapshot.to_node();
    if (!node)
        return { ok: false, path: outPath, width: w, height: h, error: 'empty render node' };

    const renderer = new Gsk.CairoRenderer();
    renderer.realize(null);
    try {
        const rect = new Graphene.Rect();
        rect.init(0, 0, w, h);
        const texture = renderer.render_texture(node, rect);
        const ok = Boolean(texture?.save_to_png(outPath));
        return { ok, path: outPath, width: w, height: h };
    } finally {
        renderer.unrealize();
    }
}

// --- DriverApp subclass (registered once at module top-level) ----------------

let _activeRunner = null;

export const DriverApp = GObject.registerClass({ gTypeName: 'WGTestDriverApp' },
class DriverApp extends WeatherGlassApp {
    #runnerStarted = false;

    vfunc_activate() {
        super.vfunc_activate();
        if (this.#runnerStarted || !_activeRunner) return;
        this.#runnerStarted = true;
        const runner = _activeRunner;
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            runner(this);
            return GLib.SOURCE_REMOVE;
        });
    }
});

/** Synchronously boot WeatherGlassApp with FixtureTransport and TestClock,
 *  run `async scenario(ctx)` inside the live GTK4 main loop, quit cleanly,
 *  and return after `app.run(null)` finishes (NEVER after a top-level await). */
export function runUiTest({
    routes = null,
    holdRoutes = false,
    nowMs = DEFAULT_PINNED_NOW_MS,
    timers = 'real',
    config = null,
    cache = null,
    beforeRun = null,
    afterRun = null,
    timeoutMs = 60_000,
    scenario,
} = {}) {
    if (typeof scenario !== 'function')
        throw new Error('runUiTest requires a scenario function');

    if (config !== null) seedConfig(config);
    if (cache !== null) seedCache(cache);

    const clock = new TestClock(nowMs, { timers });
    setClock(clock);

    const transport = new FixtureTransport({
        routes: routes ?? defaultFixtureRoutes({ hold: holdRoutes }),
        clock,
    });
    setTransport(transport);
    resetMarks();

    if (typeof beforeRun === 'function')
        beforeRun({ clock, transport });

    let scenarioError = null;
    let timedOut = false;

    _activeRunner = app => {
        let watchdogId = 0;
        let finished = false;

        const finishRun = () => {
            if (finished) return;
            finished = true;
            if (watchdogId) {
                GLib.Source.remove(watchdogId);
                watchdogId = 0;
            }
            app.quit();
        };

        watchdogId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
            watchdogId = 0;
            timedOut = true;
            scenarioError = new Error(`T1 scenario timed out after ${timeoutMs} ms`);
            printerr(`FAIL driver watchdog: ${scenarioError.message}`);
            finishRun();
            return GLib.SOURCE_REMOVE;
        });

        const ctx = {
            app,
            window: app.window,
            bus: app.bus,
            clock,
            transport,
            waitMs,
            waitFrames: (count = 2) => waitFrames(app.window, count),
            waitFor,
            waitForMapped: (ms = 10_000) => waitForMapped(app.window, ms),
            waitForForecasts: (opts = {}) => waitForForecasts(app.bus, opts),
            resize: (w, h = null, opts = {}) => resizeWindow(app.window, w, h, opts),
            screenshot: (outPath, widget = app.window) => screenshotWidget(widget, outPath),
            walkWidgets: (fn, root = app.window) => walkWidgets(root, fn),
            findWidgets: (pred, root = app.window) => findWidgets(root, pred),
            findFirst: (pred, root = app.window) => findFirst(root, pred),
            findByClass: (cls, opts = {}, root = app.window) => findByClass(root, cls, opts),
            rectInRoot: (w, root = app.window) => widgetRectInRoot(w, root),
            readConfigFile,
            readCacheFile,
        };

        Promise.resolve()
            .then(() => scenario(ctx))
            .catch(err => {
                scenarioError = err;
                printerr(`FAIL scenario threw: ${err?.stack ?? err}`);
            })
            .finally(() => finishRun());
    };

    const app = new DriverApp();
    try {
        app.run(null);
    } finally {
        _activeRunner = null;
        if (typeof afterRun === 'function')
            afterRun({ app, bus: app.bus, clock, transport, error: scenarioError, timedOut });
        clock.clearAll();
        resetTransport();
        resetClock();
    }

    return { app, bus: app.bus, clock, transport, error: scenarioError, timedOut };
}
