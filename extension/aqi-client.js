/* aqi-client.js -- Air quality HTTP adapters (AirNow, OpenAQ v3), AqiClient
 * cache and back-off state machine, and API key validation.
 * Shell-free module (no St/Clutter/Gtk/Adw/Shell imports); reusable by app/ in v2.
 */

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import {getText, HttpError} from './weather.js';
import {
    AQI_PROVIDERS,
    AQI_STALE_MS,
    AqiError,
    aqiCoordBucket,
    parseAirNow,
    classifyAirNowBody,
    rankOpenAqStations,
    joinOpenAqLatest,
    buildOpenAqReading,
    withFreshness,
} from './aqi.js';

const AIRNOW_HOST = AQI_PROVIDERS.airnow.host;
const OPENAQ_HOST = AQI_PROVIDERS.openaq.host;
const AIRNOW_OBS_PATH = '/aq/observation/latLong/current/';
const OPENAQ_LOCATIONS_PATH = '/v3/locations';

const AIRNOW_DEFAULT_DISTANCE_MI = 25;
const AIRNOW_FALLBACK_DISTANCE_MI = 50;
const AIRNOW_VALIDATE_LAT = 38.8951;
const AIRNOW_VALIDATE_LON = -77.0364;

const OPENAQ_RADIUS_M = 25000;
const OPENAQ_LOCATIONS_LIMIT = 20;
const OPENAQ_MAX_PROBES = 2;

const DEFAULT_TIMEOUT_SEC = 10;
const OBSERVATION_TTL_MS = 30 * 60 * 1000;
const FORCE_MIN_GAP_MS = 5 * 60 * 1000;
const STATION_CACHE_TTL_MS = 6 * 3600 * 1000;
const DEFAULT_BACKOFF_SEC = 1800;
const SECOND_BACKOFF_SEC = 3600;
const MAX_BACKOFF_SEC = 6 * 3600;
const EPOCH_THRESHOLD_SEC = 1e9;

// Printable ASCII, no spaces: anything else (a keyring item with a line break)
// is never sent, because libsoup would echo the rejected header into the journal.
const KEY_SHAPE_RE = /^[\x21-\x7e]{1,256}$/;

function usableKey(raw) {
    const key = typeof raw === 'string' ? raw.trim() : '';
    return KEY_SHAPE_RE.test(key) ? key : null;
}

/* -- URL builders and coordinate helpers ------------------------------- */

function inNorthAmericaBox(latitude, longitude) {
    return latitude >= 18 && latitude <= 72 && longitude >= -172 && longitude <= -52;
}

function airNowUrl(latitude, longitude, distance, key) {
    const lat = Number(latitude).toFixed(4);
    const lon = Number(longitude).toFixed(4);
    return `https://${AIRNOW_HOST}${AIRNOW_OBS_PATH}` +
        `?format=application/json&latitude=${lat}&longitude=${lon}` +
        `&distance=${distance}&API_KEY=${encodeURIComponent(key)}`;
}

function openAqLocationsUrl(latitude, longitude) {
    const lat = Number(latitude).toFixed(4);
    const lon = Number(longitude).toFixed(4);
    return `https://${OPENAQ_HOST}${OPENAQ_LOCATIONS_PATH}` +
        `?coordinates=${lat},${lon}&radius=${OPENAQ_RADIUS_M}&limit=${OPENAQ_LOCATIONS_LIMIT}`;
}

function openAqLatestUrl(stationId) {
    return `https://${OPENAQ_HOST}${OPENAQ_LOCATIONS_PATH}/${stationId}/latest`;
}

function openAqValidateUrl() {
    return `https://${OPENAQ_HOST}${OPENAQ_LOCATIONS_PATH}?limit=1`;
}

function extractCoords(coords) {
    if (!coords)
        return null;
    const latitude = Number.isFinite(coords.latitude) ? coords.latitude : coords.lat;
    const longitude = Number.isFinite(coords.longitude) ? coords.longitude : coords.lon;
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude))
        return null;
    return {latitude, longitude};
}

/* -- Error normalization (never copies original messages) -------------- */

function parseHeaderSeconds(raw, nowMs) {
    if (typeof raw !== 'string')
        return null;
    const trimmed = raw.trim();
    if (!trimmed)
        return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const num = Number(trimmed);
        if (!Number.isFinite(num) || num <= 0)
            return null;
        if (num > EPOCH_THRESHOLD_SEC) {
            const delta = Math.ceil(num - nowMs / 1000);
            return delta > 0 ? delta : null;
        }
        return Math.ceil(num);
    }
    const dateMs = Date.parse(trimmed);
    if (Number.isFinite(dateMs)) {
        const delta = Math.ceil((dateMs - nowMs) / 1000);
        return delta > 0 ? delta : null;
    }
    return null;
}

function parseRetryAfterSec(retryAfter, rateLimitReset, nowMs) {
    const sec = parseHeaderSeconds(retryAfter, nowMs) ?? parseHeaderSeconds(rateLimitReset, nowMs);
    return sec === null ? null : Math.min(sec, MAX_BACKOFF_SEC);
}

function toAqiError(err, {bodyText = null, nowMs = Date.now()} = {}) {
    if (err instanceof AqiError)
        return err;
    if (err instanceof HttpError) {
        if (err.status === 401 || err.status === 403)
            return new AqiError('auth', {status: err.status});
        if (err.status === 429) {
            return new AqiError('rate-limit', {
                status: 429,
                retryAfterSec: parseRetryAfterSec(err.retryAfter, err.rateLimitReset, nowMs),
            });
        }
        return new AqiError('http', {status: err.status});
    }
    if (err instanceof GLib.Error &&
        err.matches(Gio.io_error_quark(), Gio.IOErrorEnum.CANCELLED))
        return new AqiError('cancelled');
    if (err instanceof SyntaxError) {
        const classified = classifyAirNowBody(bodyText);
        return new AqiError(classified ? classified : 'parse');
    }
    return new AqiError('network');
}

async function fetchJsonText(url, {headers = null, timeout = DEFAULT_TIMEOUT_SEC, cancellable = null, nowMs = Date.now()} = {}) {
    let text;
    try {
        text = await getText(url, {headers, timeout, cancellable, noRedirect: true});
    } catch (err) {
        throw toAqiError(err, {nowMs});
    }
    let data;
    try {
        data = JSON.parse(text);
    } catch (err) {
        throw toAqiError(err, {bodyText: text, nowMs});
    }
    return {data, text};
}

async function requestAirNow(latitude, longitude, distance, key, opts) {
    const url = airNowUrl(latitude, longitude, distance, key);
    const {data, text} = await fetchJsonText(url, opts);
    if (!Array.isArray(data)) {
        const classified = classifyAirNowBody(text);
        throw new AqiError(classified ? classified : 'parse');
    }
    return data;
}

function clearStationCache(stationCache) {
    if (!stationCache)
        return;
    stationCache.bucket = null;
    stationCache.fetchedAtMs = 0;
    stationCache.candidates = null;
}

async function queryAirNowObservations(latitude, longitude, key, opts) {
    let raw = await requestAirNow(latitude, longitude, AIRNOW_DEFAULT_DISTANCE_MI, key, opts);
    if (raw.length === 0 && inNorthAmericaBox(latitude, longitude))
        raw = await requestAirNow(latitude, longitude, AIRNOW_FALLBACK_DISTANCE_MI, key, opts);
    return parseAirNow(raw, {nowMs: opts.nowMs, longitude});
}

/* -- Provider adapters ------------------------------------------------- */

export async function fetchAirNow({
    latitude,
    longitude,
    key,
    nowMs = Date.now(),
    cancellable = null,
    timeout = DEFAULT_TIMEOUT_SEC,
} = {}) {
    const reading = await queryAirNowObservations(latitude, longitude, key, {
        timeout,
        cancellable,
        nowMs,
    });
    if (!reading)
        throw new AqiError('no-coverage');
    return reading;
}

export async function fetchOpenAq({
    latitude,
    longitude,
    key,
    nowMs = Date.now(),
    cancellable = null,
    stationCache = null,
    timeout = DEFAULT_TIMEOUT_SEC,
} = {}) {
    const headers = {'X-API-Key': key};
    const opts = {headers, timeout, cancellable, nowMs};
    const bucket = aqiCoordBucket(latitude, longitude);

    let candidates = null;
    if (stationCache &&
        stationCache.bucket === bucket &&
        Array.isArray(stationCache.candidates) &&
        stationCache.candidates.length > 0 &&
        Number.isFinite(stationCache.fetchedAtMs) &&
        nowMs - stationCache.fetchedAtMs >= 0 &&
        nowMs - stationCache.fetchedAtMs < STATION_CACHE_TTL_MS) {
        candidates = stationCache.candidates;
    } else {
        const locUrl = openAqLocationsUrl(latitude, longitude);
        const {data: rawLocations} = await fetchJsonText(locUrl, opts);
        candidates = rankOpenAqStations(rawLocations, {nowMs, latitude, longitude});
        if (candidates.length === 0) {
            clearStationCache(stationCache);
            throw new AqiError('no-coverage');
        }
        if (stationCache) {
            stationCache.bucket = bucket;
            stationCache.fetchedAtMs = nowMs;
            stationCache.candidates = candidates;
        }
    }

    const limit = Math.min(candidates.length, OPENAQ_MAX_PROBES);
    for (let i = 0; i < limit; i++) {
        const station = candidates[i];
        if (!station || !Number.isSafeInteger(station.id) || station.id <= 0)
            continue;
        let rawLatest;
        try {
            const resp = await fetchJsonText(openAqLatestUrl(station.id), opts);
            rawLatest = resp.data;
        } catch (err) {
            const aqiErr = toAqiError(err, {nowMs});
            if (aqiErr.kind === 'http' && aqiErr.status === 404)
                clearStationCache(stationCache);
            throw aqiErr;
        }
        const readings = joinOpenAqLatest(rawLatest, station, {nowMs});
        const built = buildOpenAqReading(station, readings);
        if (built) {
            const fresh = withFreshness(built, nowMs);
            if (fresh)
                return fresh;
        }
    }

    throw new AqiError('no-coverage');
}

/* -- Key validation (Preferences) -------------------------------------- */

async function runWithDeadline(fn, {cancellable = null, timeoutSec = DEFAULT_TIMEOUT_SEC} = {}) {
    const reqCancellable = new Gio.Cancellable();
    let timedOut = false;
    let deadlineId = 0;
    let cancelId = 0;

    const removeDeadline = () => {
        if (deadlineId) {
            GLib.source_remove(deadlineId);
            deadlineId = 0;
        }
    };

    if (cancellable) {
        if (cancellable.is_cancelled()) {
            reqCancellable.cancel();
        } else {
            cancelId = cancellable.connect(() => {
                removeDeadline();
                reqCancellable.cancel();
            });
        }
    }

    if (!reqCancellable.is_cancelled()) {
        deadlineId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, timeoutSec, () => {
            timedOut = true;
            deadlineId = 0;
            reqCancellable.cancel();
            return GLib.SOURCE_REMOVE;
        });
    }

    try {
        return await fn(reqCancellable);
    } catch (err) {
        if (timedOut)
            throw new AqiError('timeout');
        throw err;
    } finally {
        removeDeadline();
        if (cancellable && cancelId)
            cancellable.disconnect(cancelId);
    }
}

export async function validateAqiKey(providerId, key, {
    coords = null,
    cancellable = null,
    timeoutSec = DEFAULT_TIMEOUT_SEC,
    nowMs = null,
} = {}) {
    if (!Object.hasOwn(AQI_PROVIDERS, providerId))
        return {outcome: 'invalid', coverage: 'unknown'};
    const cleanKey = usableKey(key);
    if (!cleanKey)
        return {outcome: 'invalid', coverage: 'unknown'};

    const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();

    try {
        await runWithDeadline(async reqCancellable => {
            if (providerId === 'airnow') {
                await requestAirNow(
                    AIRNOW_VALIDATE_LAT,
                    AIRNOW_VALIDATE_LON,
                    AIRNOW_DEFAULT_DISTANCE_MI,
                    cleanKey,
                    {timeout: timeoutSec, cancellable: reqCancellable, nowMs: effectiveNowMs},
                );
            } else {
                const {data} = await fetchJsonText(openAqValidateUrl(), {
                    headers: {'X-API-Key': cleanKey},
                    timeout: timeoutSec,
                    cancellable: reqCancellable,
                    nowMs: effectiveNowMs,
                });
                if (!data || typeof data !== 'object' || Array.isArray(data))
                    throw new AqiError('parse');
            }
        }, {cancellable, timeoutSec});
    } catch (err) {
        const aqiErr = toAqiError(err, {nowMs: effectiveNowMs});
        if (aqiErr.kind === 'auth')
            return {outcome: 'invalid', coverage: 'unknown'};
        if (aqiErr.kind === 'rate-limit')
            return {outcome: 'rate-limited', coverage: 'unknown'};
        return {outcome: 'network', coverage: 'unknown'};
    }

    const parsedCoords = extractCoords(coords);
    if (!parsedCoords)
        return {outcome: 'valid', coverage: 'unknown'};
    if (cancellable && cancellable.is_cancelled())
        return {outcome: 'network', coverage: 'unknown'};

    try {
        const hasCoverage = await runWithDeadline(async reqCancellable => {
            if (providerId === 'airnow') {
                const reading = await queryAirNowObservations(
                    parsedCoords.latitude,
                    parsedCoords.longitude,
                    cleanKey,
                    {timeout: timeoutSec, cancellable: reqCancellable, nowMs: effectiveNowMs},
                );
                return reading !== null;
            }
            const {data} = await fetchJsonText(
                openAqLocationsUrl(parsedCoords.latitude, parsedCoords.longitude),
                {
                    headers: {'X-API-Key': cleanKey},
                    timeout: timeoutSec,
                    cancellable: reqCancellable,
                    nowMs: effectiveNowMs,
                },
            );
            const stations = rankOpenAqStations(data, {
                nowMs: effectiveNowMs,
                latitude: parsedCoords.latitude,
                longitude: parsedCoords.longitude,
            });
            return stations.length > 0;
        }, {cancellable, timeoutSec});
        return {outcome: 'valid', coverage: hasCoverage ? 'ok' : 'none'};
    } catch (_err) {
        if (cancellable && cancellable.is_cancelled())
            return {outcome: 'network', coverage: 'unknown'};
        return {outcome: 'valid', coverage: 'unknown'};
    }
}

/* -- AqiClient state machine ------------------------------------------- */

export class AqiClient {
    constructor({now = () => Date.now(), timeoutSec = DEFAULT_TIMEOUT_SEC} = {}) {
        this._now = now;
        this._timeoutSec = timeoutSec;
        this._generation = 0;
        this._cancellable = null;
        this._deadlineId = 0;
        this._resetState();
    }

    _resetState() {
        this._providerId = null;
        this._bucket = null;
        this._obsCache = null;
        this._lastGood = null;
        this._stationCache = {bucket: null, fetchedAtMs: 0, candidates: null};
        this._authPaused = false;
        this._retryAtMs = -Infinity;
        this._rateLimitStreak = 0;
        this._nextAttemptAtMs = -Infinity;
        this._lastAttemptAtMs = -Infinity;
    }

    _cancelInFlight() {
        if (this._deadlineId) {
            GLib.source_remove(this._deadlineId);
            this._deadlineId = 0;
        }
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
    }

    _retainedOr(failureStatus, nowMs) {
        if (this._lastGood && nowMs - this._lastGood.observedEpochMs < AQI_STALE_MS) {
            const fresh = withFreshness(this._lastGood, nowMs);
            if (fresh)
                return {status: 'retained', aqi: fresh};
        }
        return {status: failureStatus, aqi: null};
    }

    async resolve({providerId, latitude, longitude, getKey, force = false} = {}) {
        // 1. Provider off: reset state; never touch keyring or network.
        if (providerId === 'none' || !Object.hasOwn(AQI_PROVIDERS, providerId)) {
            this._generation++;
            this._cancelInFlight();
            this._resetState();
            return {status: 'off', aqi: null};
        }

        if (!Number.isFinite(latitude) || !Number.isFinite(longitude))
            return {status: 'error', aqi: null};

        // 2. Bucket check: provider change resets per-provider state; coord change
        //    drops observation cache and last-good while preserving back-off and pause.
        const bucket = `${providerId}:${aqiCoordBucket(latitude, longitude)}`;
        if (this._providerId !== null && this._providerId !== providerId) {
            this._generation++;
            this._cancelInFlight();
            this._resetState();
        } else if (this._bucket !== null && this._bucket !== bucket) {
            this._generation++;
            this._cancelInFlight();
            this._obsCache = null;
            this._lastGood = null;
            this._nextAttemptAtMs = -Infinity;
            this._lastAttemptAtMs = -Infinity;
        }
        this._providerId = providerId;
        this._bucket = bucket;

        // 3. Auth pause stays active until invalidate() or provider change.
        if (this._authPaused)
            return {status: 'auth-failed', aqi: null};

        const nowMs = this._now();
        const forceAllowed = force && (nowMs - this._lastAttemptAtMs >= FORCE_MIN_GAP_MS);

        // 4. Observation cache (< 30 min) unless force is allowed (> 5 min since attempt).
        if (this._obsCache &&
            nowMs - this._obsCache.fetchedAtMs >= 0 &&
            nowMs - this._obsCache.fetchedAtMs < OBSERVATION_TTL_MS &&
            !forceAllowed) {
            if (this._obsCache.reading === null)
                return {status: 'no-coverage', aqi: null};
            const fresh = withFreshness(this._obsCache.reading, nowMs);
            if (!fresh)
                return {status: 'no-coverage', aqi: null};
            return {status: 'ok', aqi: fresh};
        }

        // 5. Rate-limit back-off: force never bypasses this.
        if (nowMs < this._retryAtMs)
            return this._retainedOr('rate-limited', nowMs);

        // 6. Post-error throttle: bypassed only by an eligible manual refresh.
        if (nowMs < this._nextAttemptAtMs && !forceAllowed)
            return this._retainedOr('error', nowMs);

        // 7. Key lookup (local variable only; never assigned to `this`).
        const gen = ++this._generation;
        this._cancelInFlight();

        let keyResult;
        try {
            keyResult = await getKey(providerId);
        } catch (_err) {
            // Key lookup errors are mapped silently without exposing details.
            if (gen !== this._generation)
                return {status: 'superseded', aqi: null};
            return {status: 'keyring-unavailable', aqi: null};
        }
        if (gen !== this._generation)
            return {status: 'superseded', aqi: null};

        const keyStatus = keyResult ? keyResult.status : 'unavailable';
        if (keyStatus === 'missing')
            return {status: 'no-key', aqi: null};
        if (keyStatus === 'locked')
            return {status: 'keyring-locked', aqi: null};
        if (keyStatus !== 'ok')
            return {status: 'keyring-unavailable', aqi: null};

        const key = usableKey(keyResult.key);
        if (!key)
            return {status: 'no-key', aqi: null};

        // 8. Network fetch with one fresh Gio.Cancellable and one deadline source.
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;
        let timedOut = false;
        if (this._deadlineId) {
            GLib.source_remove(this._deadlineId);
            this._deadlineId = 0;
        }
        let deadlineId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, this._timeoutSec, () => {
            timedOut = true;
            if (this._deadlineId === deadlineId)
                this._deadlineId = 0;
            deadlineId = 0;
            cancellable.cancel();
            return GLib.SOURCE_REMOVE;
        });
        this._deadlineId = deadlineId;

        const stationCache = providerId === 'openaq'
            ? {
                bucket: this._stationCache.bucket,
                fetchedAtMs: this._stationCache.fetchedAtMs,
                candidates: this._stationCache.candidates,
            }
            : null;

        let reading;
        try {
            const fetchNowMs = this._now();
            if (providerId === 'airnow') {
                reading = await fetchAirNow({
                    latitude,
                    longitude,
                    key,
                    nowMs: fetchNowMs,
                    cancellable,
                    timeout: this._timeoutSec,
                });
            } else {
                reading = await fetchOpenAq({
                    latitude,
                    longitude,
                    key,
                    nowMs: fetchNowMs,
                    cancellable,
                    stationCache,
                    timeout: this._timeoutSec,
                });
            }
        } catch (err) {
            if (gen !== this._generation)
                return {status: 'superseded', aqi: null};
            const doneMs = this._now();
            if (stationCache)
                this._stationCache = stationCache;
            const aqiErr = timedOut
                ? new AqiError('timeout')
                : toAqiError(err, {nowMs: doneMs});
            this._lastAttemptAtMs = doneMs;

            if (aqiErr.kind === 'auth') {
                this._authPaused = true;
                this._obsCache = null;
                this._lastGood = null;
                this._rateLimitStreak = 0;
                return {status: 'auth-failed', aqi: null};
            }
            if (aqiErr.kind === 'rate-limit') {
                this._obsCache = null;
                let waitSec;
                if (Number.isFinite(aqiErr.retryAfterSec) && aqiErr.retryAfterSec > 0) {
                    waitSec = aqiErr.retryAfterSec;
                    this._rateLimitStreak = 0;
                } else {
                    this._rateLimitStreak++;
                    waitSec = this._rateLimitStreak >= 2 ? SECOND_BACKOFF_SEC : DEFAULT_BACKOFF_SEC;
                }
                this._retryAtMs = doneMs + waitSec * 1000;
                return this._retainedOr('rate-limited', doneMs);
            }
            if (aqiErr.kind === 'no-coverage') {
                this._obsCache = {reading: null, fetchedAtMs: doneMs};
                this._lastGood = null;
                this._rateLimitStreak = 0;
                this._retryAtMs = -Infinity;
                this._nextAttemptAtMs = -Infinity;
                return {status: 'no-coverage', aqi: null};
            }
            this._obsCache = null;
            this._rateLimitStreak = 0;
            this._nextAttemptAtMs = doneMs + OBSERVATION_TTL_MS;
            return this._retainedOr('error', doneMs);
        } finally {
            if (deadlineId) {
                if (this._deadlineId === deadlineId) {
                    GLib.source_remove(deadlineId);
                    this._deadlineId = 0;
                }
                deadlineId = 0;
            }
            if (this._cancellable === cancellable)
                this._cancellable = null;
        }

        // 10. Drop late results from superseded generations without mutating state.
        if (gen !== this._generation)
            return {status: 'superseded', aqi: null};

        const doneMs = this._now();
        if (stationCache)
            this._stationCache = stationCache;
        this._rateLimitStreak = 0;
        this._retryAtMs = -Infinity;
        this._nextAttemptAtMs = -Infinity;
        this._lastAttemptAtMs = doneMs;

        const fresh = withFreshness(reading, doneMs);
        if (!fresh) {
            this._obsCache = {reading: null, fetchedAtMs: doneMs};
            this._lastGood = null;
            return {status: 'no-coverage', aqi: null};
        }

        this._obsCache = {reading: fresh, fetchedAtMs: doneMs};
        this._lastGood = fresh;
        return {status: 'ok', aqi: fresh};
    }

    invalidate() {
        this._generation++;
        this._cancelInFlight();
        this._resetState();
    }

    destroy() {
        this._generation++;
        if (this._deadlineId) {
            GLib.source_remove(this._deadlineId);
            this._deadlineId = 0;
        }
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        this._resetState();
    }
}
