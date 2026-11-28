// coordinator.js — sequential, cycle-based forecast freshness.
// Foundation mechanical update: uses clock.js and fetchCityForecast(), adds
// source/fetching to getState(), plus no-op-safe hydrateFromCache(), settled(),
// and invalidateAll(). Cycle rewrite & breaker live in cache_coordinator.

import { clock } from './clock.js';
import { logw } from './bus.js';
import { fetchCityForecast } from './providers/index.js';

const STAGGER_MS = 600;
const RETRY_AFTER_FAILURE_MS = 60_000;

export class Forecasts {
    #bus;
    #cache = new Map(); // cityId → { data, error, at, source, fetching }
    #running = false;
    #dirty = false;     // a cycle was requested while one was running
    #timer = 0;
    #priorityCityId = null;
    #settledWaiters = [];

    constructor(bus) {
        this.#bus = bus;
    }

    getState(cityId) {
        return this.#cache.get(cityId) ?? {
            data: null,
            error: null,
            at: 0,
            source: null,
            fetching: false,
        };
    }

    isFetching(cityId) {
        return this.getState(cityId).fetching === true;
    }

    /** Hydrate usable cached forecasts before UI creation; emits nothing. */
    hydrateFromCache() {
        return 0;
    }

    /** Resolves when no refresh cycle is in flight (test synchronization seam). */
    settled() {
        if (!this.#running) return Promise.resolve();
        return new Promise(resolve => {
            this.#settledWaiters.push(resolve);
        });
    }

    /** Clear in-memory forecasts (e.g. provider/model switch) and force refetch. */
    invalidateAll() {
        this.#cache.clear();
        return this.kick(null, true);
    }

    // Kick a refresh cycle; optional city gets fetched first.
    async kick(cityId = null, force = false) {
        this.#dirty = true;
        if (cityId) this.#priorityCityId = cityId;
        if (this.#running) return;
        await this.#cycle(force);
    }

    async #cycle(force) {
        this.#running = true;
        try {
            let first = true;
            do {
                this.#dirty = false;
                const cities = this.#orderedCities();
                for (const city of cities) {
                    const prio = first && this.#priorityCityId === city.id;
                    first = false;
                    const state = this.getState(city.id);
                    const freshEnough = state.at > 0
                        && clock.now() - state.at < this._periodSeconds * 1000;
                    const shouldFetch = force || !state.at || !freshEnough
                        || prio || (state.error && !state.data);
                    if (shouldFetch) {
                        this.#cache.set(city.id, { ...state, fetching: true });
                        this.#bus.emit('forecast-status', city.id, true);
                        const ok = await this.#fetchOne(city);
                        if (!ok) await clock.sleep(RETRY_AFTER_FAILURE_MS / Math.max(1, cities.length));
                    }
                    await clock.sleep(STAGGER_MS);
                }
            } while (this.#dirty);
        } finally {
            this.#running = false;
            this.#priorityCityId = null;
            const waiters = this.#settledWaiters.splice(0);
            for (const resolve of waiters) resolve();
        }
    }

    #orderedCities() {
        const cities = this.#bus.config?.cities ?? [];
        if (!this.#priorityCityId) return cities;
        const i = cities.findIndex(c => c.id === this.#priorityCityId);
        if (i <= 0) return cities;
        return [cities[i], ...cities.slice(0, i), ...cities.slice(i + 1)];
    }

    async #fetchOne(city) {
        const state = this.getState(city.id);
        try {
            const { data } = await fetchCityForecast(city, {
                provider: this.#bus.config?.provider ?? 'open-meteo',
                omModel: this.#bus.config?.omModel ?? 'best_match',
            });
            this.#cache.set(city.id, {
                data,
                error: null,
                at: clock.now(),
                source: 'network',
                fetching: false,
            });
            this.#bus.emit('forecast-updated', city.id, data);
            return true;
        } catch (e) {
            this.#cache.set(city.id, {
                ...state,
                data: state.data ?? null,
                error: e,
                at: clock.now(),
                source: state.source ?? null,
                fetching: false,
            });
            this.#bus.emit('forecast-failed', city.id, e);
            logw(`fetch failed for ${city.name}: ${e.message}`);
            return false;
        } finally {
            this.#bus.emit('forecast-status', city.id, false);
        }
    }

    get _periodSeconds() {
        return Math.max(60, (this.#bus.config?.refreshMinutes ?? 15) * 60);
    }

    // Periodic maintenance timer; restart whenever refresh-minutes changes.
    startPeriodic() {
        this.stopPeriodic();
        this.#timer = clock.setInterval(this._periodSeconds * 1000, () => {
            this.kick();
        });
    }

    stopPeriodic() {
        if (this.#timer) {
            clock.clearInterval(this.#timer);
            this.#timer = 0;
        }
    }
}
