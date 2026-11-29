/* tests/http.test.mjs -- unit locks for weather.js HTTP seam (getText,
 * HttpError, redactUrl) and aqi.js contract core redaction/errors, backed
 * by the in-process Soup mock.
 */
import { calls, route, reset } from './soup-mock.mjs';
import { file, test, eq, ok, report } from './harness.mjs';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup?version=3.0';
import { getText, HttpError, redactUrl } from '../weather.js';
import {
    AQI_PROVIDER_IDS, AQI_PROVIDERS, AQI_POLLUTANTS, AQI_CATEGORIES,
    AQI_STALE_MS, AQI_MAX_AGE_MS, aqiCategoryIndex, AqiError, redactSecrets,
} from '../aqi.js';

file('http');

const AIRNOW_CANARY = 'QA0AIRNOW0CANARY0KEY0c3f1a9e27b54';
const OPENAQ_CANARY = 'QA0OPENAQ0CANARY0KEY0e8d2b6f41a07';

async function testAsync(name, fn) {
    reset();
    let err = null;
    try {
        await fn();
    } catch (e) {
        err = e;
    } finally {
        reset();
    }
    test(name, () => {
        if (err)
            throw err;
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

/* -- plain getText(url) backward compatibility ------------------------- */

await testAsync('plain getText(url) resolves body with default options', async () => {
    route(/example\.test\/plain/, {status: 200, body: '{"ok":true}'});
    const text = await getText('https://example.test/plain?lat=47.6');
    eq(text, '{"ok":true}');
    eq(calls.length, 1);
    eq(calls[0].method, 'GET');
    eq(calls[0].timeout, 15);
    ok(calls[0].userAgent.includes('gnome-shell-weatherglass'));
});

await testAsync('plain getText(url) rejects with message HTTP 503 on 503', async () => {
    route(/example\.test\/down/, {status: 503, body: 'unavailable'});
    const err = await expectReject(getText('https://example.test/down'));
    ok(err instanceof Error, 'must be an Error');
    ok(err instanceof HttpError, 'must be an HttpError');
    eq(err.message, 'HTTP 503');
    eq(err.status, 503);
    eq(err.retryAfter, null);
    eq(err.rateLimitReset, null);
});

await testAsync('unrouted request rejects with soup-mock: unrouted request', async () => {
    const err = await expectReject(
        getText(`https://www.airnowapi.org/aq/?API_KEY=${AIRNOW_CANARY}`));
    ok(err.message.includes('soup-mock: unrouted request'),
        `unexpected error: ${err.message}`);
    ok(!err.message.includes(AIRNOW_CANARY), 'canary must not appear in unrouted error');
});

/* -- headers, timeout, HttpError metadata ------------------------------ */

await testAsync('request headers and custom timeout reach Soup.Session/Message', async () => {
    route(/api\.openaq\.org\/v3\/locations/, {status: 200, body: '{"results":[]}'});
    const text = await getText('https://api.openaq.org/v3/locations?limit=1', {
        headers: {
            'X-API-Key': OPENAQ_CANARY,
            'Accept': 'application/json',
        },
        timeout: 10,
    });
    eq(text, '{"results":[]}');
    eq(calls.length, 1);
    eq(calls[0].headers['x-api-key'], OPENAQ_CANARY);
    eq(calls[0].headers['accept'], 'application/json');
    eq(calls[0].timeout, 10);
});

await testAsync('HttpError carries status, retryAfter, and rateLimitReset headers', async () => {
    route(/api\.openaq\.org\/v3\/locations/, {
        status: 429,
        headers: {
            'Retry-After': '120',
            'x-ratelimit-reset': '1700000120',
        },
        body: 'Too Many Requests',
    });
    const err = await expectReject(getText('https://api.openaq.org/v3/locations?limit=1'));
    ok(err instanceof HttpError);
    eq(err.message, 'HTTP 429');
    eq(err.status, 429);
    eq(err.retryAfter, '120');
    eq(err.rateLimitReset, '1700000120');
});

await testAsync('HttpError reads response headers case-insensitively', async () => {
    route(/example\.test\/limit/, {
        status: 429,
        headers: {
            'retry-after': '45',
            'X-RateLimit-Reset': '900',
        },
    });
    const err = await expectReject(getText('https://example.test/limit'));
    eq(err.status, 429);
    eq(err.retryAfter, '45');
    eq(err.rateLimitReset, '900');
});

/* -- redaction: API_KEY=<canary> never leaks in any rejection ---------- */

test('redactUrl scrubs API_KEY query params while preserving the rest', () => {
    const raw = `https://www.airnowapi.org/aq/?format=application/json&API_KEY=${AIRNOW_CANARY}&distance=25`;
    const redacted = redactUrl(raw);
    ok(!redacted.includes(AIRNOW_CANARY), 'canary must be scrubbed');
    ok(redacted.includes('API_KEY=REDACTED'), 'must keep parameter marker');
    ok(redacted.includes('format=application/json') && redacted.includes('&distance=25'),
        'other parameters must remain intact');

    const firstParam = redactUrl(`https://www.airnowapi.org/aq/?api_key=${AIRNOW_CANARY}`);
    ok(!firstParam.includes(AIRNOW_CANARY) && firstParam.includes('?api_key=REDACTED'));
});

await testAsync('bad URL rejection scrubs API_KEY=<canary>', async () => {
    const badUrl = `not a valid url?API_KEY=${AIRNOW_CANARY}&distance=25`;
    const err = await expectReject(getText(badUrl));
    ok(err.message.startsWith('bad url: '), `expected bad url error, got: ${err.message}`);
    ok(!err.message.includes(AIRNOW_CANARY), 'canary leaked in bad url error');
    ok(err.message.includes('API_KEY=REDACTED'));
});

await testAsync('HTTP error rejection on API_KEY URL never leaks canary', async () => {
    const url = `https://www.airnowapi.org/aq/observation/?latitude=47.6062&API_KEY=${AIRNOW_CANARY}`;
    route(/www\.airnowapi\.org/, {status: 401, body: 'Unauthorized'});
    const err = await expectReject(getText(url));
    eq(err.message, 'HTTP 401');
    eq(err.status, 401);
    ok(!err.message.includes(AIRNOW_CANARY), 'canary leaked in HttpError');
});

await testAsync('transport error echoing API_KEY URL is scrubbed and keeps GLib.Error code', async () => {
    const url = `https://www.airnowapi.org/aq/?API_KEY=${AIRNOW_CANARY}&distance=25`;
    route(/www\.airnowapi\.org/, {
        error: `Failed to fetch ${url}: timed out`,
        ioCode: Gio.IOErrorEnum.TIMED_OUT,
    });
    const err = await expectReject(getText(url));
    ok(err instanceof GLib.Error, 'must stay a GLib.Error');
    ok(err.matches(Gio.io_error_quark(), Gio.IOErrorEnum.TIMED_OUT),
        'must preserve domain and code');
    ok(!err.message.includes(AIRNOW_CANARY), 'canary leaked in transport error');
    ok(err.message.includes('API_KEY=REDACTED'));
});

/* -- cancellable support ----------------------------------------------- */

await testAsync('pre-cancelled Gio.Cancellable rejects with CANCELLED', async () => {
    route(/example\.test\/slow/, {status: 200, body: 'never'});
    const cancellable = new Gio.Cancellable();
    cancellable.cancel();
    const err = await expectReject(getText('https://example.test/slow', {cancellable}));
    ok(err instanceof GLib.Error);
    ok(err.matches(Gio.io_error_quark(), Gio.IOErrorEnum.CANCELLED));
    eq(calls.length, 0);
});

await testAsync('cancelling a hung request settles with CANCELLED', async () => {
    route(/example\.test\/hang/, {hang: true});
    const cancellable = new Gio.Cancellable();
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 20, () => {
        cancellable.cancel();
        return GLib.SOURCE_REMOVE;
    });
    let guardId = 0;
    const guard = new Promise((_, reject) => {
        guardId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            guardId = 0;
            reject(new Error('hung request was not cancelled within 500ms'));
            return GLib.SOURCE_REMOVE;
        });
    });
    let err;
    try {
        err = await expectReject(Promise.race([
            getText('https://example.test/hang', {cancellable}),
            guard,
        ]));
    } finally {
        if (guardId)
            GLib.source_remove(guardId);
    }
    ok(err instanceof GLib.Error, `expected GLib.Error, got: ${err.message}`);
    ok(err.matches(Gio.io_error_quark(), Gio.IOErrorEnum.CANCELLED));
    eq(calls.length, 1);
});

await testAsync('delayMs replies asynchronously and cancellation aborts before it completes', async () => {
    route(/example\.test\/delayed-ok/, {status: 200, body: 'later', delayMs: 25});
    const body = await getText('https://example.test/delayed-ok');
    eq(body, 'later');

    route(/example\.test\/delayed-cancel/, {status: 200, body: 'too-late', delayMs: 200});
    const cancellable = new Gio.Cancellable();
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 15, () => {
        cancellable.cancel();
        return GLib.SOURCE_REMOVE;
    });
    const err = await expectReject(getText('https://example.test/delayed-cancel', {cancellable}));
    ok(err instanceof GLib.Error);
    ok(err.matches(Gio.io_error_quark(), Gio.IOErrorEnum.CANCELLED));
});

/* -- security review F-1 / F-2 locks ----------------------------------- */

// While glibLog is armed every GLib log line (libsoup warnings included) lands
// in it, so a lock can prove a value was never echoed into the journal.
let glibLog = null;
GLib.log_set_writer_func((_level, fields) => {
    const raw = fields.MESSAGE;
    const text = raw ? new TextDecoder().decode(raw) : '';
    if (glibLog)
        glibLog.push(text);
    else if (text)
        print(text);
    return GLib.LogWriterOutput.HANDLED;
});

// The F-1 leak split the key across two journal lines, so each half is checked.
const KEY_HEAD = OPENAQ_CANARY.slice(0, 20);
const KEY_TAIL = OPENAQ_CANARY.slice(20);

await testAsync('F-1: a header value with CR, LF or NUL is refused before Soup sees it, by name only', async () => {
    route(/api\.openaq\.org/, {status: 200, body: '{"results":[]}'});
    for (const sep of ['\n', '\r', '\r\n', '\0']) {
        const label = `sep ${JSON.stringify(sep)}:`;
        glibLog = [];
        let err, logged;
        try {
            err = await expectReject(getText('https://api.openaq.org/v3/locations?limit=1', {
                headers: {'X-API-Key': `${KEY_HEAD}${sep}${KEY_TAIL}`},
            }));
        } finally {
            logged = glibLog.join('\n');
            glibLog = null;
        }
        eq(err.message, 'bad header value: X-API-Key', label);
        eq(calls.length, 0, `${label} request count`);
        ok(!logged.includes(KEY_HEAD) && !logged.includes(KEY_TAIL),
            `${label} key half reached the log: ${logged}`);
    }
});

await testAsync('F-2: noRedirect sets NO_REDIRECT on the message; the default leaves it off', async () => {
    route(/api\.openaq\.org/, {status: 200, body: '{"results":[]}'});
    await getText('https://api.openaq.org/v3/locations?limit=1', {noRedirect: true});
    await getText('https://api.openaq.org/v3/locations?limit=2');
    eq(calls.length, 2);
    ok(calls[0].flags & Soup.MessageFlags.NO_REDIRECT, 'noRedirect: true must set NO_REDIRECT');
    ok(!(calls[1].flags & Soup.MessageFlags.NO_REDIRECT), 'default must not set NO_REDIRECT');
});

/* -- aqi.js contract core sanity locks --------------------------------- */

test('aqi.js contract core exports and helpers match spec', () => {
    eq(JSON.stringify(AQI_PROVIDER_IDS), JSON.stringify(['none', 'airnow', 'openaq']));
    eq(AQI_PROVIDERS.airnow.host, 'www.airnowapi.org');
    eq(AQI_PROVIDERS.openaq.host, 'api.openaq.org');
    eq(JSON.stringify(AQI_POLLUTANTS), JSON.stringify(['PM2.5', 'PM10', 'O3', 'NO2', 'SO2', 'CO']));
    eq(AQI_CATEGORIES.length, 6);
    eq(AQI_CATEGORIES[0], 'Good');
    eq(AQI_CATEGORIES[2], 'Unhealthy for Sensitive Groups');
    eq(AQI_CATEGORIES[5], 'Hazardous');
    eq(AQI_STALE_MS, 3 * 3600 * 1000);
    eq(AQI_MAX_AGE_MS, 24 * 3600 * 1000);

    eq(aqiCategoryIndex(0), 1);
    eq(aqiCategoryIndex(50), 1);
    eq(aqiCategoryIndex(51), 2);
    eq(aqiCategoryIndex(100), 2);
    eq(aqiCategoryIndex(101), 3);
    eq(aqiCategoryIndex(150), 3);
    eq(aqiCategoryIndex(151), 4);
    eq(aqiCategoryIndex(200), 4);
    eq(aqiCategoryIndex(201), 5);
    eq(aqiCategoryIndex(300), 5);
    eq(aqiCategoryIndex(301), 6);
    eq(aqiCategoryIndex(537), 6);

    const err = new AqiError('rate-limit', {status: 429, retryAfterSec: 1800});
    ok(err instanceof Error && err instanceof AqiError);
    eq(err.message, 'air quality: rate-limit');
    eq(err.kind, 'rate-limit');
    eq(err.status, 429);
    eq(err.retryAfterSec, 1800);

    const scrubbed = redactSecrets(
        `GET https://www.airnowapi.org/?API_KEY=${AIRNOW_CANARY} X-API-Key=${OPENAQ_CANARY}`,
        [AIRNOW_CANARY, OPENAQ_CANARY],
    );
    ok(!scrubbed.includes(AIRNOW_CANARY) && !scrubbed.includes(OPENAQ_CANARY));
    ok(scrubbed.includes('API_KEY=REDACTED'));

    const specialSecret = 'k+1/2$&=3';
    const encoded = encodeURIComponent(specialSecret);
    const scrubbedSpecial = redactSecrets(
        `raw=${specialSecret} enc=${encoded}`,
        ['', null, undefined, specialSecret],
    );
    ok(!scrubbedSpecial.includes(specialSecret) && !scrubbedSpecial.includes(encoded));
    eq(scrubbedSpecial, 'raw=REDACTED enc=REDACTED');
});

report('http');
