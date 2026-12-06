# WeatherGlass — System Architecture

Monorepo-level architecture guide, grounded in the tree at commit `0a74029`.
It covers how the three source trees relate and where each responsibility
lives. It does not repeat the deep dives that already exist:

- Extension internals (class graph, boot sequence, fetch pipeline, auto-location
  chain): `extension/docs/onboarding.md`
- Workflow rules (worktrees, commit identity, no-push): `AGENTS.md` and
  `extension/AGENTS.md`
- Release ritual: `extension/skills/weatherglass-release/SKILL.md`

## What this repo ships

Two products that share one design brain:

| Product | Path | Runtime | Identity |
|---|---|---|---|
| GNOME Shell extension | `extension/` | ES modules imported into the `gnome-shell` GJS process (Shell 45–51) | uuid `weatherglass@vijaybala.dev`, GPL-2.0-or-later, published on extensions.gnome.org (EGO) |
| Standalone multi-city app | `app/` | GJS + GTK 4 + Libadwaita + libsoup 3, single-instance `Adw.Application` | app id `dev.vijaybala.weatherglassapp`, GPLv3 |

There is no backend, no database, no build step, and no package manager
manifest. Both products are plain GJS modules that call public keyless weather
APIs directly from the user's machine.

## Tech stack

- **Language/runtime:** JavaScript ES modules on GJS (`gjs -m`). Tooling
  scripts are Bash and Python 3.
- **Extension UI:** `St` / `Clutter` widgets, Cairo painting on
  `St.DrawingArea`, `stylesheet.css`, an `Adw` preferences window in a separate
  process.
- **App UI:** GTK 4 + Libadwaita, Cairo drawing, `app/data/style.css`.
- **Network:** libsoup 3, JSON over HTTPS, 15 s timeout.
- **Settings & cache:** GSettings schema (extension); JSON config v2 + forecast cache v1 (app).
- **i18n:** gettext in both products — 21 compiled languages in `extension/po/` (`extension/locale/`), and English-only 1.0 strings in `app/src/` extracted to `app/po/weatherglass.pot` via `app/tools/extract-pot.js`.

## Directory map

```
AGENTS.md                 monorepo workflow rules (worktrees, identity, no push)
README.md                 project overview
scripts/
  check-design-parity.py  design CI gate across extension / shared / app
  qa/app-t0.sh            hermetic headless T0 runner (22 suites)
  qa/app-t1.sh            isolated Xvfb + D-Bus live-GTK4 T1 runner
shared/
  art/                    archive of the synced design brain:
                          icon-render.mjs, painter.js, moon.js, sky.js
extension/                the Shell extension, flat at its root (EGO zips are self-contained)
  extension.js            Extension subclass, panel indicator, fetch coordinator, theme watcher
  weather.js              all network I/O, provider adapters, advisories, location chain, scene picker
  menu.js                 ForecastPanel (the card), SkyArea, ChartArea
  chart.js                chart painting, ink referee exports, morph math
  painter.js              glyph kit and ground-aware ink decisions
  ink-policy.js           WCAG contrast geometry
  sky.js                  animated sky: palettes, particles, ground scenes
  moon.js                 lunar phase geometry
  animation.js            WeatherIcon panel icon frame driver
  theme.js                system dark/light verdict
  prefs.js                Adw preferences window (separate process)
  stylesheet.css          card and panel styling, glass tokens
  metadata.json           uuid, shell-version list, integer version
  schemas/                GSettings schema XML
  po/, locale/            translations
  tests/                  unit locks and matrix renderers
  tools/                  certify gates, golden harness, packaging, QA containers
  skills/                 release and demo-video playbooks
  docs/onboarding.md      extension architecture deep dive
app/                      the standalone app (1.0.0)
  bin/weatherglass        launcher
  src/                    application modules + providers/ (see below)
  data/                   style.css, desktop entry template, icon ladder
  po/                     POTFILES.in, weatherglass.pot (extracted template)
  tests/                  T0 headless suites, T1 live-GTK4 suites, fixtures, perf
  tools/                  branding-icon.mjs, capture-fixtures.sh, extract-pot.js
docs/design/              HTML design mocks (panel, sky, icons, advisories)
```

## System diagram

```mermaid
flowchart LR
    subgraph EXT["extension/ in gnome-shell process"]
        XE["extension.js<br/>indicator + coordinator"]
        XW["weather.js<br/>providers, alerts, location"]
        XM["menu.js<br/>card, sky, chart"]
        XP["prefs.js<br/>separate process"]
        GS[("GSettings schema")]
    end
    subgraph APP["app/ GTK4 process"]
        AA["application.js + window.js + sidebar.js"]
        AC["coordinator.js + cache.js + location.js"]
        AW["providers/* + alerts.js + geocode.js"]
        AP["citypage.js + hourlyzone.js + chart.js + prefs.js"]
        CF[("config.json + cache.json")]
    end
    subgraph BRAIN["synced design brain"]
        SB["painter.js, moon.js, sky.js<br/>icon-render.mjs"]
    end
    API["Public keyless APIs"]

    XE --> XW
    XE --> XM
    XP --> GS
    GS --> XE
    XW --> API
    AA --> AC
    AC --> AW
    AA --> AP
    AA --> CF
    AW --> API
    XM --> SB
    AP --> SB
```

## The shared design brain

The extension is the source of truth for visuals. Three files exist in three
places and must stay byte-identical:

| File | Owner | Byte-clone | Archive |
|---|---|---|---|
| `painter.js` | `extension/painter.js` | `app/src/painter.js` | `shared/art/painter.js` |
| `moon.js` | `extension/moon.js` | `app/src/moon.js` | `shared/art/moon.js` |
| `sky.js` | `extension/sky.js` | `app/src/sky.js` | `shared/art/sky.js` |

Rules enforced by `scripts/check-design-parity.py`:

1. `app/src/{painter,moon,sky}.js` equals the extension file byte for byte.
   Edit the extension copy, then sync the clone.
2. The `shared/art/` copy matches the extension below the
   `SYNCHED DESIGN BRAIN` marker comment (only the header differs).
3. `shared/art/icon-render.mjs` matches `extension/tools/icon-render.mjs`
   above the `OUTPUT EMISSION` marker. The app imports the shared copy
   directly; the extension keeps its own because the EGO zip must be
   self-contained.
4. Glass tokens (the slab, hover, and selected `rgba(...)` literals) in
   `extension/stylesheet.css` must appear in `app/data/style.css`.
5. `app/src/citypage.js` must not reintroduce `SLAB_`, `HOVER_`, or `GLASS_`
   mirror constants, and no day-tile hover or `:checked` rule may key off
   `.ink-light` / `.ink-dark`.

Run `python3 scripts/check-design-parity.py` after touching any of these files.

The app wraps the cloned painter through `app/src/glyph.js` (GTK icon and
backdrop widgets, shared frame ticker) and ports the ink referee into
`app/src/ink.js`.

## Extension architecture

Summary only; `extension/docs/onboarding.md` has the class diagram and
sequence diagrams.

- **Lifecycle:** the shell imports the modules and calls `enable()` /
  `disable()`. Module top level constructs nothing. `disable()` undoes
  everything. These are EGO review rules, distilled in
  `extension/BEST-PRACTICES.md` and machine-checked by
  `extension/tests/guide.test.mjs`.
- **Two processes:** the panel surface runs inside `gnome-shell`; `prefs.js`
  runs in its own process and talks to the surface only through GSettings.
- **Data flow:** `WeatherCoordinator` (in `extension.js`) schedules fetches,
  coalesces concurrent requests, and retries after 60 s on error.
  `WeatherClient` (in `weather.js`) resolves location and delegates to a
  provider adapter. All HTTP goes through one `get()` helper.
- **Rendering:** `WeatherIcon` paints the panel icon; `SkyArea` paints the
  animated backdrop; `ChartArea` paints the hourly chart. Animation timers
  exist only while the actor is mapped.
- **Adaptive ink:** text and glyph colors are chosen by measured WCAG contrast
  against the sampled ground. The glyph legibility bar has one home,
  `painter.GLYPH_INK_BAR`.
- **Module cache:** GJS caches extension modules per shell process. Code
  changes need a logout/login to take effect in a live session.

### Normalized forecast shape

Every provider adapter returns the same structure, in canonical metric units.
Display code converts.

```js
{
  current: { temp, feels, code, isDay, humidity, precip, wind, windDeg,
             uv, visibility, cape, intensity, timeIso },
  daily:   [{ date, code, tmax, tmin, precipProb, sunrise, sunset, uv, windMax }],
  hourly:  { time[], temp[], precipProb[], wind[], code[], isDay[] },
}
```

### Scene selection

A WMO weather code is the primary signal. Physical overrides read from the
same response: CAPE ≥ 1200 J/kg with liquid precipitation gives storm, CAPE ≥
2500 gives hail, visibility below 1 km when dry gives fog, and wind at or above
the threshold (default 30 km/h, `windy-threshold` key) over a calm scene gives
wind. The scene vocabulary is sun, moon, partly, cloud, fog, wind, rain, sleet,
snow, hail, storm.

## App architecture

| Module | Role |
|---|---|
| `src/main.js` | entry point |
| `src/application.js` | `Adw.Application`, CSS loading, theme/clock/font watchers, bus wiring |
| `src/window.js` | responsive `Adw.NavigationSplitView` (600sp breakpoint), window sky, `Adw.ToastOverlay`, plates, actions |
| `src/sidebar.js` | city list, pinned My Location row, filter bar, Organize mode (drag + Alt+Up/Down + immediate remove) |
| `src/citypage.js` | hero, advisories, 8-day planner + preview swap, KPI tiles, solar arc & moon tiles, attribution footer |
| `src/hourlyzone.js` | Chart / Rich / Gauge switcher, hover/drag/keyboard crosshair readout, narrow 44 px steppers |
| `src/hourly-pills.js` | Rich and Gauge hourly pill Cairo renderers |
| `src/chart.js` | `paintChart()` renderer and `HourlyChart` widget |
| `src/astro.js` | solar arc (`makeSolarArcTile`) and moon phase (`makeMoonTile`) tiles |
| `src/glyph.js` | GTK wrappers around the cloned painter/sky, shared frame ticker (`0` ticks when animations off) |
| `src/ink.js` | adaptive ink verdicts (`judgeInk`, `contrastSafe`, `lineInk`) |
| `src/fontname.js` | resolves desktop UI font from `org.gnome.desktop.interface font-name` (fallback `Cantarell`) |
| `src/tokens.js` | shared app-side design/timing/contrast constants |
| `src/addcity.js` | `Adw.Dialog` geocoder search (350 ms debounce, suffix clear button, `Adw.Spinner`) + submit-only lat/lon entry |
| `src/prefs.js` | 3-page `Adw.PreferencesDialog` (General, Appearance with 6 Cairo ground-scene thumbnails, Data) |
| `src/shortcuts.js` | canonical `SHORTCUTS` table, `applyAccels()`, `Adw.ShortcutsDialog`, `Adw.AboutDialog` (`1.0.0`) |
| `src/undo.js` | 5 s single-slot Undo buffer for Organize city removal |
| `src/coordinator.js` | `Forecasts`: warm-cache paint, serial multi-city refresh cycle (0.6 s stagger, 60 s retry), provider invalidation |
| `src/store.js` | `Config`: Config v2 JSON store (migrates v1 → v2, atomic writes, corrupt backup, `window` geometry) |
| `src/cache.js` | `CacheStore`: `cache.json` v1 (48 h forecast TTL, NWS point verdicts 7 d in / 30 d out, `myLocation`, in-memory `path: null` mode) |
| `src/location.js` | `LocationService`: GeoClue → IP fallback (`ipinfo.io` / `ipapi.co`) → BigDataCloud reverse geocode |
| `src/providers/*` | `contract.js`, `index.js`, `open-meteo.js` (8 NWP models), `met-norway.js`, `noaa-nws.js` (non-US fallback) |
| `src/alerts.js` | NWS, MET Alerts, Environment Canada (ECCC), and MeteoAlarm CAP advisory parsers |
| `src/geocode.js` | Open-Meteo city search client |
| `src/wmo.js`, `src/almanac.js`, `src/timezone.js`, `src/format.js` | WMO 4677 → scene mapping, UTC-instant NOAA solar almanac, IANA city-local time (`GLib.TimeZone`), unit/time formatters |
| `src/http.js`, `src/clock.js`, `src/bus.js`, `src/i18n.js`, `src/startup.js` | test-injectable transport/clock seams, typed event bus, gettext wrapper, startup latency marks |
| `src/weather.js` | backwards-compatible facade re-exporting provider, alert, geocode, WMO, and format helpers |

The app reaches parity with the extension on providers (Open-Meteo + 8 models,
MET Norway, NOAA NWS), advisories, auto-location (GeoClue → IP cascade), ground
scenes, backdrop styles, and adaptive ink, while extending to multiple saved
cities, warm disk caching, Organize + Undo, and a responsive collapsed layout.
App 1.0 ships English UI strings wrapped in `_()` / `N_()` with an extracted
template at `app/po/weatherglass.pot`.

## Persistence and configuration

There is no database and there are no migrations.

**Extension — GSettings** (`extension/schemas/org.gnome.shell.extensions.weatherglass.gschema.xml`):

| Group | Keys |
|---|---|
| Location | `auto-location`, `location-latitude`, `location-longitude`, `location-name`, `location-country-code` |
| Data | `provider`, `om-model`, `refresh-minutes`, `units`, `windy-threshold` |
| Panel | `show-temperature`, `show-icon`, `animate` |
| Card | `menu-style`, `animate-menu`, `sky-floor`, `sky-floor-scene`, `hourly-view`, `condition-strip`, `condition-pos`, `hour-format`, `text-emphasis`, `text-emboss` |
| Transient state | `preview-scene`, `live-scene`, `live-night`, `live-temp` |

The EGO zip ships schema XML only. `extension/install.sh` compiles the schema
for checkout installs; the shell never compiles it at login.

**App — JSON config v2** at `~/.config/weatherglass/config.json` (auto-migrates
v1 → v2 with a one-time `.v1.bak`, atomic writes, backs up corrupt JSON):
`version: 2`, `cities[]` (`id`, `name`, `admin1`, `country`, `countryCode`,
`latitude`, `longitude`, `timezone`), `activeCityId`, `autoLocation`, `units`,
`hourFormat`, `refreshMinutes`, `windyThresholdKmh`, `backdropStyle`,
`animateSky`, `animateIcons`, `skyFloor`, `skyFloorScene`, `hourlyView`,
`conditionStrip`, `textEmphasis`, `textEmboss`, `provider`, `omModel`, and
`window` (`width`, `height`, `maximized`).

**App — JSON forecast cache v1** at `~/.cache/weatherglass/cache.json`: stores
serialized `{ entries, nwsPoints, myLocation }` (48 h forecast TTL for warm
first paint, recomputing IANA offsets across DST and pruning expired alerts/past
days on hydration; `nwsPoints` grid coverage verdicts cached 7 d in-coverage /
30 d out-of-coverage; `CacheStore({ path: null })` runs purely in memory for
tests). City-local clocks are computed from `clock.now()` plus the city's IANA
zone via `GLib.TimeZone` (`app/src/timezone.js`), while solar geometry always
takes UTC instants (`app/src/almanac.js`). The extension does not cache
forecasts on disk.

## External APIs

All endpoints are public and keyless.

| Purpose | Endpoint | Used by |
|---|---|---|
| Forecast | `api.open-meteo.com/v1/forecast` | extension, app |
| City search | `geocoding-api.open-meteo.com/v1/search` | extension prefs, app |
| Forecast | `api.met.no/weatherapi/locationforecast/2.0` | extension, app |
| Forecast and alerts | `api.weather.gov` | extension, app |
| Alerts | `api.met.no/weatherapi/metalerts/2.0` | extension, app |
| Alerts | `geo.weather.gc.ca/geomet` (Environment Canada) | extension, app |
| Alerts | `feeds.meteoalarm.org` (CAP feeds) | extension, app |
| IP location | `ipinfo.io`, fallback `ipapi.co` | extension, app |
| Reverse geocode | `api.bigdatacloud.net` | extension, app |

MET Norway rejects generic user agents; the `get()` helper's user agent carries
the identification its policy requires.

## Build, run, and verify

Follow the worktree rule in `AGENTS.md` before editing: never write code in
the main checkout.

| Task | Command |
|---|---|
| Run the app | `cd app && gjs -m src/main.js` (or `./bin/weatherglass`) |
| Install the app launcher | `cd app && ./install.sh` |
| Install the extension locally | `cd extension && ./install.sh`, then log out and back in |
| App headless T0 suite (22 suites) | `bash scripts/qa/app-t0.sh` |
| App live-GTK4 T1 suite (isolated Xvfb) | `bash scripts/qa/app-t1.sh` |
| App i18n POT check | `gjs -m app/tools/extract-pot.js --check` |
| Extension syntax gate | `cd extension && gjs -m tools/syntax-check.mjs` |
| One extension unit suite | `cd extension && gjs -m tests/<name>.test.mjs` |
| Full extension gate | `cd extension && bash tools/certify.sh` (done only when it prints `CERTIFIED`) |
| All declared shells | `cd extension && bash tools/certify-all-shells.sh` |
| Design parity | `python3 scripts/check-design-parity.py` |
| Rebuild translations | `cd extension && bash tools/i18n-build.sh` |
| Build the EGO zip | `cd extension && bash tools/package.sh` (writes `dist/`) |

The repository has no hosted CI configuration; the gates above run locally.
Test strategy and fixtures are described in `docs/QA.md`.

## Known documentation drift

Found while writing this guide; worth fixing at the source:

- `shared/README.md` lists only `art/icon-render.mjs` and a reserved
  `tokens/` directory. `shared/art/` also holds `painter.js`, `moon.js`, and
  `sky.js`, and `shared/tokens/` does not exist.
- Golden counts differ between docs (47, 48, 51). `extension/tools/golden/shell/`
  holds 99 PNGs at this commit.
