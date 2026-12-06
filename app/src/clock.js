// clock.js — S2 wall-clock and timer seam for WeatherGlass.
// All app/src modules (except glyph.js's 50 ms frame heart and the three
// parity-locked clones) read time and schedule timers exclusively through
// this module so tests can inject a deterministic TestClock.

import GLib from 'gi://GLib?version=2.0';

const _activeSources = new Set();

const defaultClock = {
    now() {
        return Date.now();
    },

    monoUs() {
        return GLib.get_monotonic_time();
    },

    setTimeout(ms, fn) {
        const delay = Math.max(0, Math.round(Number(ms) || 0));
        let id = 0;
        id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            _activeSources.delete(id);
            fn();
            return GLib.SOURCE_REMOVE;
        });
        _activeSources.add(id);
        return id;
    },

    clearTimeout(id) {
        if (id && _activeSources.has(id)) {
            _activeSources.delete(id);
            GLib.Source.remove(id);
        }
    },

    setInterval(ms, fn) {
        const interval = Math.max(1, Math.round(Number(ms) || 1));
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, interval, () => {
            if (!_activeSources.has(id))
                return GLib.SOURCE_REMOVE;
            fn();
            return _activeSources.has(id) ? GLib.SOURCE_CONTINUE : GLib.SOURCE_REMOVE;
        });
        _activeSources.add(id);
        return id;
    },

    clearInterval(id) {
        if (id && _activeSources.has(id)) {
            _activeSources.delete(id);
            GLib.Source.remove(id);
        }
    },

    sleep(ms) {
        return new Promise(resolve => {
            this.setTimeout(ms, resolve);
        });
    },
};

let _impl = defaultClock;

export const clock = {
    now: () => _impl.now(),
    monoUs: () => _impl.monoUs(),
    setTimeout: (ms, fn) => _impl.setTimeout(ms, fn),
    clearTimeout: id => _impl.clearTimeout(id),
    setInterval: (ms, fn) => _impl.setInterval(ms, fn),
    clearInterval: id => _impl.clearInterval(id),
    sleep: ms => (_impl.sleep
        ? _impl.sleep(ms)
        : new Promise(resolve => { _impl.setTimeout(ms, resolve); })),
};

export function setClock(impl) {
    if (!impl) {
        _impl = defaultClock;
        return;
    }
    _impl = impl;
}

export function resetClock() {
    _impl = defaultClock;
}
