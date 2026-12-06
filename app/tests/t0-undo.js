// t0-undo.js — Pure T0 unit tests for UndoController on TestClock
// (design-doc.md §4.10; AC-9 five Undo edge cases + pinned/unknown guards).

import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import { section, check, finish } from './lib/harness.js';
import { TestClock } from './lib/fake-clock.js';
import { setClock, resetClock } from '../src/clock.js';
import { Bus } from '../src/bus.js';
import { Config, cityKey } from '../src/store.js';
import { CacheStore } from '../src/cache.js';
import { Forecasts } from '../src/coordinator.js';
import { UndoController, UNDO_TOAST_ID } from '../src/undo.js';
import { MY_LOCATION_ID } from '../src/location.js';

const BASE_NOW_MS = Date.UTC(2026, 10, 28, 7, 5, 48);

const SAMPLE_CITIES = [
    {
        id: 'city-blr',
        name: 'Bengaluru', admin1: 'Karnataka', country: 'India', countryCode: 'IN',
        latitude: 12.9716, longitude: 77.5946, timezone: 'Asia/Kolkata',
    },
    {
        id: 'city-sf',
        name: 'San Francisco', admin1: 'California', country: 'United States', countryCode: 'US',
        latitude: 37.7749, longitude: -122.4194, timezone: 'America/Los_Angeles',
    },
    {
        id: 'city-lon',
        name: 'London', admin1: 'England', country: 'United Kingdom', countryCode: 'GB',
        latitude: 51.5072, longitude: -0.1276, timezone: 'Europe/London',
    },
    {
        id: 'city-tyo',
        name: 'Tokyo', admin1: 'Tokyo', country: 'Japan', countryCode: 'JP',
        latitude: 35.6895, longitude: 139.6917, timezone: 'Asia/Tokyo',
    },
];

function makeForecast(city, temp) {
    return {
        schema: 2,
        fetchedAtWallMs: BASE_NOW_MS,
        latitude: city.latitude,
        longitude: city.longitude,
        tz: { iana: city.timezone, utcOffsetSec: 0, source: 'config' },
        meta: {
            requestedProvider: 'open-meteo',
            requestedOmModel: 'best_match',
            servedProvider: 'open-meteo',
            servedOmModel: 'best_match',
            providerFallback: false,
            modelFallback: false,
            nwsOutOfCoverage: false,
            attributionId: 'open-meteo',
            derived: [],
        },
        current: { temp, feels: temp, code: 1, isDay: true },
        daily: [{ date: '2026-11-28', code: 1, tmax: temp + 3, tmin: temp - 3 }],
        hourly: { time: [], temp: [], precipProb: [], wind: [], windDeg: [], code: [], isDay: [] },
        alerts: [],
        alertsCoverage: 'none',
    };
}

function makeCacheEntry(city, data) {
    return {
        requestedProvider: 'open-meteo',
        requestedOmModel: 'best_match',
        servedProvider: 'open-meteo',
        servedOmModel: 'best_match',
        providerFallback: false,
        modelFallback: false,
        nwsOutOfCoverage: false,
        cityKey: cityKey(city.latitude, city.longitude),
        fetchedAtWallMs: BASE_NOW_MS,
        data,
    };
}

let _sandboxSeq = 0;
function createEnv({ cities = SAMPLE_CITIES, activeCityId = null, timeoutMs = 5000 } = {}) {
    const dir = GLib.dir_make_tmp(`wg-t0-undo-${++_sandboxSeq}-XXXXXX`);
    const cfgPath = GLib.build_filenamev([dir, 'config.json']);
    const cachePath = GLib.build_filenamev([dir, 'cache.json']);

    const seed = {
        version: 2,
        cities: cities.map(c => ({ ...c })),
        activeCityId: activeCityId ?? (cities[0]?.id ?? ''),
    };
    Gio.File.new_for_path(cfgPath).replace_contents(
        new TextEncoder().encode(JSON.stringify(seed, null, 2)),
        null, false, Gio.FileCreateFlags.NONE, null);

    const testClock = new TestClock(BASE_NOW_MS, { timers: 'virtual' });
    setClock(testClock);

    const bus = new Bus();
    bus.config = new Config(bus, { path: cfgPath, now: () => testClock.now() });
    bus.cache = new CacheStore({ path: cachePath });
    bus.cache.load();
    bus.forecasts = new Forecasts(bus);

    const temps = new Map();
    bus.config.cities.forEach((city, idx) => {
        const temp = 10 + idx * 5;
        temps.set(city.id, temp);
        const data = makeForecast(city, temp);
        bus.cache.put(city.id, makeCacheEntry(city, data));
        bus.forecasts.restoreState(city.id, {
            data, error: null, at: BASE_NOW_MS, source: 'network', fetching: false,
        });
    });
    bus.cache.flushSync();

    const toasts = [];
    const dismissals = [];
    let settledCount = 0;
    bus.on('toast', payload => toasts.push(payload));
    bus.on('toast-dismiss', id => dismissals.push(id));
    bus.on('undo-settled', () => { settledCount++; });

    const undo = new UndoController(bus, { timeoutMs });
    bus.undo = undo;

    const cleanup = () => {
        bus.forecasts.destroy();
        bus.cache.flushSync();
        bus.config.flushSync();
        testClock.clearAll();
        resetClock();
    };

    return {
        bus, undo, clock: testClock, temps, toasts, dismissals,
        get settledCount() { return settledCount; },
        cleanup,
    };
}

// ============================================================================
section('1. Undo within 5 s restores exact index, selection, cache and forecast state');
{
    const env = createEnv({ activeCityId: 'city-blr' });
    try {
        const { bus, undo, clock, toasts, dismissals } = env;
        const removed = undo.remove('city-lon');
        check('remove() returns removed metadata',
            removed?.city?.id === 'city-lon' && removed.index === 2 && removed.wasActive === false);
        check('pending is true immediately after remove()', undo.pending === true);
        check('city removed from config immediately',
            bus.config.cities.map(c => c.id).join(',') === 'city-blr,city-sf,city-tyo');
        check('cache entry taken out of CacheStore while pending',
            bus.cache.get('city-lon') === null);
        check('in-memory forecast cleared while pending',
            bus.forecasts.getState('city-lon').data === null);
        check('toast emitted with id, title, button, timeoutSec 0, onAction',
            toasts.length === 1
            && toasts[0].id === UNDO_TOAST_ID
            && toasts[0].title === 'Removed London'
            && toasts[0].button === 'Undo'
            && toasts[0].timeoutSec === 0
            && typeof toasts[0].onAction === 'function',
            JSON.stringify(toasts[0]));

        // Advance right up to 4999 ms — still pending, not settled.
        clock.advance(4999);
        check('still pending at 4999 ms with 0 undo-settled',
            undo.pending === true && env.settledCount === 0 && dismissals.length === 0);

        // Trigger Undo via the toast's onAction callback.
        toasts[0].onAction();
        check('undo() clears pending and emits toast-dismiss',
            undo.pending === false
            && dismissals.length === 1
            && dismissals[0] === UNDO_TOAST_ID
            && env.settledCount === 0);
        check('exact index (2) restored in config.cities',
            bus.config.cities.map(c => c.id).join(',') === 'city-blr,city-sf,city-lon,city-tyo',
            bus.config.cities.map(c => c.id).join(','));
        check('active selection preserved on original active city',
            bus.config.activeCityId === 'city-blr');
        check('cache entry restored verbatim',
            bus.cache.get('city-lon')?.data?.current?.temp === env.temps.get('city-lon'));
        check('in-memory forecast state restored verbatim',
            bus.forecasts.getState('city-lon')?.data?.current?.temp === env.temps.get('city-lon'));

        // Advancing well past 5 s after undo must not re-fire anything or leak timers.
        clock.advance(10_000);
        bus.cache.flushSync();
        check('no late expiry or leaked timer after undo()',
            env.settledCount === 0
            && bus.config.cities.length === 4
            && clock.pendingTimers() === 0,
            `settled=${env.settledCount} timers=${clock.pendingTimers()}`);
    } finally {
        env.cleanup();
    }
}

// ============================================================================
section('2. Two removes in a row commit the first cleanly and keep only the second undoable');
{
    const env = createEnv({ activeCityId: 'city-blr' });
    try {
        const { bus, undo, clock, toasts, dismissals } = env;
        undo.remove('city-sf');
        check('first remove pending with toast #1',
            undo.pending === true && toasts.length === 1 && toasts[0].title === 'Removed San Francisco');

        clock.advance(2000);
        undo.remove('city-tyo');
        check('second remove committed the first (toast-dismiss + undo-settled) and emitted toast #2',
            undo.pending === true
            && env.settledCount === 1
            && dismissals.length === 1
            && dismissals[0] === UNDO_TOAST_ID
            && toasts.length === 2
            && toasts[1].title === 'Removed Tokyo',
            JSON.stringify({ settled: env.settledCount, dismissals, titles: toasts.map(t => t.title) }));

        // Advance 4000 ms (6000 ms since first remove, 4000 ms since second).
        clock.advance(4000);
        check('first timer cancelled; second removal still pending at +4000 ms',
            undo.pending === true && env.settledCount === 1);

        // Undo restores ONLY Tokyo (at its index 2 after SF was gone); SF stays permanently deleted.
        undo.undo();
        check('undo restores second city only; first stays permanently gone',
            undo.pending === false
            && bus.config.cities.map(c => c.id).join(',') === 'city-blr,city-lon,city-tyo'
            && bus.cache.get('city-sf') === null
            && bus.cache.get('city-tyo') !== null
            && bus.forecasts.getState('city-tyo').data !== null,
            bus.config.cities.map(c => c.id).join(','));
    } finally {
        env.cleanup();
    }
}

// ============================================================================
section('3. Removing the active city selects the neighbour and undo restores active selection');
{
    const env = createEnv({ activeCityId: 'city-lon' });
    try {
        const { bus, undo } = env;
        const removed = undo.remove('city-lon');
        check('removed active middle city recorded wasActive=true',
            removed?.wasActive === true && removed.index === 2);
        check('removing active middle city selects neighbour (city-sf)',
            bus.config.activeCityId === 'city-sf',
            `active=${bus.config.activeCityId}`);

        undo.undo();
        check('undo restores city-lon at index 2 AND restores active selection',
            bus.config.cities[2]?.id === 'city-lon'
            && bus.config.activeCityId === 'city-lon',
            `idx2=${bus.config.cities[2]?.id} active=${bus.config.activeCityId}`);

        // Also test removing the first city (index 0) when active -> neighbour at index 0 selected.
        bus.config.setActiveCity('city-blr');
        undo.remove('city-blr');
        check('removing active first city selects next neighbour (city-sf)',
            bus.config.activeCityId === 'city-sf',
            `active=${bus.config.activeCityId}`);
        undo.undo();
        check('undo restores first city at index 0 AND restores active selection',
            bus.config.cities[0]?.id === 'city-blr'
            && bus.config.activeCityId === 'city-blr');
    } finally {
        env.cleanup();
    }
}

// ============================================================================
section('4. Removing the last city keeps pending true until expiry, then emits undo-settled');
{
    const env = createEnv({ cities: [SAMPLE_CITIES[3]], activeCityId: 'city-tyo' });
    try {
        const { bus, undo, clock, dismissals } = env;
        let pendingDuringCitiesChanged = null;
        bus.on('cities-changed', detail => {
            if (detail?.removed === 'city-tyo')
                pendingDuringCitiesChanged = undo.pending;
        });

        undo.remove('city-tyo');
        check('pending is ALREADY true during synchronous cities-changed (guards Empty state)',
            pendingDuringCitiesChanged === true);
        check('config is now empty while undo.pending stays true',
            bus.config.cities.length === 0
            && bus.config.activeCityId === ''
            && undo.pending === true
            && env.settledCount === 0);

        clock.advance(4999);
        check('pending remains true at 4999 ms',
            undo.pending === true && env.settledCount === 0);

        clock.advance(1);
        check('at 5000 ms expiry: pending=false, toast-dismiss and undo-settled emitted',
            undo.pending === false
            && dismissals.length === 1
            && dismissals[0] === UNDO_TOAST_ID
            && env.settledCount === 1);

        const late = undo.undo();
        check('undo() after expiry is a no-op; config stays empty',
            late === null && bus.config.cities.length === 0);
    } finally {
        env.cleanup();
    }

    // Verify undoing the last city BEFORE expiry restores it and re-activates it.
    const env2 = createEnv({ cities: [SAMPLE_CITIES[3]], activeCityId: 'city-tyo' });
    try {
        const { bus, undo, clock } = env2;
        undo.remove('city-tyo');
        clock.advance(1500);
        undo.undo();
        check('undoing last city before expiry restores city at index 0 as active',
            undo.pending === false
            && bus.config.cities.length === 1
            && bus.config.cities[0].id === 'city-tyo'
            && bus.config.activeCityId === 'city-tyo'
            && bus.cache.get('city-tyo') !== null);
    } finally {
        env2.cleanup();
    }
}

// ============================================================================
section('5. commit() while pending is final');
{
    const env = createEnv({ activeCityId: 'city-blr' });
    try {
        const { bus, undo, clock, dismissals } = env;
        undo.remove('city-lon');
        clock.advance(1000);
        check('pending before commit()', undo.pending === true);

        const committed = undo.commit();
        check('commit() returns true, clears pending, emits toast-dismiss + undo-settled',
            committed === true
            && undo.pending === false
            && dismissals.length === 1
            && dismissals[0] === UNDO_TOAST_ID
            && env.settledCount === 1);

        check('second commit() is an idempotent no-op',
            undo.commit() === false && env.settledCount === 1 && dismissals.length === 1);

        check('undo() after commit() returns null and leaves city permanently deleted',
            undo.undo() === null
            && bus.config.cities.every(c => c.id !== 'city-lon')
            && bus.cache.get('city-lon') === null);

        clock.advance(10_000);
        bus.cache.flushSync();
        check('advancing past original 5 s window fires no duplicate events or timers',
            env.settledCount === 1 && dismissals.length === 1 && clock.pendingTimers() === 0);
    } finally {
        env.cleanup();
    }
}

// ============================================================================
section('6. Guards: pinned @me and unknown IDs cannot be removed or disturb pending undo');
{
    const env = createEnv({ activeCityId: 'city-blr' });
    try {
        const { bus, undo, toasts } = env;
        check('remove(@me) refused with null and zero toasts',
            undo.remove(MY_LOCATION_ID) === null && toasts.length === 0 && undo.pending === false);

        undo.remove('city-lon');
        check('remove(unknown) does not commit an existing pending removal',
            undo.remove('does-not-exist') === null
            && undo.pending === true
            && env.settledCount === 0
            && toasts.length === 1);
    } finally {
        env.cleanup();
    }
}

finish('T0 UNDO');
