// tests/lib/fake-clock.js — S2 deterministic TestClock.
// Supports `timers: 'virtual'` (T0: timers fire only on advance()) and
// `timers: 'real'` (T1: real GLib sources plus advance() wall-clock shifts).
// pendingTimers() is the timer-leak oracle.

import GLib from 'gi://GLib?version=2.0';

export class TestClock {
    #wallMs;
    #monoUs;
    #mode;
    #nextId = 1;
    #timers = new Map(); // id -> { id, dueMs, intervalMs, fn, glibId }

    constructor(startWallMs = Date.UTC(2026, 10, 28, 7, 5, 0), { timers = 'virtual' } = {}) {
        this.#wallMs = Number(startWallMs);
        this.#monoUs = 1_000_000;
        this.#mode = timers === 'real' ? 'real' : 'virtual';
    }

    now() {
        return this.#wallMs;
    }

    monoUs() {
        return this.#monoUs;
    }

    setTimeout(ms, fn) {
        const delay = Math.max(0, Number(ms) || 0);
        const id = this.#nextId++;
        const entry = {
            id,
            dueMs: this.#wallMs + delay,
            intervalMs: null,
            fn,
            glibId: 0,
        };
        this.#timers.set(id, entry);
        if (this.#mode === 'real') {
            entry.glibId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.round(delay), () => {
                if (!this.#timers.has(id))
                    return GLib.SOURCE_REMOVE;
                this.#timers.delete(id);
                entry.glibId = 0;
                fn();
                return GLib.SOURCE_REMOVE;
            });
        }
        return id;
    }

    clearTimeout(id) {
        const entry = this.#timers.get(id);
        if (!entry) return;
        this.#timers.delete(id);
        if (entry.glibId) {
            GLib.Source.remove(entry.glibId);
            entry.glibId = 0;
        }
    }

    setInterval(ms, fn) {
        const interval = Math.max(1, Number(ms) || 1);
        const id = this.#nextId++;
        const entry = {
            id,
            dueMs: this.#wallMs + interval,
            intervalMs: interval,
            fn,
            glibId: 0,
        };
        this.#timers.set(id, entry);
        if (this.#mode === 'real') {
            entry.glibId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.round(interval), () => {
                if (!this.#timers.has(id))
                    return GLib.SOURCE_REMOVE;
                entry.dueMs = this.#wallMs + interval;
                fn();
                return this.#timers.has(id) ? GLib.SOURCE_CONTINUE : GLib.SOURCE_REMOVE;
            });
        }
        return id;
    }

    clearInterval(id) {
        this.clearTimeout(id);
    }

    sleep(ms) {
        return new Promise(resolve => {
            this.setTimeout(ms, resolve);
        });
    }

    #nextDue(targetMs) {
        let best = null;
        for (const entry of this.#timers.values()) {
            if (entry.dueMs <= targetMs) {
                if (!best || entry.dueMs < best.dueMs
                    || (entry.dueMs === best.dueMs && entry.id < best.id))
                    best = entry;
            }
        }
        return best;
    }

    #fireEntry(entry) {
        const delta = Math.max(0, entry.dueMs - this.#wallMs);
        this.#wallMs = entry.dueMs;
        this.#monoUs += Math.round(delta * 1000);

        if (entry.intervalMs == null) {
            this.#timers.delete(entry.id);
            if (entry.glibId) {
                GLib.Source.remove(entry.glibId);
                entry.glibId = 0;
            }
        } else {
            entry.dueMs += entry.intervalMs;
        }
        entry.fn();
    }

    /** Advance wall and monotonic clock synchronously, firing due timers in order. */
    advance(ms) {
        const step = Math.max(0, Number(ms) || 0);
        const target = this.#wallMs + step;
        const endMono = this.#monoUs + Math.round(step * 1000);
        let guard = 0;
        while (true) {
            const next = this.#nextDue(target);
            if (!next) break;
            if (++guard > 100_000)
                throw new Error('TestClock.advance exceeded 100,000 timer firings');
            this.#fireEntry(next);
        }
        this.#wallMs = target;
        this.#monoUs = endMono;
    }

    /** Advance wall and monotonic clock while flushing microtasks between timers,
     *  so async code chaining multiple `await clock.sleep(...)` calls settles. */
    async advanceAsync(ms) {
        const step = Math.max(0, Number(ms) || 0);
        const target = this.#wallMs + step;
        const endMono = this.#monoUs + Math.round(step * 1000);
        let guard = 0;
        const flush = async () => {
            for (let i = 0; i < 32; i++)
                await Promise.resolve();
        };
        await flush();
        while (true) {
            const next = this.#nextDue(target);
            if (!next) {
                await flush();
                if (!this.#nextDue(target)) break;
                continue;
            }
            if (++guard > 100_000)
                throw new Error('TestClock.advanceAsync exceeded 100,000 timer firings');
            this.#fireEntry(next);
            await flush();
        }
        this.#wallMs = target;
        this.#monoUs = endMono;
        await flush();
    }

    pendingTimers() {
        return this.#timers.size;
    }

    clearAll() {
        for (const id of [...this.#timers.keys()])
            this.clearTimeout(id);
    }
}
