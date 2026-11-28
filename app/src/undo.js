// undo.js — Single-step city removal Undo controller (design-doc.md §4.10).
// Pure controller backed by the S2 clock seam so all five AC-9 Undo edge cases
// are deterministically verifiable in T0 on TestClock.

import { clock } from './clock.js';
import { _, fmt } from './i18n.js';
import { MY_LOCATION_ID } from './location.js';

export const UNDO_TOAST_ID = 'undo-remove';
export const DEFAULT_UNDO_TIMEOUT_MS = 5000;

export class UndoController {
    #bus;
    #timeoutMs;
    #pending = null; // { city, index, wasActive, cacheEntry, forecastState }
    #timer = 0;

    constructor(bus, { timeoutMs = DEFAULT_UNDO_TIMEOUT_MS } = {}) {
        this.#bus = bus;
        this.#timeoutMs = Number.isFinite(timeoutMs) && timeoutMs >= 0
            ? timeoutMs
            : DEFAULT_UNDO_TIMEOUT_MS;
    }

    get pending() {
        return this.#pending !== null;
    }

    /** Remove a saved city immediately, stashing its index, active flag, cache
     *  entry, and in-memory forecast state for `timeoutMs` while presenting an
     *  Undo toast. A second removal commits the first before proceeding. */
    remove(cityId) {
        if (!cityId || cityId === MY_LOCATION_ID) return null;
        const cfg = this.#bus?.config;
        if (!cfg) return null;

        const existing = typeof cfg.cityById === 'function'
            ? cfg.cityById(cityId)
            : ((cfg.cities ?? []).find(c => c.id === cityId) ?? null);
        if (!existing) return null;

        // A second remove commits any earlier pending removal permanently.
        if (this.#pending)
            this.commit();

        // Snapshot forecast state and take the cache entry BEFORE removeCity,
        // because removeCity synchronously emits cities-changed which deletes
        // in-memory state and runs cache.gc().
        const forecastState = this.#bus.forecasts?.getState?.(cityId) ?? null;
        const cacheEntry = this.#bus.cache?.take?.(cityId) ?? null;

        // Mark pending BEFORE removeCity so synchronous listeners (e.g. shell
        // Empty-state gate when the last city is removed) observe pending=true.
        this.#pending = {
            city: existing,
            index: -1,
            wasActive: false,
            cacheEntry,
            forecastState,
        };

        let removed = null;
        try {
            removed = cfg.removeCity(cityId);
        } catch (err) {
            this.#pending = null;
            if (cacheEntry)
                this.#bus.cache?.restore?.(cityId, cacheEntry);
            throw err;
        }

        if (!removed) {
            this.#pending = null;
            if (cacheEntry)
                this.#bus.cache?.restore?.(cityId, cacheEntry);
            return null;
        }

        this.#pending = {
            city: removed.city,
            index: removed.index,
            wasActive: Boolean(removed.wasActive),
            cacheEntry,
            forecastState,
        };

        this.#timer = clock.setTimeout(this.#timeoutMs, () => {
            this.#timer = 0;
            this.commit();
        });

        this.#bus.emit?.('toast', {
            id: UNDO_TOAST_ID,
            title: fmt(_('Removed {city}'), { city: removed.city.name }),
            button: _('Undo'),
            onAction: () => this.undo(),
            timeoutSec: 0,
        });

        return removed;
    }

    /** Restore the pending city at its exact index along with its active
     *  selection, cached forecast entry, and in-memory forecast state. */
    undo() {
        if (!this.#pending) return null;

        const snapshot = this.#pending;
        this.#clearTimer();
        this.#pending = null;

        const cfg = this.#bus?.config;
        const { city, index, wasActive, cacheEntry, forecastState } = snapshot;

        // Restore cache and in-memory forecast BEFORE restoreCity so synchronous
        // cities-changed listeners construct CityRow/CityPage with data intact
        // and cache.gc() retains the restored city id.
        const alreadyExists = typeof cfg?.findCityByCoords === 'function'
            && cfg.findCityByCoords(city.latitude, city.longitude) !== null;
        if (!alreadyExists) {
            if (cacheEntry)
                this.#bus.cache?.restore?.(city.id, cacheEntry);
            if (forecastState
                && (forecastState.data != null
                    || forecastState.error != null
                    || forecastState.at > 0)) {
                this.#bus.forecasts?.restoreState?.(city.id, forecastState);
            }
        }

        const restored = cfg?.restoreCity?.(city, index, { activate: wasActive }) ?? null;
        if (!restored && !alreadyExists && cacheEntry)
            this.#bus.cache?.remove?.(city.id);

        this.#bus.emit?.('toast-dismiss', UNDO_TOAST_ID);
        return restored;
    }

    /** Finalize the pending removal (idempotent when nothing is pending). */
    commit() {
        if (!this.#pending) return false;

        this.#clearTimer();
        this.#pending = null;
        this.#bus.emit?.('toast-dismiss', UNDO_TOAST_ID);
        this.#bus.emit?.('undo-settled');
        return true;
    }

    #clearTimer() {
        if (this.#timer) {
            clock.clearTimeout(this.#timer);
            this.#timer = 0;
        }
    }
}
