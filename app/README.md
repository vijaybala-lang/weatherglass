# WeatherGlass 1.0

A standalone multi-city weather app for GNOME, written in **GJS** (GTK 4 +
Libadwaita), modeled on the [WeatherGlass GNOME Shell
extension](https://extensions.gnome.org/extension/6126/weatherglass/) — same
name, same byte-synced procedural Cairo sky and icon brain, and the same
three keyless weather providers, extended for **saved cities, My Location,
warm caching, and responsive desktop/narrow navigation**.

No build step, no packaging, no dependencies beyond what a Fedora/GNOME
desktop already provides: `gjs`, GTK 4, libadwaita ≥ 1.6, libsoup 3.

## Features

- **Multiple cities, My Location & Organize mode** — a sidebar of saved places
  (searched cities via Open-Meteo geocoding or raw lat/lon coordinates) plus an
  optional pinned **My Location** row (GeoClue → IP fallback → reverse geocode).
  Filter with `Ctrl+F`, enter Organize mode (`Ctrl+Shift+O`) to drag or
  keyboard-reorder (`Alt+Up` / `Alt+Down`), and remove immediately with a 5 s
  **Undo** toast (`Adw.ToastOverlay`).
- **Three keyless providers & 8 Open-Meteo NWP models** — choose **Open-Meteo**
  (Best match, ECMWF IFS, ECMWF IFS 0.25°, DWD ICON, NOAA GFS, GEM global, JMA,
  UK Met Office), **MET Norway**
  (CC BY-SA 4.0), or **NOAA National Weather Service** (US locations, with
  automatic Open-Meteo fallback and honest attribution for non-US cities).
  Weather advisories are pulled from NWS, MET Alerts, Environment Canada (ECCC),
  and MeteoAlarm.
- **Procedural animated icons & sky backdrop** *(byte-synced with the extension)* —
  zero bitmap weather assets. Supports all three backdrop styles (**Animated sky**,
  **Solid wash**, **System theme**), 6 ground-scene thumbnails (Auto, Pastoral
  hills, Cape Cod beach, Mountain chalet, Koi pond, Lotus pond), independent
  **Animate sky** and **Animate icons** switches (zero idle repaints when both
  are off), and toggleable text emboss.
- **Adaptive ink & WCAG AA furniture** — open-sky text, tabs, and chart ink are
  judged as families against the composited ground (gradient + sun/moon disc +
  glass), while sky cards, sidebar, plates, and advisory slabs meet WCAG AA
  across all reference skies (`app/tests/t0-contrast.js`).
- **Interactive hourly zone (Chart · Rich · Gauge)** — smooth Temperature /
  Precipitation / Wind curves with a hover, drag, and keyboard (`Left`/`Right`/
  `Home`/`End`) crosshair readout pill, plus Rich and Gauge hourly pill strips
  with narrow 44 px steppers.
- **8-day planner & solar/moon tiles** — selecting a day swaps the details section
  to `<Day>'s details`, collapses current conditions to a `Now in <City>` strip,
  and re-skins the window sky; the Daylight and Moon tiles paint a live solar arc
  and phase-accurate moon disc.
- **Preferences (`Ctrl+,`) & responsive narrow layout** — 3-page
  `Adw.PreferencesDialog` (General, Appearance, Data + Clear cache),
  `Adw.Breakpoint` collapse at `max-width: 600sp` with 44 px Back/Menu/Close
  plates (`Alt+Left` pops back), full RTL mirroring, and a canonical keyboard
  shortcuts dialog (`Ctrl+?` — covering `Ctrl+N`, `Ctrl+R`/`F5`, `Ctrl+,`,
  `Ctrl+F`, `Ctrl+Shift+O`, `Ctrl+1..9`, `Alt+Left`, `Alt+Up`/`Down`, `Escape`,
  and chart `Left`/`Right`/`Home`/`End`).
- **Warm cache & graceful degradation** — `~/.cache/weatherglass/cache.json`
  paints recent forecasts immediately while refreshing in the background; failed
  refreshes keep last-good data under a stale banner, and cold failures show a
  Try-Again view.
- **Internationalization readiness** — WeatherGlass 1.0 ships English UI strings
  wrapped in gettext (`_()` / `N_()`), verified by `app/tests/t0-i18n-audit.js`,
  with a pure-GJS POT extractor (`app/tools/extract-pot.js`) maintaining
  `app/po/weatherglass.pot`.

## Run

```sh
./bin/weatherglass          # or: gjs -m src/main.js
```

## Install (launcher + app grid entry)

```sh
./install.sh                # symlinks ~/.local/bin/weatherglass, desktop entry, icon
./uninstall.sh              # reverses it (keeps your city list)
```

## Configuration & cache

Config v2 is stored at `~/.config/weatherglass/config.json` (auto-migrated from
v1, atomic writes, corrupt-file backup + recovery toast):

```json
{
  "version": 2,
  "cities": [
    { "id": "…", "name": "Bengaluru", "admin1": "Karnataka",
      "country": "India", "countryCode": "IN",
      "latitude": 12.9716, "longitude": 77.5946, "timezone": "Asia/Kolkata" }
  ],
  "activeCityId": "…",
  "autoLocation": false,
  "units": "metric",
  "hourFormat": "auto",
  "refreshMinutes": 15,
  "windyThresholdKmh": 30,
  "backdropStyle": "animated",
  "animateSky": true,
  "animateIcons": true,
  "skyFloor": false,
  "skyFloorScene": "auto",
  "hourlyView": "chart",
  "conditionStrip": "icons",
  "textEmphasis": "normal",
  "textEmboss": true,
  "provider": "open-meteo",
  "omModel": "best_match",
  "window": { "width": 1040, "height": 740, "maximized": false }
}
```

Forecast cache v1 lives at `~/.cache/weatherglass/cache.json` (48 h forecast
TTL, cached NOAA NWS point verdicts with 7 d in-coverage / 30 d out-of-coverage
lifetimes, and last My Location fix; clearable in Preferences → Data).

## Architecture

```
src/
├── main.js          entry — gjs -m src/main.js
├── application.js   Adw.Application, CSS, theme/clock/font watchers, bus
├── window.js        responsive split view (600sp), window sky, ToastOverlay, plates
├── sidebar.js       city list, My Location row, filter, Organize + drag/keyboard reorder
├── citypage.js      hero, advisories, 8-day planner, KPI tiles, footer
├── hourlyzone.js    Chart / Rich / Gauge switcher, crosshair readout, narrow steppers
├── hourly-pills.js  Rich & Gauge hourly pill Cairo renderers
├── chart.js         pure paintChart() renderer + HourlyChart widget
├── astro.js         solar arc and moon phase tiles
├── glyph.js         GTK wrappers for byte-synced painter/sky + frame ticker
├── painter.js, moon.js, sky.js   byte-synced design brain from extension/
├── ink.js, fontname.js, tokens.js adaptive ink, desktop UI font, tokens
├── addcity.js       debounced geocoder search + submit-only lat/lon dialog
├── prefs.js         3-page Adw.PreferencesDialog + 6 Cairo ground thumbnails
├── shortcuts.js     canonical SHORTCUTS table, Adw.ShortcutsDialog, About (1.0.0)
├── undo.js          5 s Undo buffer for Organize city removal
├── coordinator.js   warm-cache paint + serialized multi-city refresh cycles
├── store.js         Config v2 JSON store (migrates v1, atomic writes)
├── cache.js         CacheStore v1 (forecasts, nwsPoints, myLocation)
├── location.js      LocationService (GeoClue → IP fallback → reverse geocode)
├── providers/       contract, index, open-meteo (8 models), met-norway, noaa-nws
├── alerts.js, geocode.js, wmo.js, almanac.js, timezone.js, format.js, weather.js
└── http.js, clock.js, bus.js, i18n.js, startup.js
data/style.css, data/*.desktop.in   (WEATHERGLASS_DATADIR overrides)
data/icons/          rendered app icons — regenerate: cd app && gjs -m tools/branding-icon.mjs
po/                  POTFILES.in + weatherglass.pot (gjs -m tools/extract-pot.js)
```

## Development checks

All automated suites run offline with deterministic fixtures and isolated
`HOME` / `XDG_*` sandboxes:

```sh
bash scripts/qa/app-t0.sh               # 22 hermetic headless suites (logic, tokens, contrast, i18n)
bash scripts/qa/app-t1.sh               # live-GTK4 suites under isolated Xvfb + D-Bus
gjs -m app/tools/extract-pot.js --check # verify app/po/weatherglass.pot freshness
python3 scripts/check-design-parity.py  # cross-product parity gate
```

For a report-only live-network canary against real endpoints, run
`bash scripts/qa/app-t1.sh --live t1-live-canary.js`.

## Credits

- Weather model, icon vocabulary, sky engine, and chart behavior: the
  WeatherGlass GNOME Shell extension lineage.
- Forecast, geocoding & advisory data: [Open-Meteo](https://open-meteo.com/)
  (CC BY 4.0), [MET Norway](https://www.met.no/) (CC BY-SA 4.0),
  [NOAA National Weather Service](https://www.weather.gov/),
  Environment and Climate Change Canada (ECCC), and MeteoAlarm.

License: GPLv3.
