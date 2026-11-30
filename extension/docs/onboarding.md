# Developer Onboarding — How Weatherglass Works

The mental model behind the code: how the extension gets loaded and
lives inside the shell, and how weather data flows from three forecast
providers, four advisory sources and an optional air quality provider
into an animated card. Workflow commands live in
[`CONTRIBUTING.md`](../CONTRIBUTING.md); the release ritual lives in
[`skills/weatherglass-release/SKILL.md`](../skills/weatherglass-release/SKILL.md).
This document deliberately owns neither — it owns the *shape*.

## Module map

Everything ships flat at the extension root — GNOME extensions are
plain ES modules loaded into the shell's GJS process. "Runs in" says
which process imports the module: the shell, the preferences window,
or both. A module that both import must stay free of `St`, `Clutter`
and shell `resource://` imports on one side and of `Gtk` / `Adw` on
the other.

| File | Runs in | Responsibility |
|------|---------|----------------|
| `extension.js` | shell | Entry point: the `Extension` subclass, `WeatherIndicator` (the panel button), `WeatherCoordinator` (weather + AQI fetch scheduling), `SystemThemeWatcher` (dark mode, shell-surface variant, accent, clock format), accent palette |
| `weather.js` | both | All weather network I/O: `getText()` (the single HTTP helper) and its module-private JSON wrapper `get()`, `HttpError`, `redactUrl`, three forecast provider adapters, four advisory source adapters (`ALERT_SOURCES`) with their parsers, `WeatherClient`, auto-location chain (GeoClue → IP), consent desktop-entry, the WMO table and scene/sun/day-slice pure helpers |
| `aqi.js` | both | Shell-free air quality contract, US EPA AQI calculator, unit normalization, AirNow / OpenAQ v3 parsers, `AqiError`, and secret redaction |
| `aqi-client.js` | both | Shell-free AirNow and OpenAQ v3 HTTP adapters, `AqiClient` cache/back-off/auth-pause state machine, and `validateAqiKey` |
| `aqi-view.js` | both | Shell-free gettext string table (all air quality msgids as `N_()` literals) and card / Preferences view models (`AqiPanelState`, `AqiPrefsController`) |
| `aqi-secret.js` | both | Shell-free async `libsecret` keyring wrapper (`AqiSecretStore`) over dynamically imported `gi://Secret?version=1` |
| `menu.js` | shell | `ForecastPanel` (the card, unified advisory + AQI accordion stack), `SkyArea` (animated backdrop), `ChartArea` (hourly chart or pill view), `AqiFlowWidget` (wrapping pollutant chips) |
| `chart.js` | both | Hourly painting (`paintChart`, `paintHourlyPills`), ink referee exports (`pickInk`, `judgeInk`), morph math (`lerp`, `morphPair`, `ease`) |
| `painter.js` | both | Card/icon surface painting (`paintWeather`); ground-aware ink decisions; the one glyph legibility bar (`GLYPH_INK_BAR`) |
| `ink-policy.js` | shell | WCAG contrast geometry over sampled glyph boxes (internal math) |
| `sky.js` | both | Sky backdrop painting (`paintSky`), palettes, surface sampling (`sampleSky`, `bodyOf`), and the optional ground scenes (`resolveFloorScene`) |
| `moon.js` | both | Real lunar-phase geometry (almanac-searched, not fabricated) |
| `animation.js` | shell | `WeatherIcon` and `WarningIcon` (with `palette: 'dense'` for card advisories) |
| `theme.js` | shell | Pure dark/light verdicts (`resolveIsDark`, `resolveShellDark`) so the unit locks can pin them without a shell |
| `prefs.js` | prefs | Preferences window — a separate process (see below), including the live preview and the Air quality key lifecycle group |

### Who holds whom

```mermaid
classDiagram
    direction LR

    class Extension {
        <<GNOME base class>>
        +enable()
        +disable()
        +getSettings()
    }
    class AnimatedWeatherExtension {
        -_indicator
        -_sheet
    }
    class WeatherIndicator {
        <<PanelMenu.Button>>
        -_settings
        -_coordinator
        -_panel
        -_icon
        -_alertIcon
        -_themeWatcher
    }
    class WeatherCoordinator {
        -_client
        -_aqi
        -_secrets
        -_data
        +fetch(force)
        +requestManualRefresh()
        +refreshAqi()
        +isStale()
        +restartTimer()
        +destroy()
    }
    class WeatherClient {
        +providerId
        +model
        +fetch()
        +detectLocation()
        +geocode()
    }
    class WeatherProvider {
        <<abstract>>
        +forecast()*
        +parse()*
    }
    class AqiClient {
        +resolve()
        +invalidate()
        +destroy()
    }
    class AqiSecretStore {
        +lookup()
        +store()
        +clear()
        +cancel()
    }
    class ForecastPanel {
        <<plain class, owns one actor>>
        +render(state)
        +setAqi()
        +flushAqi()
        +clearAqi()
    }
    class SkyArea {
        <<timer lives while mapped>>
    }
    class ChartArea
    class AqiPanelState
    class WeatherIcon
    class WarningIcon
    class SystemThemeWatcher
    class GSettings {
        <<gschema XML, compiled per install route>>
    }
    class Keyring {
        <<libsecret, one item per AQI provider>>
    }
    class AnimatedWeatherPrefs {
        <<prefs.js, separate process>>
    }

    AnimatedWeatherExtension --|> Extension
    AnimatedWeatherExtension --> WeatherIndicator : enable creates, disable destroys
    WeatherIndicator *-- WeatherCoordinator
    WeatherIndicator *-- ForecastPanel
    WeatherIndicator *-- WeatherIcon
    WeatherIndicator *-- WarningIcon
    WeatherIndicator *-- SystemThemeWatcher
    ForecastPanel *-- SkyArea
    ForecastPanel *-- ChartArea
    ForecastPanel *-- AqiPanelState
    WeatherCoordinator *-- WeatherClient
    WeatherCoordinator *-- AqiClient
    WeatherCoordinator *-- AqiSecretStore
    WeatherClient o-- WeatherProvider : lazy singletons via providerFor
    WeatherProvider <|-- OpenMeteoProvider
    WeatherProvider <|-- MetNorwayProvider
    WeatherProvider <|-- NoaaNwsProvider
    WeatherIndicator ..> GSettings : reads, reacts to changed, writes live-scene keys
    AnimatedWeatherPrefs ..> GSettings : reads and writes
    AqiSecretStore ..> Keyring : non-interactive lookup in the shell
    AnimatedWeatherPrefs ..> Keyring : stores, validates, removes keys
```

The lazy-singleton edge is load-bearing: providers are classes at
module scope, instantiated on first use — constructing them at import
time is precisely what EGO-L-001 forbids. `ForecastPanel` is a plain
JavaScript class, not a GObject: it builds its actor tree once and
every look change (`setStyle`, `setDark`, `setAccent`, …) restyles and
repaints that tree in place.

---

## Part 1 — How the extension is loaded

### What "loaded" means

There is no daemon, no subprocess, no IPC for the main surface.
`gnome-shell` runs a GJS (JS + GObject-introspection) runtime; an
extension is ES modules **imported into the shell's own process** and
a class whose `enable()`/`disable()` the shell calls. Every bug class
follows from that: a synchronous disk read in your code stalls *the
whole compositor's UI thread*; a forgotten `timeout_add` source outlives
your objects. These are exactly what the EGO review rules police
(EGO-X-004, EGO-L-001, EGO-L-004 — `BEST-PRACTICES.md` records how each
one bit us).

### Install routes and the schema gotcha

Settings live in a GSettings schema (`schemas/*.gschema.xml`), which
GSettings can only read **compiled**. Who compiles depends on the
install route — and the zip deliberately ships **XML only**
(EGO-P-006, enforced by `tools/package.sh`):

| Route | Who compiles `gschemas.compiled` |
|-------|--------------------------------|
| extensions.gnome.org website | **EGO compiles server-side** when serving the tree |
| Extensions app (GNOME 45+) | The app, locally, on install |
| `gnome-extensions install` / checkout `./install.sh` | You must — the compile step is in `install.sh` |
| `gnome-shell` at login | **Nobody. The shell never compiles user-extension schemas.** |

Also login-relevant: the shell applies EGO-served extension *updates*
at session start on a pure version comparison, so a local build must
carry an **installed** metadata version above the served one or the
next login overwrites it. `install.sh` does this itself (it stamps
`"version": 99` into the installed copy and clears
`extension-updates/`); the release skill, step 4, owns the commands
for a release verification install.

### Boot sequence

```mermaid
sequenceDiagram
    autonumber
    participant U as User
    participant S as gnome-shell (GJS)
    participant ES as extensionSystem
    participant X as AnimatedWeatherExtension
    participant I as WeatherIndicator

    U->>S: login
    S->>ES: scan ~/.local/share/gnome-shell/extensions/
    ES->>ES: read metadata.json (uuid, shell-version, settings-schema)
    ES->>ES: import ES modules (cached per process!)
    Note over ES: module import must construct NOTHING (EGO-L-001), providers are lazy
    ES->>X: new + enable()
    X->>I: new WeatherIndicator(extension)
    I->>I: getSettings(), theme watcher, coordinator, icons, panel
    I->>I: connect menu open-state-changed and settings changed
    I->>I: ensureDesktopEntry() when auto-location is on
    I->>I: coordinator.fetch(true) and restartTimer()
    X->>S: Main.panel.addToStatusArea(uuid, indicator)
    X->>S: load stylesheet.css
    U->>I: click panel icon, popup opens (SkyArea maps, timer starts)
    Note over I: close menu, SkyArea unmaps, timer stops
    U->>S: logout / extension disabled
    S->>X: disable(), unload stylesheet, indicator.destroy()
    Note over X: every main-loop source removed (EGO-L-004), destroy() paths inline the removes
```

The GJS module cache is per-process: code changes need a
**logout/login**, which is why the ritual never toggles a running
session (a runtime toggle races `destroy` and can wedge the extension
in `ERROR` until the next login).

### Two processes, two halves

The *surface* (icon, menu, painting) runs inside the shell process.
`prefs.js` runs in a **separate** process (the Extensions app spawns
it). The two halves share exactly two channels:

- **GSettings**, in both directions. Preferences take effect live
  because `WeatherIndicator` connects `settings.connect('changed', …)`
  and routes every key through `_onSetting()`. The shell also writes:
  `live-scene`, `live-night` and `live-temp` publish what the card is
  showing so the preferences preview can mirror it. The shell also
  honours a transient `preview-scene` key (the panel icon demos that
  scene for 12 s, then the shell clears the key), but no shipped
  module writes it today — only `tools/nested-test.sh` sets it.
- **The desktop keyring**, for air quality API keys only. `prefs.js`
  stores, validates and removes keys, then increments
  `aqi-credentials-rev` in GSettings; that bump is the only signal the
  running shell gets to look the key up again. No key material ever
  reaches GSettings.

---

## Part 2 — How weather data is fetched

### Shape of the pipeline

```mermaid
sequenceDiagram
    autonumber
    participant T as Timer / trigger
    participant C as WeatherCoordinator
    participant W as WeatherClient
    participant P as Provider adapter
    participant A as Advisory sources
    participant H as getText helper in libsoup

    Note over T: first fetch at enable, refresh source, menu open when stale, settings change, refresh button, 60 s error retry
    T->>C: fetch(force)
    alt busy
        C->>C: coalesce into refetchPending (forced calls only)
    else idle
        C->>W: fetch auto, lat, lon, countryCode, placeName
        opt auto-location
            W->>W: detectLocation (cached fix, TTL 30 min)
        end
        par forecast
            W->>P: forecast(latitude, longitude, days, model)
            P->>H: GET provider endpoint
            H-->>P: body text, 200 only, 15 s timeout
            P->>P: parse - pure, unit-testable
            P-->>W: normalized current, daily, hourly
        and advisories
            W->>A: fetchAlerts(lat, lon, ctx) over ALERT_SOURCES
            A-->>W: merged alerts plus alertsCoverage, never throws
        end
        W-->>C: data plus alerts, detectedName and coords
        C->>C: store data, stamp lastFetch
        C->>C: onData to panel and icon
        C-)C: _resolveAqi(lat, lon), not awaited
        C->>C: onError logs and retries in 60 s
    end
```

Every provider returns **one normalized shape** — the UI never learns
which API answered (the contract is documented above
`WeatherProvider` in `weather.js`):

```js
{
  current: { temp, feels, code /* WMO int */, isDay, humidity,
             precip, wind, windDeg, uv, visibility, cape, intensity, timeIso },
  daily:   [{ date, code, tmax, tmin, precipProb, sunrise, sunset, uv, windMax }],
  hourly:  { time[], temp[], precipProb[], wind[], code[], isDay[] },
}
```

`WeatherClient.fetch()` then adds `alerts`, `alertsCoverage`,
`detectedName`, `latitude` and `longitude` around it. Values come back
**canonical metric** (degC, km/h, mm/h); display converts. Anything
unit-testable without a network stub lives in `parse()` — the fetch
half is a few `await get()` calls deep.

The scene the card and icon animate is not the raw WMO code:
`deriveScene()` also reads visibility and CAPE (fog under 1 km of
visibility, storm and hail from convective energy with liquid
precipitation), because the default provider's code almost never
emits those on its own.

### The three providers

| id | Endpoint(s) | Requests | Quirks worth knowing |
|----|-------------|----------|----------------------|
| `open-meteo` (default) | `api.open-meteo.com/v1/forecast` | 1 (2 on model fallback) | `om-model` setting passes `models=`; a model-specific failure re-requests without it; hourly and daily arrays are trimmed at the model's horizon so nulls never reach the chart; also serves the prefs city search (`geocoding-api.open-meteo.com`) |
| `met-norway` | `api.met.no/weatherapi/locationforecast/2.0/complete` | 1 | **Rejects generic user agents (403)** — `getText()`'s UA carries the identification + contact their policy demands; no daily section, so daily rows are bucketed from the timeseries |
| `noaa-nws` | `api.weather.gov` | 3 to 5 | `/points/lat,lon`, then `forecastHourly` and `forecast` in parallel, then best-effort `observationStations` → nearest station's `/observations/latest` (the first hourly period stands in when no observation answers); NWS text codes → WMO via `nwsTextToWmo()`; a 4xx on `/points` becomes "US locations only" |

Adding a provider is one subclass, one `PROVIDERS` entry, the
`provider` gschema choice and the preferences combo; nothing else in
the extension learns it exists.

### Advisories ride beside the forecast

Official warnings are a separate layer, not a forecast variable. Each
source in `ALERT_SOURCES` is an adapter with a network `fetch()` and a
pure `parse()`; all four run on **every** fetch, in parallel with the
forecast, whichever forecast provider is selected. Each resolves to
`{ alerts, outcome }` and never rejects, so a dead advisory feed means
no rows, never no weather.

| Source id | Endpoint | How it decides the point is its territory |
|-----------|----------|-------------------------------------------|
| `noaa-nws` | `api.weather.gov/alerts/active?point=` | Answers HTTP 400 outside the US |
| `met-norway` | `api.met.no/weatherapi/metalerts/2.0/current.json` | Empty collection outside Norway |
| `eccc-canada` | `geo.weather.gc.ca/geomet` (WFS `Current-Alerts`) | Bounding-box gate before any request |
| `meteoalarm` | `feeds.meteoalarm.org` legacy Atom feed per country | Needs a country code in `METEOALARM_FEEDS`; up to five matches are enriched with their full CAP text |

`mergeAlerts()` folds the lists into one normalized alert shape
(documented above `SEVERITY_LEVEL` in `weather.js`). There is no
per-day query: a day view is an overlap filter (`alertsForDay`) over
the alerts already held, and the panel's warning badge is
`alertsWithinHours(…, 24)`. The MeteoAlarm country code comes from the
`location-country-code` setting: the cached auto-location fix keeps
only coordinates and a name.

### One HTTP helper

All HTTP goes through `getText()` in `weather.js`: one `Soup.Session`
per call, async `send_and_read_async`, 15 s default timeout,
200-or-reject, `session.abort()` in `finally`. Weather callers use the
module-private `get()`, which is `getText()` plus `JSON.parse`; the
MeteoAlarm feeds and the air quality adapters call `getText()`
directly. A non-200 rejects with `HttpError` (carrying `status`,
`retryAfter`, `rateLimitReset`); keyed callers pass `headers`, a
`cancellable` and `noRedirect` so a 3xx can never carry a key to
another origin, and `redactUrl()` scrubs `API_KEY=` values out of any
error text. Nothing is ever cached on disk — the privacy claim in the
manifest is a code fact, and the unit tests lock the parsers against
recorded fixtures (no request leaves the host in tests).

### The auto-location chain

Coordinates, when `auto-location` is on, are *also* a fetch chain —
with honest failure modes because GNOME's consent agent famously does
not prompt for extension-registered clients (that's
[`upstream-report-geoclue.md`](../upstream-report-geoclue.md) Report A):

```mermaid
flowchart TD
    A[detectLocation] --> B{"cached fix under 30 min?"}
    B -- yes --> Z[return cached fix]
    B -- no --> C{"GeoClue eligible? backoff elapsed"}
    C -- yes --> D["Geoclue.Simple EXACT, desktopId dev.vijaybala.weatherglass"]
    D -- fix within 5 s --> E[street-level fix, no name]
    D -- denial / timeout / no typelib --> F[IP lookup]
    C -- "still backing off, 30 min up to 24 h" --> F
    F --> G[ipinfo.io] -- fails --> H[ipapi.co]
    E --> I["labelFix: BigDataCloud reverse geocode names the fix"]
    G --> J[city name from the IP payload]
    H --> J
    I --> Z2[cache fix, TTL 30 min]
    J --> Z2
```

`labelFix()` is cosmetic and never fails a detection: with the
geocoder down the menu keeps saying "My location". While GeoClue keeps
working, no IP endpoint is contacted at all.

The consent story ties the two parts together: the desktop entry
(`ensureDesktopEntry`, async read per EGO-X-004) exists so GeoClue's
standard GNOME prompt can *name* the extension when the shell agent
does service it. It is written at enable and whenever `auto-location`
turns on, and removed when the setting turns off or the extension is
disabled.

### Coordinator timing contract

| Trigger | Timing |
|---------|--------|
| Enable | immediate forced fetch |
| Refresh source | `restartTimer()` arms a **one-shot** `PRIORITY_LOW` source for `refresh-minutes` (5–120, default 15) at construction and whenever the setting changes; it fires one forced fetch |
| Menu opened | immediate fetch iff `isStale()` (older than the interval) |
| Location, place name, country code, `auto-location` or `units` changed | 250 ms debounce, then a forced fetch |
| Provider / model switch | immediate forced fetch |
| Refresh button on the card | `requestManualRefresh()`: forced fetch, and the next air quality resolve is marked forced |
| `aqi-provider` or `aqi-credentials-rev` changed | `refreshAqi()`: air quality only, no weather fetch |
| `show-temperature` or `windy-threshold` changed | re-render from held data, no fetch |
| Error | retry in 60 s; GeoClue separately backs off 30 min → 24 h |
| Concurrent `fetch(force)` while busy | coalesced into one trailing fetch |

`WeatherCoordinator` owns **all** its `timeout` sources and removes
them inline in `destroy()` — the pattern the review engine accepts.

One thing to know before touching this: `restartTimer()` and
`scheduleRetry()` both arm a one-shot source on the same
`_refreshTimerId`, and no fetch path re-arms it. Once that source has
fired, the next refresh comes from a menu open on stale data, a
settings change, the refresh button, or the 60 s retry after a failed
fetch — there is no repeating timer behind the panel reading.

### Air quality pipeline

Optional air quality (US EPA AirNow and OpenAQ v3, off by default via
`aqi-provider = 'none'`) runs **beside** the weather pipeline, never
inside it:

- `WeatherCoordinator.fetch()` paints the weather forecast first and then
  fires `_resolveAqi(data.latitude, data.longitude)` without awaiting it.
  An air quality failure hides the AQI row silently (or keeps the last
  good reading while it is under 3 h old) and never touches the weather
  error path or panel icon.
- `AqiClient.resolve()` is the whole state machine: off resets
  everything without touching keyring or network; an observation cache
  answers for 30 min per provider and rounded coordinate; a manual
  refresh lowers that gate to 5 min but never bypasses a 429 back-off
  or an auth pause; each network attempt has a 10 s deadline and one
  `Gio.Cancellable`, both dropped in `destroy()`.
- The four AQI modules (`aqi.js`, `aqi-client.js`, `aqi-view.js`,
  `aqi-secret.js`) are **shell-free** (no `St`, `Clutter`, `Gtk`, `Gdk`,
  or `Adw` imports), so both the shell process and `prefs.js` import them
  safely, plain `gjs -m` unit tests load them directly, and `app/` can
  reuse them in v2.
- All HTTP requests reuse `weather.js`'s `getText()` helper. API keys
  live exclusively in the desktop keyring (`AqiSecretStore`): the shell
  process performs only non-interactive lookups (`Secret.password_search`
  without `UNLOCK`), while `prefs.js` owns interactive validation,
  storage, and removal and increments `aqi-credentials-rev` in GSettings
  so the running shell refreshes live.
- `ForecastPanel` renders the neutral dark-glass AQI row last in the
  unified `.aw-alerts` single-open accordion, on the Today view only
  (`setAqi()` defers appear/disappear while the menu is open;
  `flushAqi()` applies parked updates on open/close; `clearAqi()`
  removes the row when set to Off).

See [`air-quality.md`](air-quality.md) for the complete architecture,
normalized reading contract, US EPA AQI math and source documents,
failure matrix, keyring rules, test seams, QA helpers, operator gates,
and v1 divergences.

---

## Part 3 — The render side in brief

Painting is cairo on `St.DrawingArea` subclasses: `WeatherIcon` for
the panel and the day tiles, `SkyArea` (11 scenes from `sky.js`
palettes: sun, moon, partly, cloud, fog, rain, snow, sleet, hail,
storm, wind) behind the card, `ChartArea` for the hourly view. The
ink referee (`chart.js` + `ink-policy.js`) samples the painted ground
and picks ink by measured WCAG contrast — day-family glyphs on bright
grounds, glow family on mid/dark — which is what the golden lock pins.

Three settings reshape the card without rebuilding it: `menu-style`
(`animated` sky, `solid` wash, or `accent`, where `SkyArea` paints
nothing and the shell theme's own popup background shows through),
`hourly-view` (`chart`, `gauge-pills`, or the default `rich-pills`),
and the optional ground scenes (`sky-floor`, off by default, with
`sky-floor-scene` choosing hills, beach, chalet, koi, frogs or `auto`
by weather).

Animation sources live only while their actor is mapped. Each area
starts its `timeout` from a `notify::mapped` handler and removes it on
unmap, with an inline belt-and-braces remove on destroy; the removal
is inlined because the review engine reads disposal literally. Two
switches gate them independently: `animate` drives the panel icon's
clock (5 fps for calm scenes, 10 fps for precipitation and wind; the
icon is mapped whenever the panel shows it), and `animate-menu` drives
the sky loop (20 fps, menu open only), the chart morph and the pill
scroll. `ForecastPanel` itself owns three more sources — chart morph,
pill scroll, and a 20 s city clock that runs only while the card is
mapped — all removed inline in its `destroy()`.

## Part 4 — Where truth lives

- **Unit locks** — `tests/*.test.mjs` under `gjs -m` (parsers,
  advisories, geometry, ink policy, theme verdicts, the HTTP helper
  against a mocked and a loopback libsoup, the air quality suites, and
  the guide/file-role locks incl. the description mirror and
  command-placement rules).
- **Pixel truth** — the scenario matrix is graded by contrast per
  promise; the **golden lock** renders every fixture as real St widgets
  in a disposable headless shell and diffs it against its blessed
  render in `tools/golden/shell/` (99 at this writing) with a zero
  changed-pixel budget. It is host-gated: the goldens bake in the
  blessed machine's shell and font stack. Changing a golden is a bless
  ceremony requiring **operator approval** (the EGO screenshots *are*
  the goldens).
- **Package truth** — `zipcheck` boots the real zip in a nested
  shell; **`shexli`** — the EGO reviewer's own engine — runs as a
  certify stage. `CERTIFIED` from `tools/certify.sh` means all of it
  stood up on the host shell; a release additionally owes
  `tools/certify-all-shells.sh` for every major in `shell-version`.
- **Motion truth** — `tools/film.sh` casts the demo video from the
  same nested-shell widgets (the video *is* generated, not recorded).
- **Sandboxed QA** — the `scripts/qa/ext-*` helpers at the repo root
  run the extension against a private D-Bus session, a sandboxed
  keyring and a headless shell; `air-quality.md` documents each one.

Read `BEST-PRACTICES.md` before your first PR — it is the distilled
review corpus, corrected the same day any claim in it turns out to be
wrong (see its git history for the honesty receipts).
