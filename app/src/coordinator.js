// coordinator.js — sequential, cycle-based forecast freshness, warm cache
// hydration, fail-fast transport circuit breaker, and exponential retry backoff
// (design-doc.md §§3.2, 4.7, 6.2).

import { clock } from './clock.js';
import { logw } from './bus.js';
import { TransportError } from './http.js';
import { isValidZone } from './timezone.js';
import { cityKey } from './store.js';
import { MY_LOCATION_ID } from './location.js';
import { ProviderError } from './providers/contract.js';
import { fetchCityForecast } from './providers/index.js';
import {
    entryIsUsable,
    hydrateEntry,
    MY_LOCATION_MAX_DELTA_DEG,
} from './cache.js';

export const STAGGER_MS = 600;
export const BREAKER_THRESHOLD = 2;
export const RETRY_BASE_MS = 60_000;

function hasTransportCause(err) {
    let cur = err;
    let depth = 0;
    while (cur && depth++ < 8) {
        if (cur instanceof TransportError) return true;
        cur = cur.cause;
    }
    return false;
}

/** True iff `err` represents a transport-level failure (network/timeout/cancelled)
 *  that counts toward the fail-fast breaker. HTTP-status failures return false. */
export function isTransportFailure(err) {
    if (err instanceof TransportError) return true;
    return err instanceof ProviderError
        && err.kind === 'transient'
        && hasTransportCause(err);
}

export class Forecasts {
    #bus;
    #fetcher;
    #state = new Map(); // cityId -> { data, error, at, source, fetching }
    #running = false;
    #dirty = false;
    #forceNext = false;
    #priorityCityId = null;
    #generation = 0;
    #activeCycleGen = -1;
    #timer = 0;
    #periodicActive = false;
    #retryTimer = 0;
    #retryDelayMs = 0;
    #cancelSleep = null;
    #settledWaiters = [];
    #unsubs = [];

    constructor(bus, { fetcher = fetchCityForecast } = {}) {
        this.#bus = bus;
        this.#fetcher = typeof fetcher === 'function' ? fetcher : fetchCityForecast;

        if (typeof bus?.on === 'function') {
            this.#unsubs.push(
                bus.on('config-changed', key => this.#onConfigChanged(key)),
                bus.on('cities-changed', detail => this.#onCitiesChanged(detail)),
                bus.on('location-changed', locState => this.#onLocationChanged(locState)),
            );
        }
    }

    getState(cityId) {
        const hit = this.#state.get(cityId);
        if (!hit) {
            return {
                data: null,
                error: null,
                at: 0,
                source: null,
                fetching: false,
            };
        }
        return {
            data: hit.data,
            error: hit.error,
            at: hit.at,
            source: hit.source,
            fetching: hit.fetching,
        };
    }

    isFetching(cityId) {
        return this.#state.get(cityId)?.fetching === true;
    }

    /** Restore an in-memory state snapshot (used by UndoController). */
    restoreState(cityId, state) {
        if (!cityId || !state) return;
        this.#state.set(cityId, {
            data: state.data ?? null,
            error: state.error ?? null,
            at: state.at ?? 0,
            source: state.source ?? null,
            fetching: false,
        });
    }

    /** Hydrate usable cached forecasts before any UI exists; emits nothing.
     *  Also garbage-collects cache entries for removed cities.
     *  Returns the count of cities hydrated. */
    hydrateFromCache() {
        const cache = this.#bus.cache;
        if (!cache) return 0;

        cache.gc?.(this.#validCityIds());

        const cities = this.#hydrationCities();
        const nowMs = clock.now();
        const provider = this.#bus.config?.provider ?? 'open-meteo';
        const omModel = this.#bus.config?.omModel ?? 'best_match';
        let count = 0;

        for (const city of cities) {
            if (!city?.id) continue;
            const existing = this.#state.get(city.id);
            if (existing?.source === 'network' && existing.data) continue;
            if (this.#hydrateCityFromCache(city, { nowMs, provider, omModel }))
                count++;
        }

        return count;
    }

    /** Resolves when no refresh cycle for the current generation is in flight. */
    settled() {
        if (!this.#running) return Promise.resolve();
        return new Promise(resolve => {
            this.#settledWaiters.push(resolve);
        });
    }

    /** Provider or model changed: invalidate in-flight results, return every city
     *  to loading state, and force a fresh cycle. */
    invalidateAll() {
        this.#generation++;
        this.#cancelActiveSleep();
        this.#clearRetryTimer();
        this.#retryDelayMs = 0;
        this.#state.clear();
        this.#dirty = false;
        this.#forceNext = false;
        this.#priorityCityId = null;
        this.#running = false;
        this.#activeCycleGen = -1;
        this.#bus.emit('forecasts-invalidated');
        return this.kick(null, true);
    }

    /** Kick a refresh cycle; optional `cityId` is prioritized ahead of other saved cities. */
    async kick(cityId = null, force = false) {
        this.#dirty = true;
        if (cityId) this.#priorityCityId = cityId;
        if (force) {
            this.#forceNext = true;
            this.#clearRetryTimer();
            this.#retryDelayMs = 0;
        }
        if (this.#running && this.#activeCycleGen === this.#generation) {
            await this.settled();
            return;
        }
        await this.#cycle(this.#generation);
    }

    get _periodSeconds() {
        return Math.max(60, (this.#bus.config?.refreshMinutes ?? 15) * 60);
    }

    /** Periodic maintenance timer; restart whenever refreshMinutes changes. */
    startPeriodic() {
        this.#clearPeriodicTimer();
        this.#periodicActive = true;
        this.#timer = clock.setInterval(this._periodSeconds * 1000, () => {
            this.kick();
        });
    }

    /** Stop periodic refresh, retry backoff, and any active stagger timer. */
    stopPeriodic() {
        this.#periodicActive = false;
        this.#clearPeriodicTimer();
        this.#clearRetryTimer();
        this.#retryDelayMs = 0;
        this.#cancelActiveSleep();
    }

    /** Tear down timers and bus listeners (for clean shutdown / tests). */
    destroy() {
        this.stopPeriodic();
        this.#generation++;
        for (const unsub of this.#unsubs.splice(0))
            unsub?.();
    }

    #onConfigChanged(key) {
        if (key === 'provider' || key === 'omModel') {
            this.invalidateAll();
        } else if (key === 'refreshMinutes' || key === 'refresh') {
            if (this.#periodicActive)
                this.startPeriodic();
        } else if (key === 'autoLocation' && !this.#bus.config?.autoLocation) {
            this.#state.delete(MY_LOCATION_ID);
            this.#bus.cache?.gc?.(this.#validCityIds());
            if (!this.#hasErroredCity()) {
                this.#clearRetryTimer();
                this.#retryDelayMs = 0;
            }
        }
    }

    #onCitiesChanged(detail = {}) {
        if (detail?.removed)
            this.#state.delete(detail.removed);

        this.#bus.cache?.gc?.(this.#validCityIds());

        if (detail?.restored && !this.#state.get(detail.restored)?.data) {
            const city = this.#cityById(detail.restored);
            if (city) {
                this.#hydrateCityFromCache(city, {
                    nowMs: clock.now(),
                    provider: this.#bus.config?.provider ?? 'open-meteo',
                    omModel: this.#bus.config?.omModel ?? 'best_match',
                });
            }
        }

        if (!this.#hasErroredCity()) {
            this.#clearRetryTimer();
            this.#retryDelayMs = 0;
        }
    }

    #onLocationChanged(locState) {
        if (locState?.status === 'off') {
            this.#state.delete(MY_LOCATION_ID);
            if (!this.#hasErroredCity()) {
                this.#clearRetryTimer();
                this.#retryDelayMs = 0;
            }
            return;
        }
        if (locState?.status === 'ready' && locState.fix) {
            const cur = this.#state.get(MY_LOCATION_ID);
            const prevCoords = cur?.data ?? cur?.coords ?? null;
            let moved = false;
            if (prevCoords) {
                const dLat = Math.abs(prevCoords.latitude - locState.fix.latitude);
                const dLon = Math.abs(prevCoords.longitude - locState.fix.longitude);
                if (dLat > MY_LOCATION_MAX_DELTA_DEG || dLon > MY_LOCATION_MAX_DELTA_DEG) {
                    this.#state.delete(MY_LOCATION_ID);
                    moved = true;
                }
            }

            const me = this.#myLocationCity();
            if (!me) return;

            const after = this.#state.get(MY_LOCATION_ID);
            if (!after?.data) {
                if (!moved && this.#hydrateCityFromCache(me, {
                    nowMs: clock.now(),
                    provider: this.#bus.config?.provider ?? 'open-meteo',
                    omModel: this.#bus.config?.omModel ?? 'best_match',
                })) {
                    const hydrated = this.#state.get(MY_LOCATION_ID)?.data;
                    if (hydrated)
                        this.#bus.emit('forecast-updated', MY_LOCATION_ID, hydrated);
                }
                if (!after?.fetching || moved) {
                    void this.kick(MY_LOCATION_ID).catch(err =>
                        logw(`my-location fetch kick failed: ${err?.message ?? err}`));
                }
            }
        }
    }

    #myLocationCity() {
        const city = this.#bus.location?.city?.() ?? null;
        if (!city || typeof city !== 'object' || !city.id) return null;
        return city;
    }

    #validCityIds() {
        const ids = (this.#bus.config?.cities ?? []).map(c => c.id);
        if (this.#bus.config?.autoLocation || this.#myLocationCity())
            ids.push(MY_LOCATION_ID);
        return ids;
    }

    #allCities() {
        const saved = this.#bus.config?.cities ?? [];
        const me = this.#myLocationCity();
        if (!me) return [...saved];
        return [me, ...saved.filter(c => c.id !== me.id)];
    }

    #hydrationCities() {
        const saved = this.#bus.config?.cities ?? [];
        let me = this.#myLocationCity();
        if (!me && this.#bus.config?.autoLocation) {
            const fix = this.#bus.cache?.getMyLocation?.() ?? null;
            if (fix && Number.isFinite(fix.latitude) && Number.isFinite(fix.longitude)) {
                me = {
                    id: MY_LOCATION_ID,
                    pinned: true,
                    name: fix.name ?? '',
                    countryCode: fix.countryCode ?? '',
                    latitude: fix.latitude,
                    longitude: fix.longitude,
                    timezone: fix.timezone ?? '',
                };
            }
        }
        if (!me) return [...saved];
        return [me, ...saved.filter(c => c.id !== me.id)];
    }

    #orderedCities() {
        const saved = this.#bus.config?.cities ?? [];
        const me = this.#myLocationCity();
        const ordered = [];
        const seen = new Set();

        const pushCity = city => {
            if (!city?.id || seen.has(city.id)) return;
            seen.add(city.id);
            ordered.push(city);
        };

        // 1. My Location first when present.
        if (me) pushCity(me);

        // 2. Explicitly requested priority city (e.g. kick(cityId)).
        if (this.#priorityCityId && this.#priorityCityId !== MY_LOCATION_ID) {
            const prio = saved.find(c => c.id === this.#priorityCityId);
            if (prio) pushCity(prio);
        }

        // 3. Active city next.
        const activeId = this.#bus.config?.activeCityId;
        if (activeId && activeId !== MY_LOCATION_ID) {
            const active = saved.find(c => c.id === activeId);
            if (active) pushCity(active);
        }

        // 4. Remaining cities in saved order.
        for (const city of saved) pushCity(city);

        return ordered;
    }

    #cityById(cityId) {
        if (cityId === MY_LOCATION_ID) return this.#myLocationCity();
        if (typeof this.#bus.config?.cityById === 'function')
            return this.#bus.config.cityById(cityId);
        return (this.#bus.config?.cities ?? []).find(c => c.id === cityId) ?? null;
    }

    #hasCity(cityId) {
        return this.#cityById(cityId) !== null;
    }

    #hydrateCityFromCache(city, { nowMs, provider, omModel }) {
        const entry = this.#bus.cache?.get?.(city.id);
        if (!entry) return false;

        const checkOpts = city.id === MY_LOCATION_ID
            ? {
                nowMs,
                provider,
                omModel,
                coords: { latitude: city.latitude, longitude: city.longitude },
                maxDeltaDeg: MY_LOCATION_MAX_DELTA_DEG,
            }
            : {
                nowMs,
                provider,
                omModel,
                cityKey: cityKey(city.latitude, city.longitude),
            };

        if (!entryIsUsable(entry, checkOpts).ok) return false;

        const hydrated = hydrateEntry(entry, { nowMs, city });
        if (!hydrated) return false;

        this.#state.set(city.id, {
            data: hydrated,
            error: null,
            at: entry.fetchedAtWallMs,
            source: 'cache',
            fetching: false,
        });
        return true;
    }

    #hasErroredCity() {
        for (const city of this.#allCities()) {
            const st = this.#state.get(city.id);
            if (st && st.error != null) return true;
        }
        return false;
    }

    #clearPeriodicTimer() {
        if (this.#timer) {
            clock.clearInterval(this.#timer);
            this.#timer = 0;
        }
    }

    #clearRetryTimer() {
        if (this.#retryTimer) {
            clock.clearTimeout(this.#retryTimer);
            this.#retryTimer = 0;
        }
    }

    #cancelActiveSleep() {
        const cancel = this.#cancelSleep;
        this.#cancelSleep = null;
        if (cancel) cancel();
    }

    #staggerSleep(ms) {
        return new Promise(resolve => {
            let id = 0;
            const done = () => {
                if (this.#cancelSleep === cancel) this.#cancelSleep = null;
                resolve();
            };
            const cancel = () => {
                if (id) {
                    clock.clearTimeout(id);
                    id = 0;
                }
                done();
            };
            this.#cancelSleep = cancel;
            id = clock.setTimeout(ms, () => {
                id = 0;
                done();
            });
        });
    }

    #scheduleRetryIfNeeded() {
        if (!this.#hasErroredCity()) {
            this.#clearRetryTimer();
            this.#retryDelayMs = 0;
            return;
        }
        const capMs = this._periodSeconds * 1000;
        const nextDelay = this.#retryDelayMs === 0
            ? Math.min(RETRY_BASE_MS, capMs)
            : Math.min(this.#retryDelayMs * 2, capMs);
        this.#retryDelayMs = nextDelay;

        this.#clearRetryTimer();
        this.#retryTimer = clock.setTimeout(nextDelay, () => {
            this.#retryTimer = 0;
            this.kick();
        });
    }

    async #cycle(gen) {
        this.#running = true;
        this.#activeCycleGen = gen;
        this.#clearRetryTimer();

        try {
            do {
                if (gen !== this.#generation) return;
                this.#dirty = false;
                const passForce = this.#forceNext;
                this.#forceNext = false;
                const prioTarget = this.#priorityCityId;
                this.#priorityCityId = null;

                const cities = this.#orderedCitiesWithPriority(prioTarget);
                let prioHandled = false;
                let needStagger = false;
                let consecutiveTransportFails = 0;
                let breakerError = null;

                for (const city of cities) {
                    if (gen !== this.#generation) return;
                    if (!this.#hasCity(city.id)) continue;

                    const prio = !prioHandled && prioTarget !== null && prioTarget === city.id;
                    if (prio) prioHandled = true;

                    const state = this.getState(city.id);
                    const freshEnough = state.data != null
                        && state.error == null
                        && state.at > 0
                        && clock.now() - state.at < this._periodSeconds * 1000;
                    const shouldFetch = passForce || !state.data || !freshEnough
                        || prio || state.error != null;

                    if (!shouldFetch) continue;

                    // Short-circuit remaining stale cities once transport breaker opens.
                    if (breakerError !== null) {
                        this.#applyFailure(city, breakerError, { emitStatus: false });
                        continue;
                    }

                    // Stagger only before a subsequent network fetch in the cycle.
                    if (needStagger) {
                        await this.#staggerSleep(STAGGER_MS);
                        if (gen !== this.#generation) return;
                        if (!this.#hasCity(city.id)) continue;
                        needStagger = false;
                    }

                    const nextState = { ...state, fetching: true };
                    if (city.id === MY_LOCATION_ID)
                        nextState.coords = { latitude: city.latitude, longitude: city.longitude };
                    this.#state.set(city.id, nextState);
                    this.#bus.emit('forecast-status', city.id, true);

                    const res = await this.#fetchOne(city, gen);
                    if (gen !== this.#generation) return;

                    needStagger = true;

                    if (res.stale) continue;
                    if (res.ok) {
                        consecutiveTransportFails = 0;
                    } else if (res.transportFailure) {
                        consecutiveTransportFails++;
                        if (consecutiveTransportFails >= BREAKER_THRESHOLD)
                            breakerError = res.error;
                    } else {
                        consecutiveTransportFails = 0;
                    }
                }
            } while (this.#dirty && gen === this.#generation);
        } finally {
            if (gen === this.#generation) {
                this.#running = false;
                this.#activeCycleGen = -1;
                this.#scheduleRetryIfNeeded();
                const waiters = this.#settledWaiters.splice(0);
                for (const resolve of waiters) resolve();
            }
        }
    }

    #orderedCitiesWithPriority(prioTarget) {
        const prev = this.#priorityCityId;
        this.#priorityCityId = prioTarget;
        try {
            return this.#orderedCities();
        } finally {
            this.#priorityCityId = prev;
        }
    }

    #applyFailure(city, err, { emitStatus = true } = {}) {
        const prev = this.getState(city.id);
        this.#state.set(city.id, {
            data: prev.data ?? null,
            error: err,
            at: prev.data ? prev.at : 0,
            source: prev.data ? prev.source : null,
            fetching: false,
        });
        this.#bus.emit('forecast-failed', city.id, err);
        if (emitStatus)
            this.#bus.emit('forecast-status', city.id, false);
    }

    #isStaleCityFetch(city, gen) {
        if (gen !== this.#generation || !this.#hasCity(city.id))
            return true;
        if (city.id === MY_LOCATION_ID) {
            const curMe = this.#myLocationCity();
            if (!curMe
                || Math.abs(curMe.latitude - city.latitude) > MY_LOCATION_MAX_DELTA_DEG
                || Math.abs(curMe.longitude - city.longitude) > MY_LOCATION_MAX_DELTA_DEG) {
                return true;
            }
        }
        return false;
    }

    async #fetchOne(city, gen) {
        const provider = this.#bus.config?.provider ?? 'open-meteo';
        const omModel = this.#bus.config?.omModel ?? 'best_match';
        const cKey = cityKey(city.latitude, city.longitude);
        const cache = this.#bus.cache;

        let nwsPoint = null;
        if (provider === 'noaa-nws' && cache?.getNwsPoint) {
            nwsPoint = cache.getNwsPoint(city.id, { nowMs: clock.now(), cityKey: cKey });
        }

        try {
            const res = await this.#fetcher(city, {
                provider,
                omModel,
                nwsPoint,
            });

            // Drop stale results from before invalidateAll(), for a removed city,
            // or for a relocated @me fix (> 0.05 deg).
            if (this.#isStaleCityFetch(city, gen))
                return { ok: false, stale: true };

            const data = res.data;
            const fetchedAtWallMs = Number.isFinite(data?.fetchedAtWallMs)
                ? data.fetchedAtWallMs
                : clock.now();

            // Persist NWS point record (in/out) when returned by the provider.
            if (provider === 'noaa-nws' && cache?.setNwsPoint) {
                if (res.nwsPoint && typeof res.nwsPoint === 'object') {
                    const rec = (typeof res.nwsPoint.cityKey === 'string'
                        && Number.isFinite(res.nwsPoint.checkedAtWallMs))
                        ? res.nwsPoint
                        : {
                            cityKey: cKey,
                            checkedAtWallMs: clock.now(),
                            ...res.nwsPoint,
                        };
                    cache.setNwsPoint(city.id, rec);
                } else if (res.nwsPoint === null && nwsPoint !== null) {
                    cache.setNwsPoint(city.id, null);
                }
            }

            // Persist a newly resolved IANA zone on the city once.
            const returnedTz = res.timezone || data?.tz?.iana || '';
            if (city.id !== MY_LOCATION_ID
                && returnedTz
                && !city.timezone
                && isValidZone(returnedTz)
                && typeof this.#bus.config?.setCityTimezone === 'function') {
                this.#bus.config.setCityTimezone(city.id, returnedTz);
            }

            // Persist forecast cache entry carrying both requested and served metadata.
            if (cache?.put && data) {
                const requestedProvider = data.meta?.requestedProvider || provider;
                const requestedOmModel = requestedProvider === 'open-meteo'
                    ? (data.meta?.requestedOmModel || omModel)
                    : (data.meta?.requestedOmModel ?? null);
                cache.put(city.id, {
                    requestedProvider,
                    requestedOmModel,
                    servedProvider: data.meta?.servedProvider || provider,
                    servedOmModel: data.meta?.servedOmModel ?? null,
                    providerFallback: Boolean(data.meta?.providerFallback),
                    modelFallback: Boolean(data.meta?.modelFallback),
                    nwsOutOfCoverage: Boolean(data.meta?.nwsOutOfCoverage),
                    cityKey: cKey,
                    fetchedAtWallMs,
                    data,
                });
            }

            this.#state.set(city.id, {
                data,
                error: null,
                at: fetchedAtWallMs,
                source: 'network',
                fetching: false,
            });
            this.#bus.emit('forecast-updated', city.id, data);
            this.#bus.emit('forecast-status', city.id, false);
            return { ok: true, stale: false };
        } catch (err) {
            if (this.#isStaleCityFetch(city, gen))
                return { ok: false, stale: true };

            // Drop a cached 'in' NWS point record if a gridpoint answered 404
            // (including when the follow-up /points re-probe fails with 5xx/timeout).
            if (provider === 'noaa-nws'
                && nwsPoint?.verdict === 'in'
                && err instanceof ProviderError
                && (err.status === 404 || err.invalidateNwsPoint)) {
                cache?.setNwsPoint?.(city.id, null);
            }

            this.#applyFailure(city, err, { emitStatus: true });
            logw(`fetch failed for ${city.name}: ${err?.message ?? err}`);
            return {
                ok: false,
                stale: false,
                error: err,
                transportFailure: isTransportFailure(err),
            };
        }
    }
}
