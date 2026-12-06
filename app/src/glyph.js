/* glyph.js -- the app's consumption layer for the CANONICAL painter.
 * The art itself is byte-identical with the extension (see painter.js /
 * moon.js headers); this file adds only GTK plumbing: one shared 50 ms
 * frame heart (hidden widgets cost nothing, per-widget subscriptions pay
 * only while mapped), motion gates, a mapped-widget registry that
 * syncAnimations() re-subscribes without remapping, and a sky backdrop
 * whose tick callback runs only while animating.
 */
import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import { paintWeather, createParticles, GRID } from './painter.js';
import { paintMoon, moonPhase } from './moon.js';
import { createSky, paintSky } from './sky.js';

// The pose vocabulary (smoke + callers iterate it; painter dispatches).
export const SCENES = ['sun', 'moon', 'partly', 'cloud', 'fog', 'wind',
    'rain', 'sleet', 'snow', 'hail', 'storm'];

export { createParticles };

/** True when icon/UI motion (50 ms frame heart, morphs) should run. */
export function uiMotionEnabled(bus) {
    return Boolean(bus?.config?.animateIcons)
        && (bus?.env?.systemAnimations !== false);
}

/** True when the sky backdrop tick callback should animate. */
export function skyMotionEnabled(bus) {
    return Boolean(bus?.config?.animateSky)
        && (bus?.env?.systemAnimations !== false)
        && bus?.config?.backdropStyle !== 'accent';
}

/** Draw a scene into the CURRENT origin at `size` px, preserving the
 * legacy app contract: opts { scene, night, intensity, seed, phase, pale,
 * timeSec, groundLum }. Static-pose by default (seeded, frozen like the
 * extension's chart strip); animated callers pass animating: true. */
export function drawScene(cr, size, opts = {}) {
    cr.save();
    cr.scale(size / GRID, size / GRID);
    paintWeather(cr, {
        scene: opts.scene ?? 'partly',
        night: !!opts.night,
        intensity: opts.intensity ?? 0,
        variant: opts.variant ?? null,
        phase: opts.phase ?? null,
        pale: !!opts.pale,
        groundLum: opts.groundLum ?? -1,
        time: opts.timeSec ?? 4.1,
        seed: opts.seed ?? 7,
        staticPose: !opts.animating,
        particles: opts.particles,
    });
    cr.restore();
}

/* sky.js calls paintMoonBody(cr, x, y, r, phase, lit) — the canonical
 * moon painter takes a style string; a lit surface is the 'sky' tier. */
export function paintMoonBody(cr, x, y, r, phase, _lit) {
    paintMoon(cr, x, y, r, phase, 'sky');
}

export { moonPhase };

// --- shared animation heart: one 50 ms source drives every animated glyph
// (single wakeup, one damage pass per frame). ----------------------------
const _subs = new Map();
let _seq = 1;
let _heart = 0;

function _ensureHeart() {
    if (_heart)
        return;
    const id = GLib.timeout_add(GLib.PRIORITY_LOW, 50, () => {
        for (const fn of [..._subs.values()])
            fn();
        if (_subs.size > 0 && _heart === id)
            return GLib.SOURCE_CONTINUE;
        if (_heart === id)
            _heart = 0;
        return GLib.SOURCE_REMOVE;
    });
    _heart = id;
}

export function addFrameSubscriber(fn) {
    const id = _seq++;
    _subs.set(id, fn);
    _ensureHeart();
    return id;
}

export function removeFrameSubscriber(id) {
    _subs.delete(id);
    if (!_subs.size && _heart) {
        GLib.Source.remove(_heart);
        _heart = 0;
    }
}

/** Idle oracle: number of live subscribers on the shared 50 ms frame heart. */
export function heartSubscriberCount() {
    return _subs.size;
}

// --- mapped widget registry: re-evaluated on config/env animation changes ---
const _animatedWidgets = new Set();

/** Re-evaluate every mapped icon and sky backdrop against its `animate()`
 * predicate, subscribing or unsubscribing without requiring a remap. */
export function syncAnimations() {
    for (const entry of [..._animatedWidgets]) {
        if (!entry.area.get_mapped()) {
            entry.stop();
            _animatedWidgets.delete(entry);
            continue;
        }
        entry.sync();
    }
}

/** A weather glyph widget. getOpts() answers { scene, night, intensity,
 * phase, pale, seed } fresh on every draw (callers mutate state freely and
 * queue_draw); animate() gates motion, which runs on the shared heart and
 * only while mapped. */
export function makeWeatherIcon(size, getOpts = null, animate = () => true) {
    const area = new Gtk.DrawingArea();
    area.set_can_target(false); // scenery, like the sky backdrop
    area.set_size_request(size, size);
    area.set_halign(Gtk.Align.CENTER);
    area.set_valign(Gtk.Align.CENTER);
    area.set_content_width(size);
    area.set_content_height(size);

    const t0 = GLib.get_monotonic_time();
    const particles = createParticles();
    let timer = 0;

    area.set_draw_func((_w, cr, w, h) => {
        const o = getOpts ? getOpts() : {};
        const animating = Boolean(animate());
        const side = Math.min(w, h);
        cr.save();
        cr.translate((w - side) / 2, (h - side) / 2);
        drawScene(cr, side, {
            ...o,
            animating,
            particles,
            timeSec: animating ? (GLib.get_monotonic_time() - t0) / 1e6 : 0,
        });
        cr.restore();
    });

    const stop = () => {
        if (timer) {
            removeFrameSubscriber(timer);
            timer = 0;
        }
    };

    const sync = () => {
        if (!area.get_mapped()) {
            stop();
            return;
        }
        if (animate()) {
            if (!timer) {
                timer = addFrameSubscriber(() => {
                    if (!animate() || !area.get_mapped()) {
                        stop();
                        area.queue_draw();
                        return;
                    }
                    area.queue_draw();
                });
                area.queue_draw();
            }
        } else if (timer) {
            stop();
            area.queue_draw();
        }
    };

    const entry = { area, sync, stop };

    area.connect('map', () => {
        _animatedWidgets.add(entry);
        sync();
    });
    area.connect('unmap', () => {
        _animatedWidgets.delete(entry);
        stop();
    });
    return area;
}


// ---------------------------------------------------------------------------
// Widget: full-page backdrop, ticking ONLY while mapped AND animated, 20 fps
// like the extension. When animation is disabled, no tick callback stays
// registered (returns GLib.SOURCE_REMOVE after one settled frame).

export function makeSkyBackdrop(getState, animate = () => true) {
    const area = new Gtk.DrawingArea();
    area.set_can_target(false);
    const sky = createSky();
    const t0 = GLib.get_monotonic_time();
    const tPauseStatic = 42;

    area.set_hexpand(true);
    area.set_vexpand(true);
    area.set_draw_func((_w, cr, w, h) => {
        const st = getState() ?? {};
        const animating = Boolean(animate());
        const time = animating ? (GLib.get_monotonic_time() - t0) / 1e6 : tPauseStatic;
        const { glow = 0, solar = null } = st;
        paintSky(cr, {
            w, h, time,
            scene: st.scene ?? 'partly',
            night: !!st.night,
            glow, solar,
            phase: st.phase ?? null,
            code: st.code ?? null,
            variant: st.variant ?? null,
            temp: st.temp ?? null,
            scrim: st.scrim ?? null,
            floor: Boolean(st.floor),
            floorScene: st.floorScene ?? 'auto',
            sky,
        });
    });

    let tick = 0;
    let lastDrawUs = 0;
    let winActive = true;
    let settled = false;
    let root = null;
    let activeHandler = 0;

    const readActive = () => {
        try {
            return root ? root.get_property('is-active') !== false : true;
        } catch { return true; }
    };

    const stop = () => {
        if (tick) {
            area.remove_tick_callback(tick);
            tick = 0;
        }
    };

    const startTick = () => {
        if (tick || !area.get_mapped())
            return;
        lastDrawUs = 0;
        settled = false;
        tick = area.add_tick_callback((_w, frameClock) => {
            if (!animate() || !area.get_mapped()) {
                tick = 0;
                if (!settled) {
                    settled = true;
                    area.queue_draw();
                }
                return GLib.SOURCE_REMOVE;
            }
            settled = false;
            if (!winActive) return GLib.SOURCE_CONTINUE;
            const now = frameClock.get_frame_time();
            const intervalUs = (sky.frameMs > 12 ? 100 : 50) * 1000;
            if (now - lastDrawUs >= intervalUs) {
                lastDrawUs = now;
                area.queue_draw();
            }
            return GLib.SOURCE_CONTINUE;
        });
    };

    const sync = () => {
        if (!area.get_mapped()) {
            stop();
            return;
        }
        if (animate()) {
            if (!tick) {
                startTick();
                area.queue_draw();
            }
        } else if (tick) {
            stop();
            if (!settled) {
                settled = true;
                area.queue_draw();
            }
        }
    };

    const entry = { area, sync, stop };

    area.connect('map', () => {
        root = area.get_root();
        winActive = readActive();
        if (root && !activeHandler) {
            try {
                activeHandler = root.connect('notify::is-active', () => {
                    winActive = readActive();
                    if (winActive && animate()) area.queue_draw();
                });
            } catch { activeHandler = 0; }
        }
        _animatedWidgets.add(entry);
        settled = !animate();
        if (animate())
            startTick();
    });

    area.connect('unmap', () => {
        _animatedWidgets.delete(entry);
        stop();
        if (root && activeHandler) {
            root.disconnect(activeHandler);
            activeHandler = 0;
        }
        root = null;
    });

    area.invalidateState = () => area.queue_draw();
    return area;
}
