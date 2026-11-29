# Air Quality — Architecture, Contracts & Operations (Extension v1)

Optional air quality support (US EPA AirNow and OpenAQ v3) for the
Weatherglass GNOME Shell extension (GH #108, GNOME Shell 45–51).

Air quality is **off by default** (`aqi-provider = 'none'`), independent
of the selected weather provider, and strictly non-blocking: weather
forecasts paint first and any air quality failure can only hide the AQI
row.

---

## 1. Module map and data flow

### Component architecture

```mermaid
flowchart LR
    subgraph ShellProc["gnome-shell process"]
        EXT["extension.js: WeatherIndicator + WeatherCoordinator"]
        MENU["menu.js: ForecastPanel"]
        ANIM["animation.js: WarningIcon"]
        CSS["stylesheet.css"]
    end
    subgraph PrefsProc["Preferences process"]
        PREFS["prefs.js: Air quality group"]
    end
    subgraph Pure["Shell-free modules (new)"]
        AQI["aqi.js: EPA math, parsers, contract"]
        CLIENT["aqi-client.js: adapters, AqiClient, validateAqiKey"]
        VIEW["aqi-view.js: strings and view models"]
        SECRET["aqi-secret.js: AqiSecretStore"]
    end
    WX["weather.js: getText, HttpError, redactUrl"]
    GS[("GSettings: aqi-provider, aqi-credentials-rev")]
    KR[("Secret Service keyring")]
    AN["www.airnowapi.org"]
    OQ["api.openaq.org"]

    EXT --> CLIENT
    EXT --> SECRET
    EXT --> MENU
    MENU --> VIEW
    MENU --> ANIM
    PREFS --> VIEW
    PREFS --> CLIENT
    PREFS --> SECRET
    VIEW --> AQI
    CLIENT --> AQI
    CLIENT --> WX
    WX --> AN
    WX --> OQ
    SECRET --> KR
    PREFS --> GS
    GS --> EXT
```

### Module inventory

| Module | Status | Imports | Responsibility |
|---|---|---|---|
| `aqi.js` | New (shell-free) | None | Provider and pollutant constants, `AQI_CATEGORIES`, `AqiError`, `redactSecrets`, US EPA sub-index math, unit normalization, AirNow parser & body classifier, OpenAQ v3 station ranking & sensor join, `withFreshness` |
| `aqi-client.js` | New (shell-free) | `aqi.js`, `weather.js`, `GLib`, `Gio` | `fetchAirNow`, `fetchOpenAq`, `validateAqiKey`, `AqiClient` (30 min observation cache, 6 h station cache, 429 back-off, auth pause, 10 s deadline) |
| `aqi-view.js` | New (shell-free) | `aqi.js` | All air quality msgids as `N_()` literals with `TRANSLATORS` comments, `fmtAqi`, `aqiFillClass`, `aqiScaleFraction`, `aqiAgeHours`, card and Preferences view models |
| `aqi-secret.js` | New (shell-free) | `Gio`, dynamic `gi://Secret?version=1` | `AqiSecretStore` (`lookup`, `store`, `clear`, `cancel`) |
| `weather.js` | Updated | Unchanged | Exports `getText(url, { headers, timeout, cancellable })`, `HttpError` (`status`, `retryAfter`, `rateLimitReset`), and `redactUrl` |
| `extension.js` | Updated | + `aqi-client.js`, `aqi-secret.js` | `WeatherCoordinator` owns `AqiClient` and `AqiSecretStore`; `WeatherIndicator` wires `onAqi`, `flushAqi`, manual refresh, and settings changes |
| `menu.js` | Updated | + `aqi-view.js` | Unified `.aw-alerts` stack, single-open accordion (`_expandedKey`), neutral dark-glass AQI row & compact drawer, `setAqi` / `flushAqi` / `clearAqi` |
| `animation.js` | Updated | Unchanged | Adds `WARNING_LEVEL_RGB_DENSE` and `palette: 'dense'` option on `WarningIcon` (used only by card advisories; panel icon unchanged) |
| `stylesheet.css` | Updated | — | Unified dense dark-glass advisory slabs (`.aw-adv-s0`..`.aw-adv-s3`), neutral `.aw-aqi-slab`, contrast-tuned `.aw-aqi-f1`..`.aw-aqi-f6` badge fills (`#5ccf86`–`#7e1a36`), `.62` rings, and `#99c1f1` focus ring |
| `prefs.js` | Updated | + `aqi.js`, `aqi-view.js`, `aqi-client.js`, `aqi-secret.js` | Air quality group in **Data** (`_buildAirQualityGroup`) with key validation, masked entry, status row, inline removal confirmation, and attribution footers |

None of the four new modules imports `St`, `Clutter`, `Gtk`, `Gdk`, or `Adw`.
All four load directly under plain `gjs -m` (so both the shell process and
`prefs.js` can share them cleanly, and `app/` can import them in v2).

### Refresh sequence (weather never waits)

```mermaid
sequenceDiagram
    autonumber
    participant T as "Timer or menu open"
    participant C as WeatherCoordinator
    participant W as WeatherClient
    participant P as ForecastPanel
    participant A as AqiClient
    participant S as AqiSecretStore
    participant N as "AirNow or OpenAQ"

    T->>C: fetch
    C->>W: fetch forecast and advisories
    W-->>C: data with latitude and longitude
    C->>P: onData and render
    Note over C,P: Card is painted before AQI starts
    C-)A: resolve (not awaited)
    alt provider is none
        A-->>C: off (no Secret call, no HTTP)
        C->>P: clearAqi
    else cache hit under 30 min
        A-->>C: cached reading with updated isStale
    else cache miss
        A->>S: lookup (non-interactive)
        S-->>A: ok with key, or missing, locked, unavailable
        A->>N: HTTPS GET with 10 s deadline
        N-->>A: reading, or 401, 429, empty, error
        A-->>C: status and reading or null
    end
    C->>P: setAqi (defer when menu is open)
```

`ForecastPanel.setAqi(aqi, { defer })` parks an appear or disappear when
`defer` is true (menu currently open) until `flushAqi()` runs on menu open or
close, preventing unexpected mid-read layout jumps. Content refreshes on an
already-visible row apply immediately without moving keyboard focus. A new AQI
row always starts collapsed; only one body across `.aw-alerts` (either one
advisory or the AQI drawer) can be open at a time via `_expandedKey`.

### `AqiClient` state machine

```mermaid
stateDiagram-v2
    [*] --> Off
    Off --> Idle: provider set
    Idle --> Fetching: gate open and key found
    Idle --> Hidden: no key or keyring locked or unavailable
    Fetching --> Shown: reading at most 24 h old
    Fetching --> Hidden: empty or all readings older than 24 h
    Fetching --> AuthPaused: HTTP 401 or 403
    Fetching --> Backoff: HTTP 429
    Fetching --> Retained: network, timeout, 5xx, parse
    Retained --> Hidden: last good reading reaches 3 h
    Backoff --> Idle: retry time reached
    AuthPaused --> Idle: credentials rev or provider changed
    Shown --> Idle: 30 min gate elapsed
    Retained --> Idle: 30 min gate elapsed
    Hidden --> Idle: 30 min gate elapsed
    Shown --> Off: provider none
    Hidden --> Off: provider none
    AuthPaused --> Off: provider none
    Backoff --> Off: provider none
```

### Persistence boundaries

- **GSettings** (`org.gnome.shell.extensions.weatherglass`): exactly two
  `aqi-*` keys — `aqi-provider` (`'none'` | `'airnow'` | `'openaq'`, default
  `'none'`) and `aqi-credentials-rev` (`i`, default `0`, incremented by
  `prefs.js` after keyring writes/removals so the running shell invalidates
  and re-resolves). No key material is ever written to GSettings.
- **Keyring** (`libsecret`): encrypted personal API keys (one item per
  provider; switching providers preserves both keys).
- **In memory only** (`AqiClient` instance, dies on `disable()`):
  - Observation cache: 30 min TTL per `${providerId}:${lat.toFixed(3)},${lon.toFixed(3)}`
    (including negative `no-coverage` entries).
  - OpenAQ station cache: 6 h TTL per rounded coordinate bucket (dropped on 404).
  - Last-good reading: retained during transient errors or 429 back-off only
    while its observation is `< 3 h` old (`AQI_STALE_MS`).
  - Manual refresh (`force: true`) lowers the 30 min observation/error gate
    to 5 min, but **never** bypasses an active 429 back-off or auth pause.

### Provider HTTP endpoints

Coordinates are formatted to four decimal places (`toFixed(4)`), and hosts are
constants in `AQI_PROVIDERS`:

| Call | Request |
|---|---|
| AirNow observation | `GET https://www.airnowapi.org/aq/observation/latLong/current/?format=application/json&latitude={lat}&longitude={lon}&distance=25&API_KEY={key}` (retries once with `distance=50` if empty and inside `lat 18..72, lon -172..-52`) |
| AirNow key validation | Same endpoint at `38.8951, -77.0364`, `distance=25` |
| OpenAQ station discovery | `GET https://api.openaq.org/v3/locations?coordinates={lat},{lon}&radius=25000&limit=20` with header `X-API-Key` |
| OpenAQ latest values | `GET https://api.openaq.org/v3/locations/{id}/latest` with header `X-API-Key` (at most 2 stations probed per fetch) |
| OpenAQ key validation | `GET https://api.openaq.org/v3/locations?limit=1` with header `X-API-Key` |

In Preferences, key validation runs a second coverage probe for the user's
configured city **only when `auto-location` is off** (auto-location
coordinates live only in the shell process and are never persisted to
GSettings).

---

## 2. Normalized AQI object

Both provider adapters produce the exact `NormalizedAqi` contract defined in
`aqi.js`:

```js
/** @typedef {object} NormalizedAqi
 * @property {'airnow'|'openaq'} providerId
 * @property {number}  aqi               integer >= 0; may exceed 500
 * @property {number}  categoryIndex     1..6, always aqiCategoryIndex(aqi)
 * @property {string}  categoryLabel     English msgid from AQI_CATEGORIES; translated in UI
 * @property {string}  dominantPollutant one of AQI_POLLUTANTS
 * @property {Array<{code:string,label:string,aqi:number,value:number|null,unit:string|null}>} pollutants
 *           sorted by aqi desc, ties broken by AQI_POLLUTANTS order; pollutants[0].code === dominantPollutant
 * @property {string}  stationName
 * @property {number|null} distanceKm    null for AirNow
 * @property {string}  observedAtIso     'YYYY-MM-DDTHH:mm' in station local wall clock
 * @property {number}  observedEpochMs   UTC epoch ms; readings without parseable time are discarded
 * @property {boolean} isStale           true when age >= 3 h at delivery time
 * @property {boolean} isEstimated       true for OpenAQ, false for AirNow
 * @property {boolean} isPreliminary     true for AirNow, false for OpenAQ
 * @property {'AirNow'|'OpenAQ'} sourceName
 * @property {string|null} upstreamProvider  OpenAQ provider.name as received
 * @property {string|null} licenseName       OpenAQ licenses[0].name as received
 * @property {string}  sourceUrl         'https://www.airnow.gov/' or 'https://explore.openaq.org/locations/{id}'
 */
```

Key contract invariants:

- **Tie-break order (`AQI_POLLUTANTS`):** `['PM2.5', 'PM10', 'O3', 'NO2', 'SO2', 'CO']`.
  Pollutant codes (`label === code`) are never translated.
- **Display units:** `PM2.5` and `PM10` in `µg/m³` (1 decimal), `O3`, `NO2`,
  and `SO2` in `ppb` (whole number), `CO` in `ppm` (1 decimal). AirNow
  pollutant entries carry `value: null` and `unit: null`.
- **Freshness & expiry:** `withFreshness(aqi, nowMs)` returns `null` when
  `nowMs - observedEpochMs > 24 h` (`AQI_MAX_AGE_MS`) and sets `isStale` when
  age `>= 3 h` (`AQI_STALE_MS`). Readings older than 24 h or with unparseable
  timestamps are discarded.
- **Beyond 500:** `aqi` keeps the exact raw integer (e.g. `537`, `607`) for
  sorting and screen-reader accessible names; visible badges, pollutant pills,
  and the top scale tick format values `> 500` through `fmtAqi()` (`_('500+')`).
- **Hostile data defense:** Station names, upstream provider names, and license
  names render as plain `St.Label` text (never markup). `sourceUrl` is built
  from a validated positive safe integer `id`, never copied from API responses.

---

## 3. US EPA AQI rules and source documents

AirNow returns EPA AQI values directly. For OpenAQ v3, `aqi.js` computes an
estimated US EPA AQI locally from the station's latest criteria-pollutant
readings.

### Normative source documents

- **40 CFR Part 58, Appendix G** — *Uniform Air Quality Index (AQI) and Daily
  Reporting* (Table 6 breakpoints, Equation 1, Footnotes 1–4).
- **EPA-454/B-24-002 (May 2024)** — *Technical Assistance Document for the
  Reporting of Daily Air Quality — the Air Quality Index (AQI)* (revises
  PM2.5 breakpoints to `9.0 µg/m³` Good and consolidates Hazardous into a
  single `301–500` segment ending at `325.4 µg/m³` for PM2.5; Table 5 supplies
  the cautionary health statements condensed in `aqi-view.js`).
- **EPA-403/B-26-003 (May 2026)** — Reissue confirming unchanged breakpoints.
- **AirNow Data Exchange Guidelines**
  (`docs.airnowapi.org/docs/DataUseGuidelines.pdf`, August 2025) — Governs the
  credit order ("federal, state, local and tribal air quality agencies, via US
  EPA AirNow") and the mandatory preliminary-data notice.

### Integer quantum breakpoint tables

To eliminate floating-point boundary drift, `aqi.js` stores all breakpoints as
integers in quantum units:

| Pollutant | Quantum | Table unit | Breakpoint rows `[Clo, Chi, Ilo, Ihi]` in quanta |
|---|---|---|---|
| `PM2.5` | `0.1 µg/m³` | `µg/m³` | `[0,90,0,50]`, `[91,354,51,100]`, `[355,554,101,150]`, `[555,1254,151,200]`, `[1255,2254,201,300]`, `[2255,3254,301,500]` |
| `PM10` | `1 µg/m³` | `µg/m³` | `[0,54,0,50]`, `[55,154,51,100]`, `[155,254,101,150]`, `[255,354,151,200]`, `[355,424,201,300]`, `[425,604,301,500]` |
| `CO` | `0.1 ppm` | `ppm` | `[0,44,0,50]`, `[45,94,51,100]`, `[95,124,101,150]`, `[125,154,151,200]`, `[155,304,201,300]`, `[305,504,301,500]` |
| `NO2` | `1 ppb` | `ppb` | `[0,53,0,50]`, `[54,100,51,100]`, `[101,360,101,150]`, `[361,649,151,200]`, `[650,1249,201,300]`, `[1250,2049,301,500]` |
| `SO2` (1 h) | `1 ppb` | `ppb` | `[0,35,0,50]`, `[36,75,51,100]`, `[76,185,101,150]`, `[186,304,151,200]` |
| `SO2` (24 h) | `1 ppb` | `ppb` | `[305,604,201,300]`, `[605,1004,301,500]` |
| `O3` (8 h) | `0.001 ppm` | `ppm` | `[0,54,0,50]`, `[55,70,51,100]`, `[71,85,101,150]`, `[86,105,151,200]`, `[106,200,201,300]` |
| `O3` (1 h) | `0.001 ppm` | `ppm` | `[405,604,301,500]` |

### Calculation and unit-conversion rules

1. **Truncation:** `q = Math.floor(Number((value * perUnit).toPrecision(12)))`
   guards IEEE-754 drift (e.g., `35.5 * 10 === 355`). Non-finite or negative
   values return `null`.
2. **Equation 1 (half-up in integers):**
   `ilo + Math.floor((2 * (ihi - ilo) * (q - lo) + (hi - lo)) / (2 * (hi - lo)))`.
3. **Single Hazardous segment & Beyond-500 extrapolation (Footnote 4):** Each
   pollutant has one Hazardous row (`301–500`). Inputs above the last row's
   `Chi` extrapolate linearly along that last row (e.g., PM2.5 `287.4 -> 424`,
   `325.4 -> 500`, `344.2 -> 537`; PM10 `700 -> 607`).
4. **Snapshot `O3` rule:** `q <= 200` (`<= 0.200 ppm`) uses the 8-h table;
   `201..404` (`0.201–0.404 ppm`) returns `300` to keep single readings
   monotonic; `q >= 405` (`>= 0.405 ppm`) uses the 1-h row (`301–500`) and
   extrapolates above `604`.
5. **Snapshot `SO2` rule (Footnote 3):** For single latest snapshots
   (`averaging = 'snapshot'`), `q >= 305 ppb` caps at `200`. The 24-h rows are
   reached only with `averaging: '24h'` (never passed in v1).
6. **Unit conversion (`normalizeConcentration`):** Unit strings are normalized
   (lowercase, `µ` U+00B5 and `μ` U+03BC to `u`, `³` to `3`, spaces stripped).
   PM accepts only `ug/m3`. Gases convert at 25 °C / 1 atm (`24.45 L/mol`)
   via `ppb = ug/m3 * 24.45 / M` with molar masses `O3: 48.00`, `NO2: 46.01`,
   `SO2: 64.06`, `CO: 28.01` (`mg/m3 = 1000 * ug/m3`; `ppm = ppb / 1000`).
   Any unknown unit returns `null` and the sensor is skipped.
7. **Category index (`aqiCategoryIndex`):** `0–50 -> 1 (Good)`,
   `51–100 -> 2 (Moderate)`, `101–150 -> 3 (Unhealthy for Sensitive Groups)`,
   `151–200 -> 4 (Unhealthy)`, `201–300 -> 5 (Very Unhealthy)`,
   `301+ -> 6 (Hazardous)`.

### OpenAQ station selection

`rankOpenAqStations` discards stations missing `datetimeLast.utc`, older than
24 h, or lacking any criteria-pollutant sensor (`pm25`, `pm10`, `o3`, `no2`,
`so2`, `co`). Mobile stations (`isMobile === true`) are dropped whenever any
stationary station exists. Remaining stations are ordered by
`distanceM + (isMonitor ? 0 : 5000)` (giving regulatory monitors a 5 km
preference) and then by `id`, with haversine distance fallback when `distance`
is omitted.

---

## 4. Failure matrix and logging hygiene

All AQI failures are silent on the forecast card; detailed feedback is shown
only in Preferences (**Data -> Air quality**).

| Trigger | `AqiClient` status | Card behavior | Next attempt |
|---|---|---|---|
| `aqi-provider = 'none'` | `off` | Row removed immediately (`0 px`) | None (zero Secret/HTTP calls) |
| Key missing in keyring, or malformed (not 1–256 printable ASCII characters without spaces after trimming, e.g. a key with a line break written outside Preferences) | `no-key` (Preferences: `invalid`) | Hidden; nothing is sent | Next 30 min cycle or `aqi-credentials-rev` bump |
| Keyring locked / absent | `keyring-locked` / `keyring-unavailable` | Hidden | Each cycle (non-interactive; no prompt, no log spam) |
| HTTP 401 or 403 (or AirNow auth body) | `auth-failed` | Hidden; cache and last-good cleared | Paused until `aqi-credentials-rev` or provider changes |
| HTTP 429 (or AirNow rate-limit body) | `rate-limited` (or `retained` if `< 3 h` last-good) | Last-good if `< 3 h` old, else hidden | `Retry-After` / `x-ratelimit-reset` capped at 6 h, else 30 min then 60 min (never bypassed by manual refresh) |
| Empty response / no station / all readings `> 24 h` old, dated more than 1 h ahead, or above AQI 2000 | `no-coverage` | Hidden | 30 min negative cache (or 5 min on manual refresh) |
| Timeout (10 s), network, 5xx, 3xx redirect, bad JSON | `error` (or `retained` if `< 3 h` last-good) | Last-good if `< 3 h` old, else hidden | 30 min (or 5 min on manual refresh) |
| Reading 3–24 h old | `ok` (`isStale: true`) | Shown with `{hours} h ago` badge | 30 min |
| Older fetch resolves after newer fetch / `invalidate` / `destroy` | `superseded` | Dropped without mutating state | — |

### Error and log redaction rules

- Every failure inside `aqi-client.js` is wrapped into
  `new AqiError(kind, { status, retryAfterSec })` whose message is strictly
  `air quality: <kind>`. It never copies the underlying exception message,
  URL, request headers, or key.
- `weather.js` passes malformed URLs through `redactUrl()` (scrubbing
  `API_KEY=...` to `API_KEY=REDACTED`), and `aqi.js` exports `redactSecrets()`.
- Every AQI request sets `Soup.MessageFlags.NO_REDIRECT` (`getText`'s
  `noRedirect` option), so a 3xx from the provider surfaces as `HttpError`
  instead of carrying `X-API-Key` or `API_KEY=` to another origin.
- `getText` refuses any header value containing CR, LF or NUL before calling
  libsoup, with the fixed message `bad header value: <name>`. libsoup would
  otherwise print the whole rejected value (the key) in a warning.
- Station, provider, license and AirNow reporting-area names pass through
  `aqi.js` `cleanText()`: control and bidi characters removed, whitespace
  collapsed, at most 80 code points (an ellipsis marks a cut). They are
  always rendered as plain text, never markup.
- `extension.js` emits at most one `log()` line on status transitions:
  `Weatherglass: air quality <status>`. AQI code never calls `logError()`.

---

## 5. Keyring rules and why `Secret.Service.get` is banned

### Storage contract (`aqi-secret.js`)

- **Schema:** `dev.vijaybala.weatherglass.AirQualityKey` (`Secret.SchemaFlags.NONE`)
- **Attributes:** `{ application: 'weatherglass@vijaybala.dev', provider: 'airnow' | 'openaq' }`
- **Collection:** `Secret.COLLECTION_DEFAULT`
- **Labels:** `Weatherglass AirNow API key` / `Weatherglass OpenAQ API key`
- **Loading:** `gi://Secret?version=1` is imported dynamically on first use
  and the `Secret.Schema` is cached on the `AqiSecretStore` instance (zero
  module-scope construction, honoring EGO-L-001).
- **Async only:** Callbacks are wrapped in explicit `new Promise(...)`. Every
  `*_sync` Secret method is banned (EGO-X-004), and `Gio._promisify` is not
  called on `Secret`.
- **Error mapping:** Any failure (missing typelib, absent D-Bus service,
  cancelled operation, uninitialised keyring) maps quietly to `unavailable`
  with nothing logged.
- **No key retention in memory or widgets:** `AqiClient` looks up the key as a
  local variable per network fetch and never stores it on `this`. `prefs.js`
  displays `AQI_KEY_MASK` (`16` bullets) when a key exists and never loads the
  stored secret back into `Adw.PasswordEntryRow`.
- **Cleanup:** `AqiSecretStore.cancel()` cancels all pending `Gio.Cancellable`
  handles (named `cancel` rather than `destroy` because `tests/guide.test.mjs`
  bans `.destroy(` in `prefs.js`).

### Non-interactive shell lookups vs. Preferences

| Process | Allowed operations | Flags |
|---|---|---|
| `gnome-shell` (`extension.js`, `aqi-client.js`) | `lookup(id)` only (`interactive: false`) | `Secret.SearchFlags.LOAD_SECRETS` (no `UNLOCK`) |
| Preferences (`prefs.js`) | `lookup(id)` on open/switch; `lookup(id, { interactive: true })` on Test Again; `store(id, key)` on Save and test; `clear(id)` on Confirm Remove | Adds `Secret.SearchFlags.UNLOCK` only on explicit user action |

### Why `Secret.Service.get` and `Secret.password_lookup` are banned

1. **`Secret.Service.get` and `Secret.Collection.for_alias` are banned
   everywhere:** Measured on GNOME Shell / `libsecret`, calling
   `Secret.Service.get(LOAD_COLLECTIONS)` on a D-Bus session without a Secret
   Service provider emits an in-process
   `libsecret-CRITICAL … secret_service_load_collections` message. Because
   `tools/zipcheck.sh` fails on any `CRITICAL` line in the nested-shell log,
   that call breaks certification in minimal/headless sessions. By contrast,
   `Secret.password_search` on a bus without a Secret Service raises a clean
   `GError` ("not provided by any .service files"), which `AqiSecretStore`
   catches and maps to `unavailable` with zero `CRITICAL` output.
2. **`Secret.password_lookup` is banned in the shell process:** Calling
   `Secret.password_lookup` when the login keyring is locked activates
   `org.gnome.keyring.SystemPrompter`, interrupting auto-login users with an
   unsolicited unlock dialog during background weather refreshes. Using
   `Secret.password_search` with `LOAD_SECRETS` and **without** `UNLOCK`
   returns the item with `item.get_locked() === true` and zero prompter
   activations, letting the shell hide the AQI row silently until the user
   unlocks the keyring.

These bans are enforced by source locks in `tests/aqi-secret.test.mjs` and
`tests/aqi-wiring.test.mjs`.

---

## 6. Test seams and automated locks

### Test seams (TC-1 to TC-7)

| Seam | Target | How tests hook it |
|---|---|---|
| **TC-1** | Shell-free module load | `aqi.js`, `aqi-client.js`, `aqi-view.js`, `aqi-secret.js` import no Shell/GTK libraries and load under plain `gjs -m` (`tools/imports-check.mjs`). |
| **TC-2** | Pure math & parsers | `aqi.js` exports `aqiSubIndex`, `normalizeConcentration`, `parseAirNow`, `classifyAirNowBody`, `rankOpenAqStations`, `joinOpenAqLatest`, `buildOpenAqReading`, `withFreshness`, `redactSecrets`, `cleanText`. |
| **TC-3** | HTTP seam | All AQI requests go through `weather.js`'s `getText()` using only `Soup.Session.send_and_read_async`, `msg.add_flags(Soup.MessageFlags.NO_REDIRECT)`, `msg.get_status()`, and `msg.get_response_headers().get_one()`. Unit tests import `tests/soup-mock.mjs` before the module under test; unrouted URLs fail, and each recorded call carries the message `flags`. `tests/http-live.test.mjs` runs `getText` against real libsoup and two loopback `Soup.Server` origins. |
| **TC-4** | Client & validator | `AqiClient` (`resolve`, `invalidate`, `destroy`) and `validateAqiKey` run against the mocked HTTP seam. |
| **TC-5** | Injected clock | `AqiClient({ now })`, `parseAirNow` / `rankOpenAqStations` / `joinOpenAqLatest` (`{ nowMs }`), `withFreshness(aqi, nowMs)`, and `aqiCollapsedModel` / `aqiDrawerModel` (`{ nowMs }`). |
| **TC-6** | Panel & probe harness | `ForecastPanel.setAqi(aqi, { defer })`, `flushAqi()`, `clearAqi()`, plus `card-mode.js` fixture fields `aqi`, `expand`, `units` (with runtime collapse/toggle/accordion/day-switch/containment assertions and `steps.aqi` telemetry). |
| **TC-7** | Keyring seam | `AqiSecretStore({ loadSecret })` injects a fake `Secret` module; `AqiClient.resolve({ getKey })` injects lookup results; real-`libsecret` integration tests run inside `scripts/qa/ext-sandbox.sh`. |

### Unit test suite (`gjs -m`)

All tests run under plain `gjs -m` from `extension/` and are picked up
automatically by `tools/certify.sh`:

| File | Coverage |
|---|---|
| `tests/http.test.mjs` | `getText` headers, cancellation, `redactUrl`, `HttpError` fields, backward compatibility, CR/LF/NUL header refusal, `noRedirect` flag |
| `tests/http-live.test.mjs` | Real libsoup on loopback: default getText follows a cross-origin 302 and forwards `X-API-Key` (control); `noRedirect` stops it; a wrapped key never reaches libsoup or the log. Needs `lo` up (`unshare -rn sh -c 'ip link set lo up && gjs -m tests/http-live.test.mjs'`) |
| `tests/aqi.test.mjs` | All EPA reference vectors (`S1–S4`), truncation, unit conversions, AirNow quirks, OpenAQ ranking & join, tie-breaking, freshness, future-dated and above-2000 readings, `cleanText` on third-party names |
| `tests/aqi-client.test.mjs` | All failure modes, cache/back-off/force timing with injected clock, request budget, zero traffic when off, canary-key redaction, malformed keys never sent, `NO_REDIRECT` on every request, 6 h back-off ceiling |
| `tests/aqi-secret.test.mjs` | `SearchFlags` per mode, status mapping, dynamic-import failure, source locks against `*_sync` / `Service.get` / `Collection.for_alias` |
| `tests/aqi-view.test.mjs` | All 73 copy-spec msgids (72 new + `Off`) verbatim with `TRANSLATORS` comments, raw-integer accessible names above 500, all 9 `AQI_KEY_STATES` |
| `tests/aqi-card.test.mjs` | Unified stack order, single `_expandedKey` slot, `palette: 'dense'`, literal stylesheet tokens, parity-gated glass tokens intact |
| `tests/aqi-prefs.test.mjs` | Provider IDs sourced from `aqi.js`, stable GTK widget names, no `.destroy(` |
| `tests/aqi-wiring.test.mjs` | Non-awaited `_resolveAqi`, inline cleanup in `destroy()`, status-only logging (no `logError`), shell-path keyring bans |
| `tests/guide.test.mjs` | Schema keys & compiled schema parity, module-list completeness across all 7 build/harness lists, description mirror, `TRANSLATORS` extraction, `aqi.js` in `CHAINING_EXEMPT` |

Tests use fixed canary keys (`QA0AIRNOW0CANARY0KEY0c3f1a9e27b54` and
`QA0OPENAQ0CANARY0KEY0e8d2b6f41a07`) and assert zero occurrences in every
thrown message and captured log.

---

## 7. Running the `scripts/qa/ext-*` helpers

Worker-safe QA helpers live under `scripts/qa/` with an `ext-` prefix (full
reference and safety rules in
[`../../scripts/qa/README-extension.md`](../../scripts/qa/README-extension.md)).
Always run them against a topic worktree (`REPO`), never the live main
checkout, and keep scratch outputs outside the repo (for example
`$FLOCKIT_SCRATCH_DIR` or `/tmp`).

### Keyring and Xvfb sandbox (`ext-sandbox.sh` + `ext-noservice.conf`)

```bash
# Unlocked, locked, uninitialised, or absent Secret Service on a private D-Bus session
"$REPO/scripts/qa/ext-sandbox.sh" --keyring=unlocked -- true
"$REPO/scripts/qa/ext-sandbox.sh" --keyring=locked -- true
"$REPO/scripts/qa/ext-sandbox.sh" --keyring=uninitialised -- true
"$REPO/scripts/qa/ext-sandbox.sh" --keyring=absent -- true

# Persist sandbox HOME/XDG across two runs (e.g., store while unlocked, then test locked lookup)
SB="/tmp/wgqa-kr-keep"
"$REPO/scripts/qa/ext-sandbox.sh" --keyring=unlocked --gsettings=keyfile --keep="$SB" -- <store-cmd>
"$REPO/scripts/qa/ext-sandbox.sh" --keyring=locked   --gsettings=keyfile --keep="$SB" -- <lookup-cmd>
rm -rf "$SB"
```

### Real Preferences UI driver (`ext-prefs-driver.mjs`)

Boots the real `extension/prefs.js` inside an `Adw.PreferencesWindow` under
plain `gjs -m` and Xvfb (copy `extension/` to a scratch dir first and compile
schemas there so the worktree stays clean):

```bash
COPY="/tmp/wgqa-prefs-ext/weatherglass@vijaybala.dev"
rm -rf "$COPY" && mkdir -p "$(dirname "$COPY")"
cp -r "$REPO/extension" "$COPY"
glib-compile-schemas "$COPY/schemas"

"$REPO/scripts/qa/ext-sandbox.sh" --xvfb --keyring=unlocked -- \
  gjs -m /path/to/driver-script.mjs "$COPY"
```

### Headless card rendering and differential verification (`ext-shell-cards.sh`)

Serializes headless `gnome-shell` boots with `flock /tmp/opencode/wg-shell.lock`,
always copies `extension/` to a throwaway `/tmp` directory, and never mutates
checked-in goldens:

```bash
# Structural render of selected slugs (no fatal probe error, zero JS ERROR lines)
"$REPO/scripts/qa/ext-shell-cards.sh" bless /tmp/wgqa-cards \
  aqi-c3-airnow-stack-s2 aqi-c4-openaq-solid-light-expanded

# Differential verification against base commit f7f1e2f and the 32-slug manifest
"$REPO/scripts/qa/ext-shell-cards.sh" diff \
  --base f7f1e2f \
  --manifest "$REPO/scripts/qa/ext-golden-manifest-108.txt" \
  /tmp/wgqa-cards-diff
```

`diff` exits `0` only when the changed set matches the 26 `# [rebless]` slugs,
the new set matches the 6 `# [new]` slugs, no slug disappeared, and all 73
other slugs render pixel-identically to base on the same host.

### User-space GNU gettext bootstrap (`ext-gettext.sh`)

On workers without `xgettext` / `msgmerge` / `msgfmt` on `PATH`:

```bash
eval "$("$REPO/scripts/qa/ext-gettext.sh" /tmp/wgqa-gettext)"
cd "$REPO/extension" && bash tools/i18n-build.sh
```

### Worker QA safety rules

- Never run `kill $(pgrep -x gjs)` or unscoped `pkill gjs` / `pkill gnome-shell`
  on a shared host; use `ext-sandbox.sh` and its runtime-dir reaper.
- Never run two headless shell boots concurrently; always serialize through
  `ext-shell-cards.sh` (`/tmp/opencode/wg-shell.lock`).
- Never run `tools/shell-golden.sh card bless` in a worker worktree, and never
  run `install.sh` or write to `~/.local/share/gnome-shell/` or real dconf
  from a QA run.
- Never use real API keys in worker QA runs.

---

## 8. Operator gates (OG-1 to OG-3)

Worker runs establish structural and differential proof, but final golden
blessing, host certification, and live keyring/API verification happen on the
operator's GNOME 51.1 host.

### OG-1 — Golden bless on the operator host (GNOME 51.1)

The authorized 32-slug manifest lives at
[`../../scripts/qa/ext-golden-manifest-108.txt`](../../scripts/qa/ext-golden-manifest-108.txt):

- **26 `# [rebless]` slugs:** `advisory-neutral`, `advisory-orange`,
  `advisory-red`, `advisory-yellow`, `advisory-stack`, plus all 21 `i18n-*`
  locale cards (each renders a collapsed level-2 advisory, restyled by DEC-7's
  unified dark stack).
- **6 `# [new]` slugs:** `aqi-c3-airnow-stack-s2`,
  `aqi-c4-openaq-solid-light-expanded`, `aqi-c6-beyond-500`,
  `aqi-accordion-adv-to-aqi`, `aqi-rtl-ar`, `aqi-de-usg-wrap`.

Run from `extension/` on the operator host (never in a worker worktree):

```sh
cd extension
bash tools/shell-golden.sh card bless $(grep -v '^#' ../scripts/qa/ext-golden-manifest-108.txt)
```

Visually inspect all 32 PNGs in `tools/golden/shell/`, commit the bless with
its rationale, and then confirm all 105 cards pass (proving the other 73
non-advisory goldens remain byte-identical):

```sh
bash tools/shell-golden.sh card check all
```

### OG-2 — Host certification and parity boundary

```sh
cd extension && bash tools/certify.sh   # must print CERTIFIED (including zipcheck and shexli)
cd .. && python3 scripts/check-design-parity.py
git diff --stat f7f1e2f -- app shared extension/painter.js extension/sky.js extension/moon.js
```

`certify.sh` must print `CERTIFIED`, `check-design-parity.py` must exit `0`,
and the diff stat across `app`, `shared`, and the three byte-synced art files
must be empty.

### OG-3 — Live session walk

Install the build, perform one logout/login, and verify live:

1. **Provider Off (default):** zero AQI requests, zero keyring access, 0 px
   card footprint.
2. **AirNow and OpenAQ with real keys:** save, test, and remove keys in
   **Preferences -> Data -> Air quality**; confirm `dconf dump /org/gnome/shell/extensions/weatherglass/`
   contains no key material; check collapsed row, compact drawer, single-open
   accordion with active advisories, and future-day hiding.
3. **Locked login keyring at boot:** log in with a locked keyring and confirm
   no system unlock prompt appears and the AQI row stays silently hidden until
   the keyring is unlocked.

Version bumping, all-declared-shells certification
(`tools/certify-all-shells.sh`), and EGO upload remain part of the release
ritual in [`../skills/weatherglass-release/SKILL.md`](../skills/weatherglass-release/SKILL.md).

---

## 9. Deliberate v1 divergence from `app/`

Per DEC-2, v1 scopes all product changes exclusively to `extension/` (zero
files touched under `app/`, `shared/`, `extension/painter.js`,
`extension/sky.js`, or `extension/moon.js`). Two temporary divergences exist
between the extension and the standalone GTK4 app until v2:

1. **No Air Quality in `app/` yet:** The standalone app does not fetch or
   display AQI in v1. Keeping `aqi.js`, `aqi-client.js`, `aqi-view.js`, and
   `aqi-secret.js` shell-free lets v2 reuse the exact math, adapters, view
   models, and keyring store while adding multi-city staggered throttling in
   `app/src/coordinator.js`.
2. **Advisory slab styling:** The extension uses the unified dense dark-glass
   advisory recipe (`extension/stylesheet.css` `.aw-adv-s0`..`.aw-adv-s3`,
   `extension/animation.js` `WARNING_LEVEL_RGB_DENSE` with `palette: 'dense'`,
   and the single-open accordion). `app/data/style.css` retains its existing
   advisory styles (`.alerts-list row.adv-s*`, `image.adv-icon-s*`, which are
   not parity-gated) until v2 aligns both surfaces and updates `app/README.md`.

---

## 10. Follow-ups and tracked items

| ID | Scope | Target |
|---|---|---|
| **FU-1** | After the sibling `app/` feature merges, update repo-root `docs/ARCHITECTURE.md` (add the four AQI modules and scope "public and keyless" to weather/advisories/location), `docs/DESIGN_SYSTEM.md` §3.1/§3.3 and `docs/design-system.json` (Option B advisory rows, AQI badge/slab tokens, `aqi-strip` and `api-key-group` components), and `docs/QA_ENV.md` + `.flockit/qa-env.json` (register the `scripts/qa/ext-*` helpers). These six files were intentionally untouched in this branch to avoid colliding with the sibling feature. | Docs & Knowledge, post-merge |
| **FU-2** | Evaluate an `St.ScrollView` fallback capped at popup `max-height` for `.aw-alerts` on short displays (768 px / 900 px height when 3 advisories + `+N more` + an open AQI drawer reach ~894–918 px). | Separate spike |
| **FU-3** | Standalone GTK4 app parity: import `aqi.js`, `aqi-client.js`, and `aqi-view.js` unchanged into `app/`, add multi-city request staggering, restyle `app/data/style.css` advisories to match the unified dark stack, and document the change in `app/README.md`. | v2 |

Implemented deviations recorded from the design pass:

- **Dev-A:** When the active advisory list changes, `_expandedKey` resets only
  if it currently holds an advisory id; an open AQI drawer stays open so
  background advisory updates do not shift the card under the user.
- **Dev-B:** The Preferences API key row uses an explicit suffix `Gtk.Button`
  (`aqi-key-apply`) plus `entry-activated` so the `Save and test` tooltip and
  accessible label work consistently across libadwaita 1.4–1.9 without relying
  on `Adw.EntryRow`'s private apply child.

---

## 11. Ready release-note paragraph

> **Optional air quality and unified advisory stack:** Weatherglass can now
> display today's air quality index, US EPA category, main pollutant, health
> guidance, and pollutant breakdown from US EPA AirNow or OpenAQ. Air quality
> is optional and off by default; when enabled in **Preferences -> Data -> Air
> quality**, your own free personal API key is kept only in your GNOME keyring
> and sent directly from your machine to the provider you chose. On the
> forecast card, weather advisories now open one at a time in a single
> accordion and share one consistent dark style with the optional air quality
> row across every backdrop style.
