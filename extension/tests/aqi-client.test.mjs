/* tests/aqi-client.test.mjs -- unit locks for extension/aqi-client.js:
 * AirNow and OpenAQ v3 HTTP adapters, AqiClient cache/backoff/supersession
 * state machine, validateAqiKey, GLib timer cleanup, and secret redaction.
 */
import {calls, route, reset} from './soup-mock.mjs';
import {file, test, eq, ok, report} from './harness.mjs';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup?version=3.0';
import {AqiError, AQI_STALE_MS} from '../aqi.js';
import {fetchAirNow, fetchOpenAq, validateAqiKey, AqiClient} from '../aqi-client.js';
import {
    PINNED_NOW_MS, CANARY_KEYS, LOCATIONS,
    AN_SEA_2P, AN_ALL_MISSING, AN_EMPTY, AN_STALE_5H, AN_OLD_31H, AN_XML_ERR,
    OQ_LOC_BERLIN, OQ_LATEST_1004, OQ_LATEST_1004_DEAD, OQ_LATEST_1003,
    OQ_EMPTY, OQ_429, OQ_401, OQ_422,
} from './aqi-fixtures.mjs';

file('aqi-client');

const AIRNOW_KEY = CANARY_KEYS.airnow;
const OPENAQ_KEY = CANARY_KEYS.openaq;
const MIN_MS = 60 * 1000;
const HOUR_MS = 60 * MIN_MS;

/* -- GLib timeout tracking & log/redaction capture --------------------- */

const origTimeoutAddSeconds = GLib.timeout_add_seconds;
const createdTimeoutIds = [];
GLib.timeout_add_seconds = function (...args) {
    const id = origTimeoutAddSeconds.apply(this, args);
    createdTimeoutIds.push(id);
    return id;
};

function assertNoActiveTimeoutSources(contextLabel) {
    const mainCtx = GLib.MainContext.default();
    const leaked = createdTimeoutIds.filter(id => mainCtx.find_source_by_id(id) !== null);
    eq(leaked.length, 0, `${contextLabel}: leaked GLib timeout source(s) ${JSON.stringify(leaked)}: `);
}

function assertCleanText(text, label) {
    const str = String(text);
    ok(!str.includes(AIRNOW_KEY), `${label}: leaked AirNow canary key`);
    ok(!str.includes(OPENAQ_KEY), `${label}: leaked OpenAQ canary key`);
    ok(!str.includes('API_KEY=QA0'), `${label}: leaked API_KEY=QA0 prefix`);
}

function assertCleanValue(val, label) {
    assertCleanText(JSON.stringify(val), label);
}

const capturedLogs = [];
const origLog = globalThis.log;
const origLogError = globalThis.logError;
const origConsoleWarn = console.warn;
const origConsoleError = console.error;
const warnWritable = Object.getOwnPropertyDescriptor(console, 'warn')?.writable === true;
const errorWritable = Object.getOwnPropertyDescriptor(console, 'error')?.writable === true;
let captureActive = false;

GLib.log_set_writer_func((level, fields) => {
    const raw = fields.MESSAGE;
    const msg = raw ? new TextDecoder().decode(raw) : '';
    if (captureActive) {
        capturedLogs.push(['glib', msg]);
        return GLib.LogWriterOutput.HANDLED;
    }
    if (msg)
        print(msg);
    return GLib.LogWriterOutput.HANDLED;
});

function installLogCapture() {
    capturedLogs.length = 0;
    captureActive = true;
    globalThis.log = (...args) => capturedLogs.push(['log', args.map(String).join(' ')]);
    globalThis.logError = (...args) => capturedLogs.push(['logError', args.map(String).join(' ')]);
    if (warnWritable)
        console.warn = (...args) => capturedLogs.push(['warn', args.map(String).join(' ')]);
    if (errorWritable)
        console.error = (...args) => capturedLogs.push(['error', args.map(String).join(' ')]);
}

function restoreLogCapture() {
    captureActive = false;
    globalThis.log = origLog;
    globalThis.logError = origLogError;
    if (warnWritable)
        console.warn = origConsoleWarn;
    if (errorWritable)
        console.error = origConsoleError;
}

function assertCapturedLogsClean(label) {
    for (const [channel, line] of capturedLogs)
        assertCleanText(line, `${label} (${channel})`);
}

/* -- Async test helpers ------------------------------------------------ */

function makeClock(startMs = PINNED_NOW_MS) {
    let nowMs = startMs;
    return {
        now: () => nowMs,
        advance(deltaMs) {
            nowMs += deltaMs;
        },
        set(ms) {
            nowMs = ms;
        },
    };
}

function keyOk(key) {
    return async () => ({status: 'ok', key});
}

function keyByProvider() {
    return async id => ({
        status: 'ok',
        key: id === 'airnow' ? AIRNOW_KEY : OPENAQ_KEY,
    });
}

function delayMs(ms) {
    return new Promise(resolve => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    });
}

async function expectReject(promise) {
    try {
        await promise;
    } catch (err) {
        return err;
    }
    throw new Error('expected promise to reject, but it resolved');
}

async function testAsync(name, fn) {
    reset();
    createdTimeoutIds.length = 0;
    installLogCapture();
    let err = null;
    try {
        await fn();
        assertCapturedLogsClean(name);
        assertNoActiveTimeoutSources(name);
    } catch (e) {
        err = e;
    } finally {
        restoreLogCapture();
        reset();
    }
    test(name, () => {
        if (err)
            throw err;
    });
}

/* -- (1) Provider none: zero traffic, getKey not called ---------------- */

await testAsync('(1) provider none issues zero requests and never calls getKey', async () => {
    let keyCalls = 0;
    const getKey = async () => {
        keyCalls++;
        return {status: 'ok', key: AIRNOW_KEY};
    };
    const clock = makeClock();
    const client = new AqiClient({now: clock.now});

    const res = await client.resolve({
        providerId: 'none',
        latitude: LOCATIONS.seattle.lat,
        longitude: LOCATIONS.seattle.lon,
        getKey,
    });
    eq(res.status, 'off');
    eq(res.aqi, null);
    eq(calls.length, 0);
    eq(keyCalls, 0);

    // Switching from active provider back to none resets state cleanly.
    route(/www\.airnowapi\.org/, {status: 200, body: AN_SEA_2P});
    const active = await client.resolve({
        providerId: 'airnow',
        latitude: LOCATIONS.seattle.lat,
        longitude: LOCATIONS.seattle.lon,
        getKey,
    });
    eq(active.status, 'ok');
    eq(calls.length, 1);
    eq(keyCalls, 1);

    const off = await client.resolve({
        providerId: 'none',
        latitude: LOCATIONS.seattle.lat,
        longitude: LOCATIONS.seattle.lon,
        getKey,
    });
    eq(off.status, 'off');
    eq(off.aqi, null);
    eq(calls.length, 1);
    eq(keyCalls, 1);
    client.destroy();
});

/* -- (2) AirNow happy path and request URL ----------------------------- */

await testAsync('(2) AirNow happy path builds exact URL (host, toFixed(4), distance=25, single request)', async () => {
    route(/www\.airnowapi\.org/, {status: 200, body: AN_SEA_2P});
    const clock = makeClock();
    const client = new AqiClient({now: clock.now});

    const res = await client.resolve({
        providerId: 'airnow',
        latitude: 47.606234,
        longitude: -122.332145,
        getKey: keyOk(AIRNOW_KEY),
    });

    eq(res.status, 'ok');
    ok(res.aqi !== null);
    eq(res.aqi.providerId, 'airnow');
    eq(res.aqi.aqi, 42);
    eq(res.aqi.dominantPollutant, 'PM2.5');
    eq(res.aqi.stationName, 'Seattle-Bellevue-Kent Valley');
    eq(res.aqi.isPreliminary, true);
    eq(res.aqi.isStale, false);

    eq(calls.length, 1, 'must not issue a second request when distance=25 succeeds: ');
    const url = calls[0].url;
    ok(url.startsWith('https://www.airnowapi.org/aq/observation/latLong/current/?'),
        `unexpected AirNow URL: ${url}`);
    ok(url.includes('format=application/json'));
    ok(url.includes('latitude=47.6062'), `expected 4-decimal latitude in ${url}`);
    ok(url.includes('longitude=-122.3321'), `expected 4-decimal longitude in ${url}`);
    ok(url.includes('distance=25'));
    ok(url.includes(`API_KEY=${AIRNOW_KEY}`));

    // Verify key is never retained on the AqiClient instance.
    assertCleanValue(client, 'AqiClient instance must not store key');
    client.destroy();
});

/* -- (3) AirNow rural fallback inside vs outside North America box ----- */

await testAsync('(3) AirNow rural fallback issues one distance=50 inside NA box and none outside', async () => {
    // Inside box: distance=25 returns [], distance=50 returns AN_SEA_2P.
    route(call => call.url.includes('distance=25'), {status: 200, body: AN_EMPTY});
    route(call => call.url.includes('distance=50'), {status: 200, body: AN_SEA_2P});

    const resIn = await fetchAirNow({
        latitude: LOCATIONS.rural_montana.lat,
        longitude: LOCATIONS.rural_montana.lon,
        key: AIRNOW_KEY,
        nowMs: PINNED_NOW_MS,
    });
    eq(resIn.aqi, 42);
    eq(calls.length, 2);
    ok(calls[0].url.includes('distance=25'));
    ok(calls[1].url.includes('distance=50'));

    // Inside box where distance=50 also returns [] -> exactly 2 requests, then no-coverage.
    reset();
    route(/www\.airnowapi\.org/, {status: 200, body: AN_EMPTY});
    const errBothEmpty = await expectReject(fetchAirNow({
        latitude: 18,
        longitude: -172,
        key: AIRNOW_KEY,
        nowMs: PINNED_NOW_MS,
    }));
    ok(errBothEmpty instanceof AqiError);
    eq(errBothEmpty.kind, 'no-coverage');
    eq(calls.length, 2);
    ok(calls[0].url.includes('distance=25'));
    ok(calls[1].url.includes('distance=50'));

    // Non-empty array with all -1 records must NOT trigger distance=50 fallback.
    reset();
    route(/www\.airnowapi\.org/, {status: 200, body: AN_ALL_MISSING});
    const errMissing = await expectReject(fetchAirNow({
        latitude: LOCATIONS.seattle.lat,
        longitude: LOCATIONS.seattle.lon,
        key: AIRNOW_KEY,
        nowMs: PINNED_NOW_MS,
    }));
    eq(errMissing.kind, 'no-coverage');
    eq(calls.length, 1);

    // Outside North America box: [] does NOT trigger distance=50.
    for (const loc of [LOCATIONS.berlin, LOCATIONS.sydney, {lat: 17.99, lon: -100}, {lat: 40, lon: -51.99}]) {
        reset();
        route(/www\.airnowapi\.org/, {status: 200, body: AN_EMPTY});
        const errOut = await expectReject(fetchAirNow({
            latitude: loc.lat,
            longitude: loc.lon,
            key: AIRNOW_KEY,
            nowMs: PINNED_NOW_MS,
        }));
        eq(errOut.kind, 'no-coverage');
        eq(calls.length, 1, `outside box (${loc.lat},${loc.lon}) must not fall back: `);
        ok(calls[0].url.includes('distance=25'));
    }
});

/* -- (4) OpenAQ headers, radius, station cache, 2-station cap, 404 ----- */

await testAsync('(4) OpenAQ sends X-API-Key, radius=25000, caches station 6 h, caps probes at 2, clears cache on 404', async () => {
    route(/api\.openaq\.org\/v3\/locations\?/, {status: 200, body: OQ_LOC_BERLIN});
    route(/api\.openaq\.org\/v3\/locations\/1004\/latest/, {status: 200, body: OQ_LATEST_1004});

    const clock = makeClock();
    const client = new AqiClient({now: clock.now});

    // Cold fetch: 2 requests (locations discovery + station 1004 latest).
    const first = await client.resolve({
        providerId: 'openaq',
        latitude: LOCATIONS.berlin.lat,
        longitude: LOCATIONS.berlin.lon,
        getKey: keyOk(OPENAQ_KEY),
    });
    eq(first.status, 'ok');
    eq(first.aqi.aqi, 74);
    eq(first.aqi.dominantPollutant, 'PM2.5');
    eq(first.aqi.stationName, 'Berlin Mitte (Br\u00fcckenstra\u00dfe)');
    eq(calls.length, 2);

    ok(calls[0].url.startsWith('https://api.openaq.org/v3/locations?coordinates=52.5200,13.4050'));
    ok(calls[0].url.includes('radius=25000'));
    ok(calls[0].url.includes('limit=20'));
    eq(calls[0].headers['x-api-key'], OPENAQ_KEY);
    ok(!calls[0].url.includes(OPENAQ_KEY), 'OpenAQ key must not appear in URL');
    eq(calls[1].url, 'https://api.openaq.org/v3/locations/1004/latest');
    eq(calls[1].headers['x-api-key'], OPENAQ_KEY);

    // Next cycle after 30 min (within 6 h): only 1 request (latest, no discovery).
    clock.advance(31 * MIN_MS);
    const second = await client.resolve({
        providerId: 'openaq',
        latitude: LOCATIONS.berlin.lat,
        longitude: LOCATIONS.berlin.lon,
        getKey: keyOk(OPENAQ_KEY),
    });
    eq(second.status, 'ok');
    eq(calls.length, 3);
    eq(calls[2].url, 'https://api.openaq.org/v3/locations/1004/latest');

    // After 6 h from discovery: station cache expires and re-discovers.
    clock.advance(6 * HOUR_MS);
    const after6h = await client.resolve({
        providerId: 'openaq',
        latitude: LOCATIONS.berlin.lat,
        longitude: LOCATIONS.berlin.lon,
        getKey: keyOk(OPENAQ_KEY),
    });
    eq(after6h.status, 'ok');
    eq(calls.length, 5);
    ok(calls[3].url.includes('/v3/locations?coordinates='));
    eq(calls[4].url, 'https://api.openaq.org/v3/locations/1004/latest');

    // Dead first station (1004) falls back to second (1003) and succeeds.
    reset();
    route(/api\.openaq\.org\/v3\/locations\?/, {status: 200, body: OQ_LOC_BERLIN});
    route(/api\.openaq\.org\/v3\/locations\/1004\/latest/, {status: 200, body: OQ_LATEST_1004_DEAD});
    route(/api\.openaq\.org\/v3\/locations\/1003\/latest/, {status: 200, body: OQ_LATEST_1003});
    const fallback = await fetchOpenAq({
        latitude: LOCATIONS.berlin.lat,
        longitude: LOCATIONS.berlin.lon,
        key: OPENAQ_KEY,
        nowMs: PINNED_NOW_MS,
    });
    eq(fallback.aqi, 128);
    eq(fallback.stationName, 'Community Sensor Kreuzberg');
    eq(calls.length, 3);
    eq(calls[1].url, 'https://api.openaq.org/v3/locations/1004/latest');
    eq(calls[2].url, 'https://api.openaq.org/v3/locations/1003/latest');

    // Dead first (1004) AND second (1003): NEVER probes third station (1006).
    reset();
    route(/api\.openaq\.org\/v3\/locations\?/, {status: 200, body: OQ_LOC_BERLIN});
    route(/api\.openaq\.org\/v3\/locations\/1004\/latest/, {status: 200, body: OQ_LATEST_1004_DEAD});
    route(/api\.openaq\.org\/v3\/locations\/1003\/latest/, {status: 200, body: {meta: {found: 0}, results: []}});
    route(/api\.openaq\.org\/v3\/locations\/1006\/latest/, {status: 200, body: OQ_LATEST_1003});
    const errDead = await expectReject(fetchOpenAq({
        latitude: LOCATIONS.berlin.lat,
        longitude: LOCATIONS.berlin.lon,
        key: OPENAQ_KEY,
        nowMs: PINNED_NOW_MS,
    }));
    eq(errDead.kind, 'no-coverage');
    eq(calls.length, 3);
    ok(!calls.some(c => c.url.includes('/1006/latest')), 'must never probe a third station');

    // 404 on /latest clears the injected stationCache and throws AqiError('http', {status: 404}).
    reset();
    const stationCache = {bucket: null, fetchedAtMs: 0, candidates: null};
    route(/api\.openaq\.org\/v3\/locations\?/, {status: 200, body: OQ_LOC_BERLIN});
    route(/api\.openaq\.org\/v3\/locations\/1004\/latest/, {status: 404, body: 'Not Found'});
    const err404 = await expectReject(fetchOpenAq({
        latitude: LOCATIONS.berlin.lat,
        longitude: LOCATIONS.berlin.lon,
        key: OPENAQ_KEY,
        nowMs: PINNED_NOW_MS,
        stationCache,
    }));
    ok(err404 instanceof AqiError);
    eq(err404.kind, 'http');
    eq(err404.status, 404);
    eq(stationCache.bucket, null, '404 on latest must clear stationCache.bucket: ');
    eq(stationCache.candidates, null, '404 on latest must clear stationCache.candidates: ');

    // Through AqiClient: a 404 on cached station latest forces fresh discovery on the next fetch.
    reset();
    let latestHits = 0;
    route(/api\.openaq\.org\/v3\/locations\?/, {status: 200, body: OQ_LOC_BERLIN});
    route(/api\.openaq\.org\/v3\/locations\/1004\/latest/, () => {
        latestHits++;
        return latestHits === 2
            ? {status: 404, body: 'gone'}
            : {status: 200, body: OQ_LATEST_1004};
    });
    const clock404 = makeClock();
    const client404 = new AqiClient({now: clock404.now});
    const oqReq = {
        providerId: 'openaq',
        latitude: LOCATIONS.berlin.lat,
        longitude: LOCATIONS.berlin.lon,
        getKey: keyOk(OPENAQ_KEY),
    };
    eq((await client404.resolve(oqReq)).status, 'ok');
    eq(calls.length, 2);
    clock404.advance(31 * MIN_MS);
    eq((await client404.resolve(oqReq)).status, 'retained');
    eq(calls.length, 3); // used cached station -> 404 cleared station cache
    clock404.advance(6 * MIN_MS);
    eq((await client404.resolve({...oqReq, force: true})).status, 'ok');
    eq(calls.length, 5); // re-discovered locations + fetched latest
    ok(calls[3].url.includes('/v3/locations?coordinates='));
    client404.destroy();

    assertCleanValue(client, 'AqiClient instance must not store OpenAQ key');
    client.destroy();
});

/* -- (5) Observation cache TTL (30 min) and force gate (5 min) --------- */

await testAsync('(5) cache suppresses inside 30 min, refetches after 30 min; force gates at 5 min', async () => {
    route(/www\.airnowapi\.org/, {status: 200, body: AN_SEA_2P});
    const clock = makeClock();
    const client = new AqiClient({now: clock.now});
    const args = {
        providerId: 'airnow',
        latitude: LOCATIONS.seattle.lat,
        longitude: LOCATIONS.seattle.lon,
        getKey: keyOk(AIRNOW_KEY),
    };

    const r1 = await client.resolve(args);
    eq(r1.status, 'ok');
    eq(calls.length, 1);

    // Inside 5 min, force: true must NOT refetch.
    clock.advance(4 * MIN_MS + 59 * 1000);
    const r2 = await client.resolve({...args, force: true});
    eq(r2.status, 'ok');
    eq(calls.length, 1);

    // Inside 30 min, force: false must NOT refetch.
    clock.advance(20 * MIN_MS);
    const r3 = await client.resolve(args);
    eq(r3.status, 'ok');
    eq(calls.length, 1);

    // After 30 min, normal resolve refetches.
    clock.advance(6 * MIN_MS);
    const r4 = await client.resolve(args);
    eq(r4.status, 'ok');
    eq(calls.length, 2);

    // After 5 min from r4, force: true refetches.
    clock.advance(5 * MIN_MS);
    const r5 = await client.resolve({...args, force: true});
    eq(r5.status, 'ok');
    eq(calls.length, 3);

    // Inside 5 min of r5, force: true does NOT refetch.
    clock.advance(3 * MIN_MS);
    const r6 = await client.resolve({...args, force: true});
    eq(r6.status, 'ok');
    eq(calls.length, 3);

    // Stale reading (5 h old) is delivered with isStale: true, and a cached
    // reading crossing 3 h updates isStale dynamically without refetching.
    reset();
    route(/www\.airnowapi\.org/, {status: 200, body: AN_SEA_2P});
    const obsMs = Date.parse('2026-11-27T21:00:00Z');
    clock.set(obsMs + 2 * HOUR_MS + 50 * MIN_MS);
    client.invalidate();
    const rFresh = await client.resolve(args);
    eq(rFresh.status, 'ok');
    eq(rFresh.aqi.isStale, false);
    eq(calls.length, 1);

    clock.advance(15 * MIN_MS); // age 3 h 05 m, still inside 30 min cache TTL
    const rAged = await client.resolve(args);
    eq(rAged.status, 'ok');
    eq(rAged.aqi.isStale, true);
    eq(calls.length, 1, 'crossing 3 h inside cache TTL must update isStale without refetching: ');

    reset();
    route(/www\.airnowapi\.org/, {status: 200, body: AN_STALE_5H});
    clock.set(PINNED_NOW_MS);
    client.invalidate();
    const rStale = await client.resolve(args);
    eq(rStale.status, 'ok');
    eq(rStale.aqi.isStale, true);
    client.destroy();
});

/* -- (6) Seven failure modes of PRD AC-7 ------------------------------- */

await testAsync('(6a) failure modes: missing key, locked keyring, unavailable keyring, throwing getKey', async () => {
    const clock = makeClock();
    const client = new AqiClient({now: clock.now});
    const base = {
        providerId: 'airnow',
        latitude: LOCATIONS.seattle.lat,
        longitude: LOCATIONS.seattle.lon,
    };

    const rMissing = await client.resolve({...base, getKey: async () => ({status: 'missing', key: null})});
    eq(rMissing.status, 'no-key');
    eq(rMissing.aqi, null);

    const rLocked = await client.resolve({...base, getKey: async () => ({status: 'locked', key: null})});
    eq(rLocked.status, 'keyring-locked');
    eq(rLocked.aqi, null);

    const rUnavail = await client.resolve({...base, getKey: async () => ({status: 'unavailable', key: null})});
    eq(rUnavail.status, 'keyring-unavailable');
    eq(rUnavail.aqi, null);

    const rThrown = await client.resolve({
        ...base,
        getKey: async () => {
            throw new Error(`keyring boom ${AIRNOW_KEY} ${OPENAQ_KEY}`);
        },
    });
    eq(rThrown.status, 'keyring-unavailable');
    eq(rThrown.aqi, null);
    assertCleanValue(rThrown, 'throwing getKey result');

    eq(calls.length, 0);
    client.destroy();
});

await testAsync('(6b) failure modes: 401 and 403 pause requests until invalidate()', async () => {
    const clock = makeClock();
    const client = new AqiClient({now: clock.now});
    const args = {
        providerId: 'airnow',
        latitude: LOCATIONS.seattle.lat,
        longitude: LOCATIONS.seattle.lon,
        getKey: keyOk(AIRNOW_KEY),
    };

    // Prime a cached reading first; 401 must clear it.
    route(/www\.airnowapi\.org/, {status: 200, body: AN_SEA_2P});
    const okRes = await client.resolve(args);
    eq(okRes.status, 'ok');
    eq(calls.length, 1);

    // 401 pauses indefinitely and hides the reading.
    reset();
    route(/www\.airnowapi\.org/, {status: 401, body: `Unauthorized API_KEY=${AIRNOW_KEY}`});
    clock.advance(31 * MIN_MS);
    const r401 = await client.resolve(args);
    eq(r401.status, 'auth-failed');
    eq(r401.aqi, null);
    assertCleanValue(r401, '401 result');
    eq(calls.length, 1);

    // Even after 2 hours and force: true, zero requests while auth-paused.
    clock.advance(2 * HOUR_MS);
    const rPaused = await client.resolve({...args, force: true});
    eq(rPaused.status, 'auth-failed');
    eq(rPaused.aqi, null);
    eq(calls.length, 1);

    // 403 on OpenAQ also pauses until invalidate().
    client.invalidate();
    reset();
    route(/api\.openaq\.org/, {status: 403, body: {detail: `Forbidden ${OPENAQ_KEY}`}});
    const oqArgs = {
        providerId: 'openaq',
        latitude: LOCATIONS.berlin.lat,
        longitude: LOCATIONS.berlin.lon,
        getKey: keyOk(OPENAQ_KEY),
    };
    const r403 = await client.resolve(oqArgs);
    eq(r403.status, 'auth-failed');
    eq(r403.aqi, null);
    assertCleanValue(r403, '403 result');
    eq(calls.length, 1);

    clock.advance(2 * HOUR_MS);
    const r403Paused = await client.resolve({...oqArgs, force: true});
    eq(r403Paused.status, 'auth-failed');
    eq(r403Paused.aqi, null);
    eq(calls.length, 1);

    client.destroy();
});

await testAsync('(6c) failure modes: 429 with Retry-After/x-ratelimit-reset and without (30 -> 60 min, force ignored)', async () => {
    const clock = makeClock();
    const client = new AqiClient({now: clock.now});
    const args = {
        providerId: 'airnow',
        latitude: LOCATIONS.seattle.lat,
        longitude: LOCATIONS.seattle.lon,
        getKey: keyOk(AIRNOW_KEY),
    };

    // 429 with Retry-After: 600 s (10 min); force at +6 min must NOT bypass.
    route(/www\.airnowapi\.org/, {status: 429, headers: {'Retry-After': '600'}, body: 'slow down'});
    const r1 = await client.resolve(args);
    eq(r1.status, 'rate-limited');
    eq(r1.aqi, null);
    eq(calls.length, 1);

    clock.advance(6 * MIN_MS);
    const r1Blocked = await client.resolve({...args, force: true});
    eq(r1Blocked.status, 'rate-limited');
    eq(r1Blocked.aqi, null);
    eq(calls.length, 1);

    // At +10 min total, Retry-After has elapsed -> retries and gets headerless 429 #1 -> 30 min.
    reset();
    route(/www\.airnowapi\.org/, {status: 429, body: 'too many requests'});
    clock.advance(4 * MIN_MS);
    const r2 = await client.resolve(args);
    eq(r2.status, 'rate-limited');
    eq(calls.length, 1);

    // Inside 30 min (at +15 min with force: true, and at +29m59s): still blocked.
    clock.advance(15 * MIN_MS);
    eq((await client.resolve({...args, force: true})).status, 'rate-limited');
    eq(calls.length, 1);
    clock.advance(14 * MIN_MS + 59 * 1000);
    eq((await client.resolve(args)).status, 'rate-limited');
    eq(calls.length, 1);

    // At +30 min: retries and gets consecutive headerless 429 #2 -> 60 min!
    clock.advance(1000);
    const r3 = await client.resolve(args);
    eq(r3.status, 'rate-limited');
    eq(calls.length, 2);

    // At +30 min and +59m59s (even with force: true): still backed off for full 60 min.
    clock.advance(30 * MIN_MS);
    eq((await client.resolve({...args, force: true})).status, 'rate-limited');
    eq(calls.length, 2);
    clock.advance(29 * MIN_MS + 59 * 1000);
    eq((await client.resolve(args)).status, 'rate-limited');
    eq(calls.length, 2);

    // At +60 min: retries and succeeds.
    reset();
    route(/www\.airnowapi\.org/, {status: 200, body: AN_SEA_2P});
    clock.advance(1000);
    const rRecovered = await client.resolve(args);
    eq(rRecovered.status, 'ok');
    eq(rRecovered.aqi.aqi, 42);
    eq(calls.length, 1);

    // OpenAQ OQ-429 uses x-ratelimit-reset: 120 s.
    client.invalidate();
    reset();
    route(/api\.openaq\.org/, OQ_429);
    const oqArgs = {
        providerId: 'openaq',
        latitude: LOCATIONS.berlin.lat,
        longitude: LOCATIONS.berlin.lon,
        getKey: keyOk(OPENAQ_KEY),
    };
    eq((await client.resolve(oqArgs)).status, 'rate-limited');
    eq(calls.length, 1);
    clock.advance(119 * 1000);
    eq((await client.resolve({...oqArgs, force: true})).status, 'rate-limited');
    eq(calls.length, 1);
    clock.advance(1000);
    eq((await client.resolve(oqArgs)).status, 'rate-limited');
    eq(calls.length, 2);

    // HTTP-date Retry-After and Unix-epoch x-ratelimit-reset are both parsed accurately.
    client.invalidate();
    reset();
    clock.set(PINNED_NOW_MS);
    const httpDate = new Date(PINNED_NOW_MS + 300 * 1000).toUTCString();
    route(/www\.airnowapi\.org/, {status: 429, headers: {'Retry-After': httpDate}});
    eq((await client.resolve(args)).status, 'rate-limited');
    eq(calls.length, 1);
    clock.advance(299 * 1000);
    eq((await client.resolve({...args, force: true})).status, 'rate-limited');
    eq(calls.length, 1);
    clock.advance(1000);
    eq((await client.resolve(args)).status, 'rate-limited');
    eq(calls.length, 2);

    client.invalidate();
    reset();
    clock.set(PINNED_NOW_MS);
    const epochReset = String(Math.floor(PINNED_NOW_MS / 1000) + 180);
    route(/api\.openaq\.org/, {status: 429, headers: {'x-ratelimit-reset': epochReset}});
    eq((await client.resolve(oqArgs)).status, 'rate-limited');
    eq(calls.length, 1);
    clock.advance(179 * 1000);
    eq((await client.resolve({...oqArgs, force: true})).status, 'rate-limited');
    eq(calls.length, 1);
    clock.advance(1000);
    eq((await client.resolve(oqArgs)).status, 'rate-limited');
    eq(calls.length, 2);

    // Warm 429 retains < 3 h observation, then drops to rate-limited/null at 3 h.
    client.invalidate();
    reset();
    clock.set(PINNED_NOW_MS);
    route(/www\.airnowapi\.org/, {status: 200, body: AN_SEA_2P});
    const warmOk = await client.resolve(args);
    eq(warmOk.status, 'ok');
    const obsMs = warmOk.aqi.observedEpochMs;

    reset();
    route(/www\.airnowapi\.org/, {status: 429, headers: {'Retry-After': '3600'}});
    clock.set(obsMs + 2 * HOUR_MS + 40 * MIN_MS);
    const rWarm429 = await client.resolve(args);
    eq(rWarm429.status, 'retained');
    eq(rWarm429.aqi.aqi, 42);
    clock.set(obsMs + AQI_STALE_MS);
    const rWarm429Expired = await client.resolve(args);
    eq(rWarm429Expired.status, 'rate-limited');
    eq(rWarm429Expired.aqi, null);

    client.destroy();
});

await testAsync('(6d) failure modes: [] and OQ-EMPTY negative cache, plus 31 h old reading', async () => {
    const clock = makeClock();
    const client = new AqiClient({now: clock.now});

    // AirNow [] outside NA box -> negative cache for 30 min.
    route(/www\.airnowapi\.org/, {status: 200, body: AN_EMPTY});
    const berlinAn = {
        providerId: 'airnow',
        latitude: LOCATIONS.berlin.lat,
        longitude: LOCATIONS.berlin.lon,
        getKey: keyOk(AIRNOW_KEY),
    };
    const rAnEmpty = await client.resolve(berlinAn);
    eq(rAnEmpty.status, 'no-coverage');
    eq(rAnEmpty.aqi, null);
    eq(calls.length, 1);

    clock.advance(20 * MIN_MS);
    const rAnCached = await client.resolve(berlinAn);
    eq(rAnCached.status, 'no-coverage');
    eq(calls.length, 1, 'negative cache must hold for 30 min: ');

    clock.advance(10 * MIN_MS);
    await client.resolve(berlinAn);
    eq(calls.length, 2);

    // OpenAQ OQ-EMPTY -> negative cache for 30 min.
    client.invalidate();
    reset();
    route(/api\.openaq\.org/, {status: 200, body: OQ_EMPTY});
    const berlinOq = {
        providerId: 'openaq',
        latitude: LOCATIONS.berlin.lat,
        longitude: LOCATIONS.berlin.lon,
        getKey: keyOk(OPENAQ_KEY),
    };
    eq((await client.resolve(berlinOq)).status, 'no-coverage');
    eq(calls.length, 1);
    clock.advance(29 * MIN_MS);
    eq((await client.resolve(berlinOq)).status, 'no-coverage');
    eq(calls.length, 1);
    clock.advance(1 * MIN_MS);
    eq((await client.resolve(berlinOq)).status, 'no-coverage');
    eq(calls.length, 2);

    // AirNow 31 h old reading (AN-OLD-31H) -> no-coverage and negative cache.
    client.invalidate();
    reset();
    clock.set(PINNED_NOW_MS);
    route(/www\.airnowapi\.org/, {status: 200, body: AN_OLD_31H});
    const seattleAn = {
        providerId: 'airnow',
        latitude: LOCATIONS.seattle.lat,
        longitude: LOCATIONS.seattle.lon,
        getKey: keyOk(AIRNOW_KEY),
    };
    const rOld = await client.resolve(seattleAn);
    eq(rOld.status, 'no-coverage');
    eq(rOld.aqi, null);
    eq(calls.length, 1);
    clock.advance(10 * MIN_MS);
    eq((await client.resolve(seattleAn)).status, 'no-coverage');
    eq(calls.length, 1);

    client.destroy();
});

await testAsync('(6e) failure modes: hung request (timeoutSec 1) and HTTP 500 retain < 3 h then return null', async () => {
    // AN_SEA_2P observed at 2026-11-27T21:00:00Z; PINNED_NOW_MS is 22:00:00Z (1 h old).
    const clock = makeClock(PINNED_NOW_MS);
    const client = new AqiClient({now: clock.now, timeoutSec: 1});
    const args = {
        providerId: 'airnow',
        latitude: LOCATIONS.seattle.lat,
        longitude: LOCATIONS.seattle.lon,
        getKey: keyOk(AIRNOW_KEY),
    };

    // Cold HTTP 500 -> error, null; throttled 30 min, bypassed by force after 5 min.
    route(/www\.airnowapi\.org/, {status: 500, body: `Internal Server Error API_KEY=${AIRNOW_KEY}`});
    const rCold500 = await client.resolve(args);
    eq(rCold500.status, 'error');
    eq(rCold500.aqi, null);
    eq(calls.length, 1);
    assertCleanValue(rCold500, 'cold 500');

    clock.advance(4 * MIN_MS + 59 * 1000);
    eq((await client.resolve({...args, force: true})).status, 'error');
    eq(calls.length, 1, 'force inside 5 min after error must not retry: ');
    clock.advance(1000);
    eq((await client.resolve({...args, force: true})).status, 'error');
    eq(calls.length, 2, 'force at 5 min after error must retry: ');

    // Cold hung request -> timeout -> error, null.
    client.invalidate();
    reset();
    route(/www\.airnowapi\.org/, {hang: true});
    const rColdHang = await client.resolve(args);
    eq(rColdHang.status, 'error');
    eq(rColdHang.aqi, null);
    assertNoActiveTimeoutSources('after cold timeout');

    // Warm up with a fresh reading (age = 1 h at PINNED_NOW_MS).
    client.invalidate();
    reset();
    route(/www\.airnowapi\.org/, {status: 200, body: AN_SEA_2P});
    const rWarm = await client.resolve(args);
    eq(rWarm.status, 'ok');
    eq(rWarm.aqi.aqi, 42);
    const obsMs = rWarm.aqi.observedEpochMs;

    // At observation age 2 h (< 3 h), HTTP 500 returns retained last-good.
    reset();
    route(/www\.airnowapi\.org/, {status: 500, body: 'server error'});
    clock.set(obsMs + 2 * HOUR_MS);
    const rRet500 = await client.resolve(args);
    eq(rRet500.status, 'retained');
    ok(rRet500.aqi !== null);
    eq(rRet500.aqi.aqi, 42);

    // At observation age 2 h 30 m (< 3 h), hung request (timeoutSec 1) also returns retained.
    reset();
    route(/www\.airnowapi\.org/, {hang: true});
    clock.set(obsMs + 2 * HOUR_MS + 35 * MIN_MS);
    const rRetHang = await client.resolve(args);
    eq(rRetHang.status, 'retained');
    ok(rRetHang.aqi !== null);
    eq(rRetHang.aqi.aqi, 42);
    assertNoActiveTimeoutSources('after warm timeout');

    // At observation age 3 h (still within 30 min error throttle): retained expires -> error, null.
    clock.set(obsMs + AQI_STALE_MS);
    const rExpiredThrottled = await client.resolve(args);
    eq(rExpiredThrottled.status, 'error');
    eq(rExpiredThrottled.aqi, null);

    // After 30 min throttle, a fresh 500 also returns error, null.
    reset();
    route(/www\.airnowapi\.org/, {status: 500, body: 'still down'});
    clock.set(obsMs + AQI_STALE_MS + 31 * MIN_MS);
    const rExpiredFetch = await client.resolve(args);
    eq(rExpiredFetch.status, 'error');
    eq(rExpiredFetch.aqi, null);

    client.destroy();
});

/* -- (7) Bucket change drops cache but keeps 429 back-off -------------- */

await testAsync('(7) bucket change drops cache and last-good but keeps per-provider 429 back-off', async () => {
    const clock = makeClock();
    const client = new AqiClient({now: clock.now});

    // Fetch Seattle -> cached.
    route(/www\.airnowapi\.org/, {status: 200, body: AN_SEA_2P});
    const rSea = await client.resolve({
        providerId: 'airnow',
        latitude: LOCATIONS.seattle.lat,
        longitude: LOCATIONS.seattle.lon,
        getKey: keyByProvider(),
    });
    eq(rSea.status, 'ok');
    eq(calls.length, 1);

    // Move to Washington DC inside 30 min -> bucket changes -> drops cache -> fetches immediately.
    const rDc = await client.resolve({
        providerId: 'airnow',
        latitude: LOCATIONS.washington_dc.lat,
        longitude: LOCATIONS.washington_dc.lon,
        getKey: keyByProvider(),
    });
    eq(rDc.status, 'ok');
    eq(calls.length, 2);

    // Hit 429 on Washington DC after 31 min (retains DC's < 3 h reading).
    reset();
    route(/www\.airnowapi\.org/, {status: 429, headers: {'Retry-After': '900'}, body: 'rate limit'});
    clock.advance(31 * MIN_MS);
    const rDc429 = await client.resolve({
        providerId: 'airnow',
        latitude: LOCATIONS.washington_dc.lat,
        longitude: LOCATIONS.washington_dc.lon,
        getKey: keyByProvider(),
    });
    eq(rDc429.status, 'retained');
    eq(calls.length, 1);

    // Now change bucket back to Seattle during the 429 back-off:
    // last-good is dropped, 429 back-off SURVIVES -> zero requests, rate-limited with null aqi.
    const rSeaDuring429 = await client.resolve({
        providerId: 'airnow',
        latitude: LOCATIONS.seattle.lat,
        longitude: LOCATIONS.seattle.lon,
        getKey: keyByProvider(),
        force: true,
    });
    eq(rSeaDuring429.status, 'rate-limited');
    eq(rSeaDuring429.aqi, null);
    eq(calls.length, 1, 'bucket change must keep 429 back-off: ');

    // Switching to another provider (openaq) does NOT inherit AirNow's 429 back-off.
    route(/api\.openaq\.org\/v3\/locations\?/, {status: 200, body: OQ_LOC_BERLIN});
    route(/api\.openaq\.org\/v3\/locations\/1004\/latest/, {status: 200, body: OQ_LATEST_1004});
    const rOpenAq = await client.resolve({
        providerId: 'openaq',
        latitude: LOCATIONS.berlin.lat,
        longitude: LOCATIONS.berlin.lon,
        getKey: keyByProvider(),
    });
    eq(rOpenAq.status, 'ok');
    eq(rOpenAq.aqi.providerId, 'openaq');

    client.destroy();
});

/* -- (8) invalidate() clears pause, back-off, and caches --------------- */

await testAsync('(8) invalidate() clears auth pause, 429 back-off, and caches', async () => {
    const clock = makeClock();
    const client = new AqiClient({now: clock.now});
    const args = {
        providerId: 'airnow',
        latitude: LOCATIONS.seattle.lat,
        longitude: LOCATIONS.seattle.lon,
        getKey: keyOk(AIRNOW_KEY),
    };

    route(/www\.airnowapi\.org/, {status: 401, body: 'invalid key'});
    eq((await client.resolve(args)).status, 'auth-failed');
    eq(calls.length, 1);
    eq((await client.resolve(args)).status, 'auth-failed');
    eq(calls.length, 1);

    // invalidate() clears the pause and allows an immediate retry.
    client.invalidate();
    reset();
    route(/www\.airnowapi\.org/, {status: 200, body: AN_SEA_2P});
    const rAfter = await client.resolve(args);
    eq(rAfter.status, 'ok');
    eq(rAfter.aqi.aqi, 42);
    eq(calls.length, 1);

    // invalidate() also clears 429 back-off.
    client.invalidate();
    reset();
    route(/www\.airnowapi\.org/, {status: 429, headers: {'Retry-After': '1800'}});
    eq((await client.resolve(args)).status, 'rate-limited');
    eq(calls.length, 1);
    client.invalidate();
    reset();
    route(/www\.airnowapi\.org/, {status: 200, body: AN_SEA_2P});
    eq((await client.resolve(args)).status, 'ok');
    eq(calls.length, 1);

    client.destroy();
});

/* -- (9) destroy() during hung request leaves no source & supersedes --- */

await testAsync('(9) destroy() during a hung request removes GLib source and supersedes late result', async () => {
    route(/www\.airnowapi\.org/, {hang: true});
    const clock = makeClock();
    const client = new AqiClient({now: clock.now, timeoutSec: 60});

    const pending = client.resolve({
        providerId: 'airnow',
        latitude: LOCATIONS.seattle.lat,
        longitude: LOCATIONS.seattle.lon,
        getKey: keyOk(AIRNOW_KEY),
    });

    // Wait briefly so getKey resolves and the HTTP request + deadline timer are active.
    await delayMs(15);
    eq(calls.length, 1);
    eq(createdTimeoutIds.length, 1);
    const activeId = createdTimeoutIds[0];
    ok(GLib.MainContext.default().find_source_by_id(activeId) !== null,
        'deadline source should be active while request hangs');

    // Destroy inline: must remove GLib source immediately and cancel in-flight fetch.
    client.destroy();
    eq(GLib.MainContext.default().find_source_by_id(activeId), null,
        'destroy() must synchronously remove the deadline GLib source');

    const res = await pending;
    eq(res.status, 'superseded');
    eq(res.aqi, null);

    // Late getKey resolution after destroy() is also superseded without issuing HTTP.
    reset();
    let resolveKey;
    const client2 = new AqiClient({now: clock.now, timeoutSec: 60});
    const pendingKey = client2.resolve({
        providerId: 'airnow',
        latitude: LOCATIONS.seattle.lat,
        longitude: LOCATIONS.seattle.lon,
        getKey: () => new Promise(r => {
            resolveKey = r;
        }),
    });
    client2.destroy();
    resolveKey({status: 'ok', key: AIRNOW_KEY});
    const lateRes = await pendingKey;
    eq(lateRes.status, 'superseded');
    eq(lateRes.aqi, null);
    eq(calls.length, 0);

    // Concurrent resolve() supersedes an earlier slow fetch.
    reset();
    let reqCount = 0;
    route(/www\.airnowapi\.org/, () => {
        reqCount++;
        return reqCount === 1
            ? {status: 200, body: AN_STALE_5H, delayMs: 80}
            : {status: 200, body: AN_SEA_2P, delayMs: 5};
    });
    const client3 = new AqiClient({now: clock.now, timeoutSec: 10});
    const firstP = client3.resolve({
        providerId: 'airnow',
        latitude: LOCATIONS.seattle.lat,
        longitude: LOCATIONS.seattle.lon,
        getKey: keyOk(AIRNOW_KEY),
    });
    await delayMs(10);
    const secondP = client3.resolve({
        providerId: 'airnow',
        latitude: LOCATIONS.washington_dc.lat,
        longitude: LOCATIONS.washington_dc.lon,
        getKey: keyOk(AIRNOW_KEY),
    });
    const [firstRes, secondRes] = await Promise.all([firstP, secondP]);
    eq(firstRes.status, 'superseded');
    eq(firstRes.aqi, null);
    eq(secondRes.status, 'ok');
    eq(secondRes.aqi.isStale, false);
    client3.destroy();
});

/* -- (10) Redaction across every failure mode & direct adapter errors -- */

await testAsync('(10) redaction: zero canary keys or API_KEY=QA0 in returns, thrown errors, or logs', async () => {
    const airnowCases = [
        {label: 'an-401', reply: {status: 401, body: `Invalid API_KEY=${AIRNOW_KEY}`}, expectedKind: 'auth'},
        {label: 'an-403', reply: {status: 403, body: `Forbidden ${AIRNOW_KEY}`}, expectedKind: 'auth'},
        {label: 'an-429', reply: {status: 429, headers: {'Retry-After': '60'}, body: `Limit ${AIRNOW_KEY}`}, expectedKind: 'rate-limit'},
        {label: 'an-500', reply: {status: 500, body: `Server ${AIRNOW_KEY}`}, expectedKind: 'http'},
        {label: 'an-xml-err', reply: {status: 200, body: `<WebServiceError><Message>Invalid API key ${AIRNOW_KEY}</Message></WebServiceError>`}, expectedKind: 'auth'},
        {label: 'an-json-auth', reply: {status: 200, body: JSON.stringify({WebServiceError: [{Message: `API key is not active (${AIRNOW_KEY})`}]})}, expectedKind: 'auth'},
        {label: 'an-bad-json', reply: {status: 200, body: `<html>error API_KEY=${AIRNOW_KEY}</html>`}, expectedKind: 'parse'},
        {label: 'an-transport', reply: {error: `Connection reset on https://www.airnowapi.org/?API_KEY=${AIRNOW_KEY}`}, expectedKind: 'network'},
        {label: 'an-empty', reply: {status: 200, body: AN_EMPTY}, expectedKind: 'no-coverage'},
        {label: 'an-31h', reply: {status: 200, body: AN_OLD_31H}, expectedKind: 'no-coverage'},
    ];

    for (const c of airnowCases) {
        reset();
        route(/www\.airnowapi\.org/, c.reply);
        const err = await expectReject(fetchAirNow({
            latitude: LOCATIONS.berlin.lat,
            longitude: LOCATIONS.berlin.lon,
            key: AIRNOW_KEY,
            nowMs: PINNED_NOW_MS,
        }));
        ok(err instanceof AqiError, `${c.label}: expected AqiError`);
        eq(err.kind, c.expectedKind, `${c.label}: `);
        eq(err.message, `air quality: ${c.expectedKind}`);
        assertCleanText(err.message, `${c.label} err.message`);
        assertCleanText(String(err), `${c.label} String(err)`);
        assertCleanValue(err, `${c.label} JSON(err)`);

        const client = new AqiClient({now: () => PINNED_NOW_MS});
        const res = await client.resolve({
            providerId: 'airnow',
            latitude: LOCATIONS.berlin.lat,
            longitude: LOCATIONS.berlin.lon,
            getKey: keyOk(AIRNOW_KEY),
        });
        assertCleanValue(res, `${c.label} resolve result`);
        assertCleanValue(client, `${c.label} client state`);
        client.destroy();
    }

    const openaqCases = [
        {label: 'oq-401', reply: OQ_401, expectedKind: 'auth'},
        {label: 'oq-403', reply: {status: 403, body: {detail: `Forbidden ${OPENAQ_KEY}`}}, expectedKind: 'auth'},
        {label: 'oq-429', reply: OQ_429, expectedKind: 'rate-limit'},
        {label: 'oq-422', reply: OQ_422, expectedKind: 'http'},
        {label: 'oq-500', reply: {status: 500, body: `Boom X-API-Key=${OPENAQ_KEY}`}, expectedKind: 'http'},
        {label: 'oq-bad-json', reply: {status: 200, body: `not json ${OPENAQ_KEY}`}, expectedKind: 'parse'},
        {label: 'oq-transport', reply: {error: `TLS failed with ${OPENAQ_KEY}`}, expectedKind: 'network'},
        {label: 'oq-empty', reply: {status: 200, body: OQ_EMPTY}, expectedKind: 'no-coverage'},
    ];

    for (const c of openaqCases) {
        reset();
        route(/api\.openaq\.org/, c.reply);
        const err = await expectReject(fetchOpenAq({
            latitude: LOCATIONS.berlin.lat,
            longitude: LOCATIONS.berlin.lon,
            key: OPENAQ_KEY,
            nowMs: PINNED_NOW_MS,
        }));
        ok(err instanceof AqiError, `${c.label}: expected AqiError`);
        eq(err.kind, c.expectedKind, `${c.label}: `);
        eq(err.message, `air quality: ${c.expectedKind}`);
        assertCleanText(err.message, `${c.label} err.message`);
        assertCleanText(String(err), `${c.label} String(err)`);
        assertCleanValue(err, `${c.label} JSON(err)`);

        const client = new AqiClient({now: () => PINNED_NOW_MS});
        const res = await client.resolve({
            providerId: 'openaq',
            latitude: LOCATIONS.berlin.lat,
            longitude: LOCATIONS.berlin.lon,
            getKey: keyOk(OPENAQ_KEY),
        });
        assertCleanValue(res, `${c.label} resolve result`);
        assertCleanValue(client, `${c.label} client state`);
        client.destroy();
    }

    // Cancelled Gio.Cancellable maps to AqiError('cancelled') with clean message.
    reset();
    route(/www\.airnowapi\.org/, {status: 200, body: AN_SEA_2P});
    const preCancel = new Gio.Cancellable();
    preCancel.cancel();
    const cancelErr = await expectReject(fetchAirNow({
        latitude: LOCATIONS.seattle.lat,
        longitude: LOCATIONS.seattle.lon,
        key: AIRNOW_KEY,
        nowMs: PINNED_NOW_MS,
        cancellable: preCancel,
    }));
    eq(cancelErr.kind, 'cancelled');
    eq(cancelErr.message, 'air quality: cancelled');
    assertCleanText(cancelErr.message, 'cancelled err.message');

    // No logs should be emitted by aqi-client.js at all.
    eq(capturedLogs.length, 0, `aqi-client must not emit logs, got ${JSON.stringify(capturedLogs)}: `);
});

/* -- (11) validateAqiKey outcomes and coverage probes ------------------ */

await testAsync('(11) validateAqiKey covers 200, 401, 403, 429, hung, AN-XML-ERR, and coverage ok/none/unknown', async () => {
    // AirNow 200 without coords -> valid, unknown.
    route(/www\.airnowapi\.org/, {status: 200, body: AN_SEA_2P});
    const anNoCoords = await validateAqiKey('airnow', AIRNOW_KEY, {nowMs: PINNED_NOW_MS});
    eq(anNoCoords.outcome, 'valid');
    eq(anNoCoords.coverage, 'unknown');
    eq(calls.length, 1);
    ok(calls[0].url.includes('latitude=38.8951') && calls[0].url.includes('longitude=-77.0364'));
    ok(calls[0].url.includes('distance=25'));

    // AirNow 200 with coords and coverage -> valid, ok (2 requests).
    reset();
    route(/www\.airnowapi\.org/, {status: 200, body: AN_SEA_2P});
    const anCovOk = await validateAqiKey('airnow', AIRNOW_KEY, {
        coords: {latitude: LOCATIONS.seattle.lat, longitude: LOCATIONS.seattle.lon},
        nowMs: PINNED_NOW_MS,
    });
    eq(anCovOk.outcome, 'valid');
    eq(anCovOk.coverage, 'ok');
    eq(calls.length, 2);
    ok(calls[1].url.includes('latitude=47.6062') && calls[1].url.includes('longitude=-122.3321'));

    // AirNow 200 with coords returning [] at given coords -> valid, none (2 requests).
    reset();
    route(call => call.url.includes('latitude=38.8951'), {status: 200, body: AN_SEA_2P});
    route(call => call.url.includes('latitude=52.5200'), {status: 200, body: AN_EMPTY});
    const anCovNone = await validateAqiKey('airnow', AIRNOW_KEY, {
        coords: {latitude: LOCATIONS.berlin.lat, longitude: LOCATIONS.berlin.lon},
        nowMs: PINNED_NOW_MS,
    });
    eq(anCovNone.outcome, 'valid');
    eq(anCovNone.coverage, 'none');
    eq(calls.length, 2);

    // AirNow 401, 403, 429, AN-XML-ERR.
    for (const [label, reply, expectedOutcome] of [
        ['an-401', {status: 401, body: 'Unauthorized'}, 'invalid'],
        ['an-403', {status: 403, body: 'Forbidden'}, 'invalid'],
        ['an-429', {status: 429, headers: {'Retry-After': '60'}}, 'rate-limited'],
        ['an-xml', {status: 200, body: AN_XML_ERR}, 'invalid'],
    ]) {
        reset();
        route(/www\.airnowapi\.org/, reply);
        const res = await validateAqiKey('airnow', AIRNOW_KEY, {
            coords: {latitude: LOCATIONS.seattle.lat, longitude: LOCATIONS.seattle.lon},
            nowMs: PINNED_NOW_MS,
        });
        eq(res.outcome, expectedOutcome, `${label} outcome: `);
        eq(res.coverage, 'unknown', `${label} coverage: `);
        eq(calls.length, 1, `${label} must not probe coverage after failure: `);
        assertCleanValue(res, label);
    }

    // AirNow hung request (via timeoutSec: 1) -> network, unknown, zero leaked sources.
    reset();
    route(/www\.airnowapi\.org/, {hang: true});
    const anHung = await validateAqiKey('airnow', AIRNOW_KEY, {timeoutSec: 1, nowMs: PINNED_NOW_MS});
    eq(anHung.outcome, 'network');
    eq(anHung.coverage, 'unknown');
    assertNoActiveTimeoutSources('validateAqiKey hung');

    // OpenAQ 200 without coords -> valid, unknown (limit=1 + X-API-Key).
    reset();
    route(/api\.openaq\.org\/v3\/locations\?limit=1/, {status: 200, body: {results: []}});
    const oqNoCoords = await validateAqiKey('openaq', OPENAQ_KEY, {nowMs: PINNED_NOW_MS});
    eq(oqNoCoords.outcome, 'valid');
    eq(oqNoCoords.coverage, 'unknown');
    eq(calls.length, 1);
    eq(calls[0].url, 'https://api.openaq.org/v3/locations?limit=1');
    eq(calls[0].headers['x-api-key'], OPENAQ_KEY);

    // OpenAQ 200 with coords -> coverage ok vs none.
    reset();
    route(/api\.openaq\.org\/v3\/locations\?limit=1/, {status: 200, body: {results: []}});
    route(/api\.openaq\.org\/v3\/locations\?coordinates=/, {status: 200, body: OQ_LOC_BERLIN});
    const oqCovOk = await validateAqiKey('openaq', OPENAQ_KEY, {
        coords: {latitude: LOCATIONS.berlin.lat, longitude: LOCATIONS.berlin.lon},
        nowMs: PINNED_NOW_MS,
    });
    eq(oqCovOk.outcome, 'valid');
    eq(oqCovOk.coverage, 'ok');
    eq(calls.length, 2);

    reset();
    route(/api\.openaq\.org\/v3\/locations\?limit=1/, {status: 200, body: {results: []}});
    route(/api\.openaq\.org\/v3\/locations\?coordinates=/, {status: 200, body: OQ_EMPTY});
    const oqCovNone = await validateAqiKey('openaq', OPENAQ_KEY, {
        coords: {latitude: LOCATIONS.sydney.lat, longitude: LOCATIONS.sydney.lon},
        nowMs: PINNED_NOW_MS,
    });
    eq(oqCovNone.outcome, 'valid');
    eq(oqCovNone.coverage, 'none');
    eq(calls.length, 2);

    // OpenAQ 401, 403, 429, and cancelled hung request.
    for (const [label, reply, expectedOutcome] of [
        ['oq-401', OQ_401, 'invalid'],
        ['oq-403', {status: 403, body: {detail: 'Forbidden'}}, 'invalid'],
        ['oq-429', OQ_429, 'rate-limited'],
    ]) {
        reset();
        route(/api\.openaq\.org/, reply);
        const res = await validateAqiKey('openaq', OPENAQ_KEY, {nowMs: PINNED_NOW_MS});
        eq(res.outcome, expectedOutcome, `${label} outcome: `);
        eq(res.coverage, 'unknown', `${label} coverage: `);
    }

    // Coverage probe 500 after 200 validation still reports outcome valid with coverage unknown.
    reset();
    route(/api\.openaq\.org\/v3\/locations\?limit=1/, {status: 200, body: {results: []}});
    route(/api\.openaq\.org\/v3\/locations\?coordinates=/, {status: 500, body: 'temporary error'});
    const oqCovErr = await validateAqiKey('openaq', OPENAQ_KEY, {
        coords: {latitude: LOCATIONS.berlin.lat, longitude: LOCATIONS.berlin.lon},
        nowMs: PINNED_NOW_MS,
    });
    eq(oqCovErr.outcome, 'valid');
    eq(oqCovErr.coverage, 'unknown');

    // Empty / whitespace key is rejected locally with zero requests.
    reset();
    const emptyKey = await validateAqiKey('airnow', '   ');
    eq(emptyKey.outcome, 'invalid');
    eq(emptyKey.coverage, 'unknown');
    eq(calls.length, 0);

    reset();
    route(/api\.openaq\.org/, {hang: true});
    const cancellable = new Gio.Cancellable();
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 15, () => {
        cancellable.cancel();
        return GLib.SOURCE_REMOVE;
    });
    const oqCancelled = await validateAqiKey('openaq', OPENAQ_KEY, {
        cancellable,
        timeoutSec: 60,
        nowMs: PINNED_NOW_MS,
    });
    eq(oqCancelled.outcome, 'network');
    eq(oqCancelled.coverage, 'unknown');
    assertNoActiveTimeoutSources('validateAqiKey cancelled');
});

await testAsync('(11b) B-4 validateAqiKey AirNow applies 50-mile fallback inside NA box and skips it outside', async () => {
    // Rural Montana: DC validation 200, Montana d=25 returns [], Montana d=50 returns AN_SEA_2P -> coverage ok.
    route(call => call.url.includes('latitude=38.8951'), {status: 200, body: AN_SEA_2P});
    route(call => call.url.includes('latitude=47.0527') && call.url.includes('distance=25'),
        {status: 200, body: AN_EMPTY});
    route(call => call.url.includes('latitude=47.0527') && call.url.includes('distance=50'),
        {status: 200, body: AN_SEA_2P});
    const ruralOk = await validateAqiKey('airnow', AIRNOW_KEY, {
        coords: {latitude: LOCATIONS.rural_montana.lat, longitude: LOCATIONS.rural_montana.lon},
        nowMs: PINNED_NOW_MS,
    });
    eq(ruralOk.outcome, 'valid');
    eq(ruralOk.coverage, 'ok', 'rural Montana 50-mile fallback must report coverage ok: ');
    eq(calls.length, 3);
    ok(calls[1].url.includes('distance=25'));
    ok(calls[2].url.includes('distance=50'));

    // Rural Montana where both 25 mi and 50 mi return [] -> 3 requests, coverage none.
    reset();
    route(call => call.url.includes('latitude=38.8951'), {status: 200, body: AN_SEA_2P});
    route(call => call.url.includes('latitude=47.0527'), {status: 200, body: AN_EMPTY});
    const ruralNone = await validateAqiKey('airnow', AIRNOW_KEY, {
        coords: {latitude: LOCATIONS.rural_montana.lat, longitude: LOCATIONS.rural_montana.lon},
        nowMs: PINNED_NOW_MS,
    });
    eq(ruralNone.outcome, 'valid');
    eq(ruralNone.coverage, 'none');
    eq(calls.length, 3);
    ok(calls[1].url.includes('distance=25'));
    ok(calls[2].url.includes('distance=50'));

    // Rural Montana where 25 mi returns non-empty all-missing (-1) -> no 50 mi retry, coverage none.
    reset();
    route(call => call.url.includes('latitude=38.8951'), {status: 200, body: AN_SEA_2P});
    route(call => call.url.includes('latitude=47.0527'), {status: 200, body: AN_ALL_MISSING});
    const ruralMissing = await validateAqiKey('airnow', AIRNOW_KEY, {
        coords: {latitude: LOCATIONS.rural_montana.lat, longitude: LOCATIONS.rural_montana.lon},
        nowMs: PINNED_NOW_MS,
    });
    eq(ruralMissing.outcome, 'valid');
    eq(ruralMissing.coverage, 'none');
    eq(calls.length, 2);

    // Outside NA box (Tokyo): single coverage probe at distance=25, no 50 mi retry -> coverage none.
    reset();
    route(call => call.url.includes('latitude=38.8951'), {status: 200, body: AN_SEA_2P});
    route(call => call.url.includes('latitude=35.6762'), {status: 200, body: AN_EMPTY});
    const tokyoNone = await validateAqiKey('airnow', AIRNOW_KEY, {
        coords: {latitude: 35.6762, longitude: 139.6503},
        nowMs: PINNED_NOW_MS,
    });
    eq(tokyoNone.outcome, 'valid');
    eq(tokyoNone.coverage, 'none');
    eq(calls.length, 2);
    ok(calls[1].url.includes('distance=25'));

    // Rural Montana where 50 mi fallback returns HTTP 500 -> outcome valid, coverage unknown.
    reset();
    route(call => call.url.includes('latitude=38.8951'), {status: 200, body: AN_SEA_2P});
    route(call => call.url.includes('latitude=47.0527') && call.url.includes('distance=25'),
        {status: 200, body: AN_EMPTY});
    route(call => call.url.includes('latitude=47.0527') && call.url.includes('distance=50'),
        {status: 500, body: 'temporary error'});
    const ruralErr = await validateAqiKey('airnow', AIRNOW_KEY, {
        coords: {latitude: LOCATIONS.rural_montana.lat, longitude: LOCATIONS.rural_montana.lon},
        nowMs: PINNED_NOW_MS,
    });
    eq(ruralErr.outcome, 'valid');
    eq(ruralErr.coverage, 'unknown');
    eq(calls.length, 3);
});

await testAsync('(11c) B-3 coordinate bucket change supersedes an in-flight request even under 429/auth pause', async () => {
    const clock = makeClock();
    const client = new AqiClient({now: clock.now, timeoutSec: 10});

    // Trigger 429 first on Seattle, wait for retry window, then start a slow Seattle fetch
    // while switching coordinates to Tokyo mid-flight.
    route(call => call.url.includes('latitude=47.6062'), {status: 200, body: AN_SEA_2P, delayMs: 60});
    route(call => call.url.includes('latitude=35.6762'), {status: 200, body: AN_EMPTY, delayMs: 5});

    const pSea = client.resolve({
        providerId: 'airnow',
        latitude: LOCATIONS.seattle.lat,
        longitude: LOCATIONS.seattle.lon,
        getKey: keyOk(AIRNOW_KEY),
    });
    await delayMs(10);
    const pTokyo = client.resolve({
        providerId: 'airnow',
        latitude: 35.6762,
        longitude: 139.6503,
        getKey: keyOk(AIRNOW_KEY),
    });
    const [rSea, rTokyo] = await Promise.all([pSea, pTokyo]);
    eq(rSea.status, 'superseded', 'in-flight old city must be superseded on bucket change: ');
    eq(rSea.aqi, null);
    eq(rTokyo.status, 'no-coverage');
    eq(rTokyo.aqi, null);
    client.destroy();
});

/* -- Source hygiene lock on aqi-client.js ------------------------------ */

test('aqi-client.js source enforces shell-free, secret-safe, non-sync invariants', () => {
    const clientFile = Gio.File.new_for_uri(import.meta.url)
        .get_parent().get_parent().get_child('aqi-client.js');
    const [loaded, bytes] = clientFile.load_contents(null);
    ok(loaded, 'could not read aqi-client.js');
    const src = new TextDecoder().decode(bytes);

    for (const banned of [
        'gi://St', 'gi://Clutter', 'gi://Gtk', 'gi://Gdk', 'gi://Adw', 'gi://Shell',
        'gi://Secret', 'password_lookup', 'password_store', 'password_clear',
        'SearchFlags.UNLOCK', 'Secret.Service', '_sync(', 'logError',
    ])
        ok(!src.includes(banned), `aqi-client.js must not contain ${banned}`);

    ok(!/this\._?key\s*=/.test(src), 'aqi-client.js must never assign the API key to this');
    ok(/destroy\(\)\s*\{[\s\S]*?GLib\.source_remove\(/.test(src),
        'AqiClient.destroy() must remove its deadline source inline');
    ok(/destroy\(\)\s*\{[\s\S]*?\.cancel\(\)/.test(src),
        'AqiClient.destroy() must cancel its cancellable inline');
});

/* -- (13) Security review F-1 / F-2 / F-4 locks -------------------------- */

await testAsync('(13a) F-1: a keyring key with a line break or space is never sent and never logged', async () => {
    const malformed = [];
    for (const key of [AIRNOW_KEY, OPENAQ_KEY]) {
        const head = key.slice(0, 20);
        const tail = key.slice(20);
        for (const sep of ['\n', '\r\n', ' ', '\t', '\0'])
            malformed.push({head, tail, key: `${head}${sep}${tail}`});
    }
    malformed.push({head: 'x', tail: 'x', key: 'k'.repeat(257)});
    malformed.push({head: 'QA0\u00e9', tail: 'QA0\u00e9', key: 'QA0\u00e9KEY'});

    installLogCapture();
    try {
        for (const {head, tail, key} of malformed) {
            for (const providerId of ['airnow', 'openaq']) {
                const label = `${providerId} ${JSON.stringify(key).slice(0, 40)}`;
                const client = new AqiClient({now: makeClock().now});
                const r = await client.resolve({
                    providerId,
                    latitude: LOCATIONS.berlin.lat,
                    longitude: LOCATIONS.berlin.lon,
                    getKey: keyOk(key),
                });
                eq(r.status, 'no-key', `${label} resolve:`);
                client.destroy();

                const v = await validateAqiKey(providerId, key);
                eq(v.outcome, 'invalid', `${label} validate:`);

                eq(calls.length, 0, `${label} request count:`);
                for (const [channel, line] of capturedLogs) {
                    ok(!line.includes(head) && !line.includes(tail),
                        `${label}: key half reached ${channel}: ${line}`);
                }
            }
        }
    } finally {
        restoreLogCapture();
    }
});

await testAsync('(13b) F-2: every AirNow and OpenAQ request, shell and Preferences, sets NO_REDIRECT', async () => {
    route(/www\.airnowapi\.org/, {status: 200, body: AN_SEA_2P});
    route(/api\.openaq\.org\/v3\/locations\?/, {status: 200, body: OQ_LOC_BERLIN});
    route(/api\.openaq\.org\/v3\/locations\/1004\/latest/, {status: 200, body: OQ_LATEST_1004});

    const client = new AqiClient({now: makeClock().now});
    eq((await client.resolve({
        providerId: 'airnow', latitude: LOCATIONS.seattle.lat, longitude: LOCATIONS.seattle.lon,
        getKey: keyByProvider(),
    })).status, 'ok');
    eq((await client.resolve({
        providerId: 'openaq', latitude: LOCATIONS.berlin.lat, longitude: LOCATIONS.berlin.lon,
        getKey: keyByProvider(),
    })).status, 'ok');
    client.destroy();
    await validateAqiKey('airnow', AIRNOW_KEY, {coords: LOCATIONS.seattle});
    await validateAqiKey('openaq', OPENAQ_KEY, {coords: LOCATIONS.berlin});

    ok(calls.length >= 7, `expected at least 7 requests, got ${calls.length}`);
    for (const call of calls) {
        ok(call.flags & Soup.MessageFlags.NO_REDIRECT,
            `NO_REDIRECT missing on ${call.url.replace(/API_KEY=[^&]*/, 'API_KEY=REDACTED')}`);
    }
});

await testAsync('(13c) F-4: a huge Retry-After or far-future x-ratelimit-reset backs off at most 6 h', async () => {
    for (const headers of [
        {'Retry-After': '900000000'},
        {'x-ratelimit-reset': String(Math.floor(PINNED_NOW_MS / 1000) + 365 * 24 * 3600)},
        {'Retry-After': new Date(PINNED_NOW_MS + 30 * 24 * HOUR_MS).toUTCString()},
    ]) {
        const label = JSON.stringify(headers);
        reset();
        const clock = makeClock();
        const client = new AqiClient({now: clock.now});
        const args = {
            providerId: 'airnow',
            latitude: LOCATIONS.seattle.lat,
            longitude: LOCATIONS.seattle.lon,
            getKey: keyOk(AIRNOW_KEY),
        };
        route(/www\.airnowapi\.org/, {status: 429, headers, body: 'slow down'});
        eq((await client.resolve(args)).status, 'rate-limited', `${label} first:`);
        eq(calls.length, 1);

        clock.advance(6 * HOUR_MS - 1000);
        eq((await client.resolve(args)).status, 'rate-limited', `${label} at 6h-1s:`);
        eq(calls.length, 1, `${label} still backed off just under 6 h:`);

        reset();
        route(/www\.airnowapi\.org/, {status: 200, body: AN_SEA_2P});
        clock.advance(1000);
        eq((await client.resolve(args)).status, 'ok', `${label} at 6h:`);
        eq(calls.length, 1, `${label} retried at the 6 h ceiling:`);
        client.destroy();
    }
});

/* -- (12) Steady-state budget: 12 resolves at 5 min spacing <= 3 reqs -- */

await testAsync('(12) steady-state budget: 12 resolves at 5 min spacing issue <= 3 requests for AirNow and OpenAQ', async () => {
    // AirNow
    route(/www\.airnowapi\.org/, {status: 200, body: AN_SEA_2P});
    const clockAn = makeClock();
    const clientAn = new AqiClient({now: clockAn.now});
    for (let i = 0; i < 12; i++) {
        const res = await clientAn.resolve({
            providerId: 'airnow',
            latitude: LOCATIONS.seattle.lat,
            longitude: LOCATIONS.seattle.lon,
            getKey: keyOk(AIRNOW_KEY),
        });
        eq(res.status, 'ok', `AirNow resolve #${i + 1}: `);
        clockAn.advance(5 * MIN_MS);
    }
    ok(calls.length <= 3, `AirNow 12 resolves at 5 min spacing issued ${calls.length} requests (limit 3)`);
    eq(calls.length, 2, 'AirNow expected 2 requests over 55 min: ');
    clientAn.destroy();

    // OpenAQ
    reset();
    route(/api\.openaq\.org\/v3\/locations\?/, {status: 200, body: OQ_LOC_BERLIN});
    route(/api\.openaq\.org\/v3\/locations\/1004\/latest/, {status: 200, body: OQ_LATEST_1004});
    const clockOq = makeClock();
    const clientOq = new AqiClient({now: clockOq.now});
    for (let i = 0; i < 12; i++) {
        const res = await clientOq.resolve({
            providerId: 'openaq',
            latitude: LOCATIONS.berlin.lat,
            longitude: LOCATIONS.berlin.lon,
            getKey: keyOk(OPENAQ_KEY),
        });
        eq(res.status, 'ok', `OpenAQ resolve #${i + 1}: `);
        clockOq.advance(5 * MIN_MS);
    }
    ok(calls.length <= 3, `OpenAQ 12 resolves at 5 min spacing issued ${calls.length} requests (limit 3)`);
    eq(calls.length, 3, 'OpenAQ expected 3 requests over 55 min (1 locations + 2 latest): ');
    clientOq.destroy();
});

report('aqi-client');
