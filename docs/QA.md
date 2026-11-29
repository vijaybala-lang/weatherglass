# WeatherGlass — QA & Testing Handbook

How to verify changes in this monorepo, grounded in the tree at commit
`0a74029`. Release-specific steps (version bump, upload, live gate) live in
`extension/skills/weatherglass-release/SKILL.md` and are not repeated here.

## Ground rules

These come from `AGENTS.md` and `extension/AGENTS.md`:

- Work in a topic-branch worktree, never in the main checkout.
- Kill running app instances before UI suites: `kill $(pgrep -x gjs)`. A
  running app absorbs the single-instance handshake and the suite passes
  without testing anything.
- Tamper-test every new check: make it fail once before trusting it.
- Re-verify scripted file edits with a read or grep.
- Every fixed bug gets a named regression lock in `extension/tests/`.
- Changing a golden image is a bless ceremony that needs operator approval.
- A live extension session does not reload code. Visual confirmation in the
  real shell needs a logout/login by the operator.
- After a build, restore translation churn with `git checkout -- po/` before
  committing.

## Test layers

```mermaid
flowchart TD
    A["Syntax and import graph"] --> B["Unit locks<br/>tests/*.test.mjs"]
    B --> C["Scenario matrix<br/>pixel-graded contrast"]
    C --> D["Card previews and coverage grid"]
    D --> E["Motion frames"]
    E --> F["Golden lock<br/>headless gnome-shell, byte diff"]
    F --> G["Package and zipcheck<br/>nested shell boots the real zip"]
    G --> H["shexli<br/>EGO review engine"]
    H --> I{"All green?"}
    I -- yes --> J["CERTIFIED"]
    I -- no --> K["NOT CERTIFIED"]
```

`extension/tools/certify.sh` runs these stages in this order. It exits with the
number of failed stages and prints `CERTIFIED` only when all are green.

## Commands

### Extension (run from `extension/`)

| Scope | Command | Needs |
|---|---|---|
| Parse every source | `gjs -m tools/syntax-check.mjs` | gjs |
| Import graph | `gjs -m tools/imports-check.mjs` | gjs |
| One unit suite | `gjs -m tests/<name>.test.mjs` | gjs |
| Scenario matrix | `gjs -m tests/scenarios.mjs` then `python3 tools/certify-pixels.py` | gjs, Python with PIL |
| Coverage grid | `gjs -m tools/card-demo.mjs --coverage` then `python3 tools/certify-pixels.py --grid tools/out/demo` | same |
| Motion frames | `gjs -m tests/motion-frames.mjs` then `python3 tools/certify-pixels.py --motion tools/out/motion` | same |
| Golden lock | `bash tools/shell-golden.sh card check all` | host gnome-shell |
| Re-bless goldens | `bash tools/shell-golden.sh card bless <slug>` | operator approval |
| Package and boot proof | `bash tools/package.sh` (runs `tools/zipcheck.sh`) | gnome-shell, gettext |
| EGO static analyzer | `tools/shexli-check.sh` | shexli (skips when the engine is not found) |
| Full gate | `bash tools/certify.sh` | all of the above |
| Every declared shell | `bash tools/certify-all-shells.sh` | podman, for Fedora guests |
| Prefs smoke | `gjs -m tools/prefs-smoke.mjs` | display, network |
| Nested shell scenario | `bash tools/nested-test.sh` | gnome-shell |
| Hover styling dump | `tools/hover-check.sh` | gnome-shell |
| Compare two screenshots | `tools/shot-diff old.png new.png` | Python with PIL |
| Dead code sweep | `python3 tools/dead-code-sweep.py` | Python |

Host-gated stages skip rather than fail when `gnome-shell` is absent. When the
golden lock does run, a fatal probe report or zero expanded slugs is a failure.

### App (run from repo root or `app/`)

| Scope | Command | Notes |
|---|---|---|
| Full headless T0 gate | `bash scripts/qa/app-t0.sh` | runs all 22 hermetic headless suites (isolated `HOME` / `XDG_*`, zero network) |
| Full live-GTK4 T1 gate | `bash scripts/qa/app-t1.sh` | runs all 10 offline live-GTK4 suites under isolated `xvfb-run` + `dbus-run-session` (`ui-integration.js`, `t1-addcity.js`, `t1-citypage.js`, `t1-hourly.js`, `t1-idle.js`, `t1-journeys.js`, `t1-location-startup.js`, `t1-prefs.js`, `t1-shell.js`, `t1-sidebar.js`) |
| Single T1 suite | `bash scripts/qa/app-t1.sh t1-prefs.js` | runs one named T1 suite in its own sandbox |
| Unit & lock suites (`t0-*`) | `gjs -m app/tests/t0-<name>.js` | `alerts`, `almanac`, `astro`, `cache`, `chart`, `city-time`, `config`, `contrast`, `coordinator`, `fontname`, `i18n-audit`, `location`, `nws-classifier`, `providers`, `seams-lint`, `seams`, `timezone`, `undo` |
| Headless smoke & tokens | `gjs -m app/tests/smoke.js`, `gjs -m app/tests/design-tokens.js`, `gjs -m app/tests/chart-render.js` | included in `scripts/qa/app-t0.sh` |
| i18n POT freshness | `gjs -m app/tools/extract-pot.js --check` | verifies `app/po/weatherglass.pot` matches `app/po/POTFILES.in` |
| Live network canary (report-only) | `bash scripts/qa/app-t1.sh --live t1-live-canary.js` | **report-only** (excluded from default `app-t1.sh`); boots against live providers |
| Sky renders & paint cost | `gjs -m app/tests/sky-preview.js`, `gjs -m app/tests/perf-sky.js` | visual review (`app/tests/out/sky-*.png`) and CPU paint throughput |

### Cross-product

| Scope | Command |
|---|---|
| Design parity | `python3 scripts/check-design-parity.py` |

Run it after touching `painter.js`, `moon.js`, `sky.js`, `icon-render.mjs`,
`extension/stylesheet.css`, `app/data/style.css`, or `app/src/citypage.js`.

## Extension unit suites

All run under plain `gjs -m` with the micro runner in `tests/harness.mjs`. No
shell and no network.

| Suite | What it locks |
|---|---|
| `alerts.test.mjs` | advisory parsers against trimmed live NWS and MET payloads |
| `chart.test.mjs` | chart geometry through the real `paintChart` (the Kilimanjaro plateau case) |
| `guide.test.mjs` | EGO review-guideline token rules over shipped modules, plus file-role locks |
| `ink.test.mjs` | WCAG luminance space and the ink verdicts it drives |
| `location.test.mjs` | GeoClue labels, IP payload shapes, GeoClue backoff |
| `provider.test.mjs` | provider `parse()` when data ends early or skips a variable |
| `scene.test.mjs` | WMO code to scene for day and night, formatting, sun almanac, day slicer |
| `theme.test.mjs` | system dark/light verdict, including the GNOME 50 missing-key case |

`scenarios.mjs` and `motion-frames.mjs` are renderers, not suites: they write
images and manifests that `tools/certify-pixels.py` grades.

## Fixtures and goldens

- **Parser fixtures** are inline in the test files, trimmed from recorded API
  payloads.
- **Card fixtures** live in `extension/tools/harness/probe@vijaybala.dev/card-mode.js`.
  The harness boots a disposable headless gnome-shell on its own D-Bus session
  and data directories, and renders the real `ForecastPanel` from a fixture
  state object. No provider is involved.
- **Goldens** live in `extension/tools/golden/shell/<slug>.png`. Families at
  this commit: `cov-*` (scene coverage by day, night, golden hour, moon phase),
  `i18n-*`, `advisory-*`, `style-*`, `hourly-*`, and named city cards. The
  comparison is byte-exact on the blessing host. The extension README gallery
  displays these same files.
- **Foreign shells:** `extension/tools/qa/` holds a Fedora container recipe.
  `run-old-shell.sh` certifies the built zip on another GNOME major (Fedora N
  carries GNOME N+6). Goldens are graded structurally there; pixel differences
  are reported, not failed.

## Environment variables

| Variable | Effect |
|---|---|
| `WEATHERGLASS_DATADIR` | overrides the app's data directory (`style.css`, desktop entry) |
| `WG_SHELL_BUDGET`, `WG_SHELL_THRESHOLD` | golden diff tolerance; default budget is 0. Intended for a second blessed machine only |
| `WG_PROBE_*` | internal to the golden harness (`shell-golden.sh` sets them) |
| `WG_FILM_*` | demo video casting (`tools/film.sh`) |
| `WG_SHEXLI` | used by `tools/shexli-check.sh` to locate the analyzer |
| `QA_SHELL_LABEL` | labels a foreign-shell QA run |

## Output locations

| Path | Content |
|---|---|
| `extension/tools/out/certify/` | scenario matrix images and manifests |
| `extension/tools/out/cards/`, `tools/out/demo/` | card previews and coverage grid |
| `extension/tools/out/motion/` | motion frames |
| `extension/dist/` | the packaged zip |
| `app/tests/out/` | app sky renders |
| `/tmp/opencode/` | nested-shell logs (`nested.log`, `hover.log`) |

`tools/out/` and `dist/` are git-ignored.

## Critical flows to verify

### Extension

1. Panel icon and temperature appear after login; the icon scene matches
   current conditions and animates when `animate` is on.
2. Opening the menu shows the card: header, animated sky, hourly chart, eight
   day tiles. Closing it stops the animation timer.
3. Chart tabs switch between temperature, precipitation, and wind with a morph.
4. Selecting a day tile re-targets the chart; hover and selected states are
   visible in all three menu styles (sky, solid, accent) in light and dark.
5. Provider switch (Open-Meteo, MET Norway, NOAA NWS) triggers an immediate
   refetch and the card renders the same layout.
6. Location: auto-detect on, auto-detect off with a searched city, and manual
   coordinates.
7. Advisories: rows under the header expand and collapse; severity dots land on
   overlapped days; stacks overflow correctly.
8. Preferences apply live: units, hour format, text emphasis, condition strip,
   ground scenes, panel icon and menu animation switches (independent of each
   other).
9. RTL locales mirror the whole card (Arabic, Hebrew, Persian, Urdu).
10. Text and glyphs stay legible over every sky, including golden hour and a
    sun or moon disc behind a label.
11. Disabling the extension leaves no timers, signals, or desktop entry behind;
    the journal shows no `JS ERROR`.

### App

1. Warm start paints cached forecasts immediately before network responses arrive;
   expired advisories never flash, yesterday's cache is never labeled Today, and
   a cold failure shows the Try-Again page (`t1-journeys.js`).
2. Add a city by debounced search (duplicate marked *Added* and insensitive) or
   submit-only lat/lon entry (`t1-addcity.js`); filter, Organize reorder (drag
   and `Alt+Up`/`Alt+Down`), and remove with 5 s Undo toast (`t1-sidebar.js`).
3. My Location pinned row resolves via GeoClue → IP fallback → reverse geocode,
   hydrates warm on startup, fetches automatically when enabled, and stays
   pinned above saved cities (`t0-location.js`, `t1-location-startup.js`,
   `t1-sidebar.js`, `t1-journeys.js`).
4. Sidebar rows show glyph, temperature, and city-local clock; switching cities
   or selecting a day tile re-targets the hourly zone, details, and window sky
   (`t1-citypage.js`).
5. Hourly zone supports Chart (hover/drag/keyboard crosshair readout), Rich
   pills, and Gauge pills with narrow 44 px steppers (`t1-hourly.js`).
6. Preferences dialog (`Ctrl+,`) applies provider (Open-Meteo + 8 models, MET
   Norway, NOAA NWS with non-US fallback), units, hour format, backdrop style,
   6 ground-scene thumbnails, independent sky/icon animation switches (0 idle
   repaints when both off), text emphasis/emboss, and Clear cache live and
   persists across restarts (`t1-prefs.js`, `t1-idle.js`, `t1-journeys.js`).
7. Responsive narrow layout (`max-width: 600sp`) collapses to a list/detail
   stack with 44 px Back/Menu/Close plates, RTL mirroring, and 30 % pseudo-locale
   expansion checks (`t1-shell.js`, `t1-journeys.js`).
8. Every row in `SHORTCUTS` resolves (`Ctrl+N`, `Ctrl+R`/`F5`, `Ctrl+,`,
   `Ctrl+?`, `Ctrl+1..9`, `Alt+Left`, `Ctrl+F`, `Ctrl+Shift+O`, `Alt+Up/Down`,
   `Escape`, chart `Left`/`Right`/`Home`/`End`), and a second launch focuses the
   existing window (`t1-shell.js`, `t1-journeys.js`).

## Gaps

- No hosted CI is configured in the repository; every gate runs locally.
- The app has no golden-image lock; its renders in `tests/out/` are for human
  review.
- The golden lock is tied to the blessing host's shell and font stack.
