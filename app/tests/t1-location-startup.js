// t1-location-startup.js — Live-GTK4 T1 integration locks for:
// - B8: Warm startup with autoLocation: true and activeCityId: '@me' hydrates
//   the cached @me fix before MainWindow constructs its initial CityPage
//   (1 page built before first-content, first-content attributed to '@me' from
//   cache with 0 resolved network responses, no __locating__ flash when cities: []).
// - B4: Enabling My Location from Empty State (autoLocation: false -> true)
//   immediately fetches @me's forecast upon location-changed(ready) without
//   waiting for periodic refresh or manual Ctrl+R.

import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import { section, check, finish } from './lib/harness.js';
import { runUiTest, DEFAULT_PINNED_NOW_MS } from './lib/ui-driver.js';
import { defaultFixtureRoutes } from './lib/fixture-transport.js';
import { openMeteoAdapter } from '../src/providers/open-meteo.js';
import { cityKey } from '../src/store.js';
import { CACHE_VERSION } from '../src/cache.js';
import { MY_LOCATION_ID, IPINFO_API, REVERSE_GEOCODE_API } from '../src/location.js';
import { marks } from '../src/startup.js';
import { CityPage } from '../src/citypage.js';

const HERE = GLib.filename_from_uri(import.meta.url)[0].replace(/[^/]+$/, '');
const DEF_FIX = `${HERE}fixtures/default`;
const LOC_FIX = `${HERE}fixtures/location`;
const dec = new TextDecoder();

function readJson(path) {
    const [ok, bytes] = GLib.file_get_contents(path);
    if (!ok) throw new Error(`Cannot read ${path}`);
    return JSON.parse(dec.decode(bytes));
}

const SAVED_CITIES = [
    {
        id: 'city-blr', name: 'Bengaluru', admin1: 'Karnataka', country: 'India', countryCode: 'IN',
        latitude: 12.9716, longitude: 77.5946, timezone: 'Asia/Kolkata',
    },
    {
        id: 'city-tyo', name: 'Tokyo', admin1: 'Tokyo', country: 'Japan', countryCode: 'JP',
        latitude: 35.6895, longitude: 139.6917, timezone: 'Asia/Tokyo',
    },
];

const ME_FIX = {
    latitude: 37.7749,
    longitude: -122.4194,
    name: 'San Francisco',
    countryCode: 'US',
    timezone: 'America/Los_Angeles',
    source: 'ip',
};

function buildMeWarmCache(fetchedAtWallMs, { includeSaved = true } = {}) {
    const entries = {};
    const sfRaw = readJson(`${DEF_FIX}/san-francisco.json`);
    const meData = openMeteoAdapter.parse(sfRaw, {
        latitude: ME_FIX.latitude,
        longitude: ME_FIX.longitude,
        tz: { iana: ME_FIX.timezone, source: 'ip' },
        nowMs: fetchedAtWallMs,
    });
    entries[MY_LOCATION_ID] = {
        requestedProvider: 'open-meteo',
        requestedOmModel: 'best_match',
        servedProvider: 'open-meteo',
        servedOmModel: 'best_match',
        providerFallback: false,
        modelFallback: false,
        nwsOutOfCoverage: false,
        cityKey: cityKey(ME_FIX.latitude, ME_FIX.longitude),
        fetchedAtWallMs,
        data: meData,
    };

    if (includeSaved) {
        const files = { 'city-blr': 'bengaluru.json', 'city-tyo': 'tokyo.json' };
        for (const c of SAVED_CITIES) {
            const raw = readJson(`${DEF_FIX}/${files[c.id]}`);
            const data = openMeteoAdapter.parse(raw, {
                latitude: c.latitude,
                longitude: c.longitude,
                tz: { iana: c.timezone, source: 'config' },
                nowMs: fetchedAtWallMs,
            });
            entries[c.id] = {
                requestedProvider: 'open-meteo',
                requestedOmModel: 'best_match',
                servedProvider: 'open-meteo',
                servedOmModel: 'best_match',
                providerFallback: false,
                modelFallback: false,
                nwsOutOfCoverage: false,
                cityKey: cityKey(c.latitude, c.longitude),
                fetchedAtWallMs,
                data,
            };
        }
    }

    return {
        version: CACHE_VERSION,
        entries,
        nwsPoints: {},
        myLocation: ME_FIX,
    };
}

// ============================================================================
// TEST 1 (B8): Warm startup with autoLocation: true & activeCityId === '@me'
// ============================================================================
section('B8: Warm start with activeCityId=@me constructs @me page directly from cache');

const rWarmWithSaved = runUiTest({
    nowMs: DEFAULT_PINNED_NOW_MS,
    routes: [
        { match: IPINFO_API, file: `${LOC_FIX}/ipinfo-sf.json`, hold: true },
        { match: REVERSE_GEOCODE_API, file: `${LOC_FIX}/reverse-geocode-sf.json`, hold: true },
        ...defaultFixtureRoutes({ hold: true }),
    ],
    config: {
        version: 2,
        cities: SAVED_CITIES,
        activeCityId: MY_LOCATION_ID,
        autoLocation: true,
        animateSky: false,
        animateIcons: false,
    },
    cache: buildMeWarmCache(DEFAULT_PINNED_NOW_MS - 5 * 60_000, { includeSaved: true }),
    scenario: async ctx => {
        const { bus, transport } = ctx;
        // Inspect pages immediately on the first idle after window construction,
        // before lazy background page creation runs.
        const pagesBeforeMap = ctx.findWidgets(w => w instanceof CityPage).map(p => p.city.id);

        await ctx.waitForMapped();
        await ctx.waitFor(() => marks().some(m => m.name === 'first-content'), {
            timeoutMs: 10_000,
            label: 'first-content mark',
        });

        const fcMark = marks().find(m => m.name === 'first-content');
        const mePage = ctx.findFirst(w => w instanceof CityPage && w.city.id === MY_LOCATION_ID);
        const heroTemp = mePage
            ? ctx.findFirst(w => w.get_css_classes().includes('hero-temp'), mePage)
            : null;
        const heroCity = mePage
            ? ctx.findFirst(w => w.get_css_classes().includes('hero-city'), mePage)
            : null;

        check('B8: before first-content, ONLY @me CityPage was constructed (no fallback saved page)',
            pagesBeforeMap.length === 1 && pagesBeforeMap[0] === MY_LOCATION_ID,
            `pagesBeforeMap=${JSON.stringify(pagesBeforeMap)}`);
        check('B8: location.city() is @me hydrated from cache before network responds',
            bus.location.city()?.id === MY_LOCATION_ID
            && bus.location.city()?.name === 'San Francisco'
            && transport.resolvedCount() === 0);
        check('B8: first-content attributes cityId=@me and contentSource=cache with 0 resolved responses',
            fcMark?.cityId === MY_LOCATION_ID
            && fcMark?.contentSource === 'cache'
            && transport.resolvedCount() === 0,
            JSON.stringify({ fcMark, resolved: transport.resolvedCount() }));
        check('B8: @me CityPage renders cached hero city and temperature immediately',
            Boolean(mePage?.hasData)
            && heroCity?.label === 'San Francisco'
            && Boolean(heroTemp?.label) && heroTemp.label !== '—',
            JSON.stringify({ hasData: mePage?.hasData, city: heroCity?.label, temp: heroTemp?.label }));
    },
});
check('B8 warm start with saved cities completed cleanly',
    rWarmWithSaved.error === null && !rWarmWithSaved.timedOut,
    rWarmWithSaved.error ? String(rWarmWithSaved.error) : '');

// ============================================================================
// TEST 2 (B8): Warm start with 0 saved cities + cached @me never flashes locating
// ============================================================================
section('B8: Warm start with cities=[] and cached @me mounts @me directly (no __locating__ flash)');

const rWarmOnlyMe = runUiTest({
    nowMs: DEFAULT_PINNED_NOW_MS,
    routes: [
        { match: IPINFO_API, file: `${LOC_FIX}/ipinfo-sf.json`, hold: true },
        { match: REVERSE_GEOCODE_API, file: `${LOC_FIX}/reverse-geocode-sf.json`, hold: true },
        ...defaultFixtureRoutes({ hold: true }),
    ],
    config: {
        version: 2,
        cities: [],
        activeCityId: MY_LOCATION_ID,
        autoLocation: true,
        animateSky: false,
        animateIcons: false,
    },
    cache: buildMeWarmCache(DEFAULT_PINNED_NOW_MS - 5 * 60_000, { includeSaved: false }),
    scenario: async ctx => {
        const { transport } = ctx;
        const pagesBeforeMap = ctx.findWidgets(w => w instanceof CityPage).map(p => p.city.id);
        await ctx.waitForMapped();
        await ctx.waitFor(() => marks().some(m => m.name === 'first-content'), {
            timeoutMs: 10_000,
            label: 'first-content mark (@me only)',
        });

        const fcMark = marks().find(m => m.name === 'first-content');
        const stacks = ctx.findWidgets(w => w instanceof Gtk.Stack);
        const visibleNames = stacks.map(s => s.get_visible_child_name());

        check('B8 (@me only): mounts @me CityPage immediately without __locating__ placeholder',
            pagesBeforeMap.length === 1 && pagesBeforeMap[0] === MY_LOCATION_ID
            && !visibleNames.includes('__locating__')
            && fcMark?.cityId === MY_LOCATION_ID
            && fcMark?.contentSource === 'cache'
            && transport.resolvedCount() === 0,
            JSON.stringify({ pagesBeforeMap, visibleNames, fcMark, resolved: transport.resolvedCount() }));
    },
});
check('B8 warm start (@me only) completed cleanly',
    rWarmOnlyMe.error === null && !rWarmOnlyMe.timedOut,
    rWarmOnlyMe.error ? String(rWarmOnlyMe.error) : '');

// ============================================================================
// TEST 3 (B4): Enabling My Location from empty state fetches @me immediately
// ============================================================================
section('B4: Enabling My Location from empty state fetches @me forecast automatically');

const rColdEnable = runUiTest({
    nowMs: DEFAULT_PINNED_NOW_MS,
    routes: [
        { match: IPINFO_API, file: `${LOC_FIX}/ipinfo-sf.json` },
        { match: REVERSE_GEOCODE_API, file: `${LOC_FIX}/reverse-geocode-sf.json` },
        ...defaultFixtureRoutes(),
    ],
    config: {
        version: 2,
        cities: [],
        activeCityId: '',
        autoLocation: false,
        animateSky: false,
        animateIcons: false,
    },
    cache: { version: CACHE_VERSION, entries: {}, nwsPoints: {}, myLocation: null },
    scenario: async ctx => {
        const { bus } = ctx;
        await ctx.waitForMapped();
        await ctx.waitFrames(2);

        // Flip autoLocation on (same action as Empty State "Enable My Location" button)
        // without calling bus.forecasts.kick() manually.
        bus.config.set('autoLocation', true);

        await ctx.waitFor(() => {
            const st = bus.forecasts.getState(MY_LOCATION_ID);
            return Boolean(st?.data && st.source === 'network' && !st.fetching);
        }, { timeoutMs: 15_000, label: '@me forecast loaded after enabling autoLocation' });
        await ctx.waitFrames(3);

        const mePage = ctx.findFirst(w => w instanceof CityPage && w.city.id === MY_LOCATION_ID);
        const heroTemp = mePage
            ? ctx.findFirst(w => w.get_css_classes().includes('hero-temp'), mePage)
            : null;
        const heroCity = mePage
            ? ctx.findFirst(w => w.get_css_classes().includes('hero-city'), mePage)
            : null;

        check('B4: enabling My Location automatically fetches @me and populates CityPage',
            bus.location.state.status === 'ready'
            && bus.forecasts.getState(MY_LOCATION_ID).source === 'network'
            && Boolean(mePage?.hasData)
            && Boolean(heroCity?.label)
            && Boolean(heroTemp?.label) && heroTemp.label !== '—',
            JSON.stringify({
                loc: bus.location.state.status,
                src: bus.forecasts.getState(MY_LOCATION_ID).source,
                hasData: mePage?.hasData,
                city: heroCity?.label,
                temp: heroTemp?.label,
            }));
    },
});
check('B4 cold enable My Location completed cleanly',
    rColdEnable.error === null && !rColdEnable.timedOut,
    rColdEnable.error ? String(rColdEnable.error) : '');

finish('LOCATION STARTUP T1');
