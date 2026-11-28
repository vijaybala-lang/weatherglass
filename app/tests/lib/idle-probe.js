// tests/lib/idle-probe.js — Idle accounting instrumentation for T1 suites.
// Wraps Gtk.Widget.prototype.add_tick_callback / remove_tick_callback to track
// live tick callbacks and invocations, and measures frame-clock paints/updates
// over a real time window (AC-7 / design-doc.md §7.3).

import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import * as Glyph from '../../src/glyph.js';

let _installed = false;
let _origAddTick = null;
let _origRemoveTick = null;

// widget -> Map<tickId, { widgetType, cssClasses, addedAtUs }>
const _liveTicks = new Map();
let _tickInvocations = 0;
let _maxObservedSinceReset = 0;

function _totalLive() {
    let total = 0;
    for (const m of _liveTicks.values())
        total += m.size;
    return total;
}

function _recordPeak() {
    const n = _totalLive();
    if (n > _maxObservedSinceReset)
        _maxObservedSinceReset = n;
}

function _dropEntry(widget, id) {
    const map = _liveTicks.get(widget);
    if (!map) return;
    map.delete(id);
    if (map.size === 0)
        _liveTicks.delete(widget);
}

/** Install Gtk.Widget.prototype tick-callback wrappers (idempotent).
 *  Call BEFORE app.run() so every widget created at startup is observed. */
export function installIdleProbe() {
    if (_installed) return;
    _origAddTick = Gtk.Widget.prototype.add_tick_callback;
    _origRemoveTick = Gtk.Widget.prototype.remove_tick_callback;

    Gtk.Widget.prototype.add_tick_callback = function addTickWrapped(callback) {
        let map = _liveTicks.get(this);
        if (!map) {
            map = new Map();
            _liveTicks.set(this, map);
        }
        let id = 0;
        id = _origAddTick.call(this, (widget, frameClock) => {
            _tickInvocations++;
            let keep = false;
            try {
                keep = Boolean(callback(widget, frameClock));
            } catch (e) {
                _dropEntry(this, id);
                throw e;
            }
            if (!keep)
                _dropEntry(this, id);
            return keep;
        });
        if (id) {
            map.set(id, {
                widgetType: this.constructor?.$gtype?.name ?? this.constructor?.name ?? 'GtkWidget',
                cssClasses: this.get_css_classes ? this.get_css_classes() : [],
                addedAtUs: GLib.get_monotonic_time(),
            });
            _recordPeak();
        }
        return id;
    };

    Gtk.Widget.prototype.remove_tick_callback = function removeTickWrapped(id) {
        _dropEntry(this, id);
        return _origRemoveTick.call(this, id);
    };

    _installed = true;
}

/** Restore original Gtk.Widget tick-callback methods. */
export function uninstallIdleProbe() {
    if (!_installed) return;
    Gtk.Widget.prototype.add_tick_callback = _origAddTick;
    Gtk.Widget.prototype.remove_tick_callback = _origRemoveTick;
    _origAddTick = null;
    _origRemoveTick = null;
    _liveTicks.clear();
    _installed = false;
}

export function liveTickCount() {
    return _totalLive();
}

export function liveTickDetails() {
    const out = [];
    for (const map of _liveTicks.values()) {
        for (const [id, info] of map.entries())
            out.push({ id, ...info });
    }
    return out;
}

export function tickInvocationCount() {
    return _tickInvocations;
}

export function resetTickStats() {
    _tickInvocations = 0;
    _maxObservedSinceReset = _totalLive();
}

export function heartSubscribers() {
    return typeof Glyph.heartSubscriberCount === 'function'
        ? Glyph.heartSubscriberCount()
        : null;
}

/** Observe frame-clock `paint` and `update` signals and tick-callback counts
 *  over `durationMs` real milliseconds. */
export function measureIdleWindow(widgetOrWindow, durationMs = 5000) {
    return new Promise(resolve => {
        const fc = widgetOrWindow?.get_frame_clock?.() ?? null;
        const startTicks = _totalLive();
        const startInvocations = _tickInvocations;
        _maxObservedSinceReset = startTicks;
        let paints = 0;
        let updates = 0;
        let paintId = 0;
        let updateId = 0;

        if (fc) {
            paintId = fc.connect('paint', () => { paints++; });
            updateId = fc.connect('update', () => { updates++; });
        }

        GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(1, Math.round(durationMs)), () => {
            if (fc && paintId) fc.disconnect(paintId);
            if (fc && updateId) fc.disconnect(updateId);
            const endTicks = _totalLive();
            const maxLiveTicks = Math.max(_maxObservedSinceReset, startTicks, endTicks);
            resolve({
                durationMs,
                hasFrameClock: Boolean(fc),
                paints,
                updates,
                tickInvocations: _tickInvocations - startInvocations,
                liveTicksStart: startTicks,
                liveTicksEnd: endTicks,
                maxLiveTicks,
                liveDetails: liveTickDetails(),
                heartSubscribers: heartSubscribers(),
            });
            return GLib.SOURCE_REMOVE;
        });
    });
}
