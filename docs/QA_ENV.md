# QA Environment Runbook — WeatherGlass

Canonical path: `docs/QA_ENV.md`. Originally measured on a Flockit worker at
commit `0a74029` and updated for the 1.0 QA infrastructure (`scripts/qa/*`,
offline fixture seam, truthful exit codes) on foundation commit `a523d5d`
(Ubuntu 26.04, GNOME Shell 50.1, gjs 1.88.0, GTK 4.22.4, libadwaita 1.9.1).
Every command below was run on this worker unless marked **not run** or
**pending workstream**.

## 1. Tier: `ephemeral` (gate mode `feature_branch`)

WeatherGlass is two desktop programs — a GNOME Shell extension (`extension/`) and a
GTK4/libadwaita app (`app/`). There is **no server, no TCP port, no database, no
account system and no staging deployment**. The only "production" is the
extensions.gnome.org listing and the operator's own desktop session; neither is a
QA target.

An ephemeral instance here is a **per-run sandbox**: a private D-Bus session bus,
private `XDG_*` directories, and a virtual display. Nothing is shared with the real
session, so the tier is safe on feature branches before merge.

| Flockit concept | WeatherGlass equivalent |
|---|---|
| Dynamic free port | `xvfb-run -a` picks a free X display; `dbus-run-session` mints a private bus. No TCP ports. |
| Isolated temp DB | Private `XDG_CONFIG_HOME` + `XDG_CACHE_HOME` (`config.json` v2 and `cache.json` v1) / keyfile GSettings backend. No DB client needed. |
| Health check | No HTTP. Readiness is a file, startup mark (`WG-MARK first-content`), or stdout sentinel (section 4). |
| Auth | None (section 5). |
| Seed | `scripts/qa/seed.sh` writes v2 `config.json` and optional v1 `cache.json` for the app; by-construction fixtures for the extension (section 6). |
| Browser runner | Not a web UI. Capture is `scripts/qa/app-session.sh` (`ffmpeg -f x11grab` for PNG/WebM) or extension probe PNGs (section 7). |

```mermaid
flowchart TD
    A["T0 hermetic gjs and python locks"] --> B["T1 app UI in Xvfb (offline fixtures + optional live canary)"]
    A --> C["T2 extension cards in headless gnome-shell"]
    C --> D["T3 dist zip install and boot"]
    B --> E["Worker QA verdict"]
    D --> E
    E --> F["Operator host only: certify.sh CERTIFIED, golden bless, all-shells, live login"]
```

## 2. Worker host facts

| Present | Missing on the worker |
|---|---|
| `gjs`, `gnome-shell`, `gnome-extensions`, `dbus-run-session`, `glib-compile-schemas`, `gsettings`, `busctl` | `xgettext` / `msgmerge` / `msgfmt` (gettext) — `tools/package.sh` exits 127 |
| `xvfb-run`, `setsid`, `timeout`, `ffmpeg` with `x11grab`, `xwd`, `xprop` | `podman` — `tools/qa/run-old-shell.sh` and `certify-all-shells.sh` cannot run (`docker` is present but the script calls `podman image exists`) |
| `python3` + Pillow, `zip`, `flock`, `fusermount3` | `shexli` — that certify stage prints SKIP |
| `docker`, Chromium, `playwright-core` | Any X window manager, `xdotool`, AT-SPI Python bindings — no external click/keyboard driver |

Three environment traps:

- **`XDG_RUNTIME_DIR` is unset** in worker shells. Without it the headless shell
  aborts with `Failed to create socket`. Always export a private short one under
  `/tmp` (handled by `scripts/qa/start-ephemeral.sh`).
- **No GPU access** (`/dev/dri` is permission-denied), so mutter runs its
  surfaceless software renderer. Rendering is still byte-deterministic across
  boots (99/99 cards identical on a second boot).
- **`timeout` + `xvfb-run` in a PTY shell stops with `SIGTTIN`/`SIGTTOU`.**
  `timeout` puts its child into a new background process group while keeping the
  controlling terminal, which causes `xvfb-run` to enter stopped state (`T`)
  indefinitely. Always wrap with `setsid --wait timeout -k 5 ... < /dev/null`
  (built into `scripts/qa/app-t0.sh`, `scripts/qa/app-t1.sh`, and
  `scripts/qa/app-session.sh`).

## 3. Test tiers and exact commands

`REPO` is the worktree root. Run everything from a worktree, never the main
checkout.

### T0 — hermetic locks (no display, no network, parallel-safe)

Run the entire app T0 tier (design parity gate, `design-tokens.js`, `smoke.js`,
`chart-render.js`, and every `app/tests/t0-*.js` discovered by glob) from an
isolated scratch working directory with a truthful exit code and per-suite
PASS/FAIL summary:

```bash
"$REPO/scripts/qa/app-t0.sh"
# Or target specific suites (or a throwaway test file under $FLOCKIT_SCRATCH_DIR):
"$REPO/scripts/qa/app-t0.sh" parity design-tokens.js t0-config.js
```

Run both the extension hermetic stages and `scripts/qa/app-t0.sh` in one command:

```bash
"$REPO/scripts/qa/fast-gate.sh"
# Or isolate one product:
"$REPO/scripts/qa/fast-gate.sh" --ext-only
"$REPO/scripts/qa/fast-gate.sh" --app-only
```

Underlying extension hermetic stages executed by `fast-gate.sh` (outputs land in
gitignored `extension/tools/out/`):

```bash
cd "$REPO/extension"
for t in tools/syntax-check.mjs tools/imports-check.mjs tests/*.test.mjs; do
  gjs -m "$t" || echo "FAIL $t"
done
gjs -m tests/scenarios.mjs && python3 tools/certify-pixels.py          # 205 cells
gjs -m tools/card-preview.mjs && gjs -m tools/card-demo.mjs \
  && gjs -m tools/card-demo.mjs --coverage \
  && python3 tools/certify-pixels.py --grid tools/out/demo
gjs -m tests/motion-frames.mjs && python3 tools/certify-pixels.py --motion tools/out/motion
```

All T0 suites use truthful exit codes (S7 `app/tests/lib/harness.js` exits `0`
on pass and `1` on any failure, printing `<sentinel> PASSED` or `<n> FAILURE(S)`).
`app-t0.sh` fails on a non-zero exit, missing sentinel, `FAIL`/`FAILURE(S)` lines,
or `JS ERROR` / `SyntaxError` / `Adwaita-CRITICAL` on stderr.

### T1 — app UI in Xvfb (offline fixture tier, parallel-safe)

Run `app/tests/ui-integration.js` and every `app/tests/t1-*.js` discovered by
glob (automatically **excluding `t1-live-canary.js`** unless `--live` is passed):

```bash
# Run all discovered offline T1 suites:
"$REPO/scripts/qa/app-t1.sh"

# Run one or more specific suites (basename in app/tests/ or explicit path):
"$REPO/scripts/qa/app-t1.sh" ui-integration.js
"$REPO/scripts/qa/app-t1.sh" t1-sidebar.js t1-shell.js

# Include the live-provider canary (report-only against real hosts):
"$REPO/scripts/qa/app-t1.sh" --live
```

How `scripts/qa/app-t1.sh` executes and grades each suite:

1. Allocates a fresh per-suite sandbox via `scripts/qa/start-ephemeral.sh`
   (private `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, scratch `cwd`,
   and short `/tmp/wgqa-rt.XXXXXX`).
2. Runs under `setsid --wait timeout -k 5 240 xvfb-run -a -s "-screen 0 1500x1000x24" dbus-run-session -- gjs -m <suite>`
   with `GDK_BACKEND=x11`, `GSETTINGS_BACKEND=memory`, `NO_AT_BRIDGE=1`, and
   `WAYLAND_DISPLAY` unset.
3. Reaps the sandbox immediately after the suite finishes (and on `INT`/`TERM`/`EXIT`)
   via `scripts/qa/stop-ephemeral.sh`.
4. **Truthful grading:** fails if ANY of these occur:
   - Non-zero process exit code (S7 `harness.js` exits `1` on failure; timeout exits `124`).
   - Missing `PASSED` stdout sentinel (`UI INTEGRATION PASSED` for `ui-integration.js`, or `<SENTINEL> PASSED` for `t1-*.js`).
   - Any `^FAIL ` or `<n> FAILURE(S)` line in stdout or stderr (this also catches
     any legacy script that exits `0` on failure before its migration to `harness.js`).
   - Any `JS ERROR` or `Adwaita-CRITICAL` line on stderr.

Notes:

- The offline fixture tier uses `FixtureTransport` (`app/tests/lib/fixture-transport.js`)
  and `TestClock` (`app/tests/lib/fake-clock.js`) over `app/tests/fixtures/default/`
  and `app/tests/fixtures/providers/` — unmatched URLs reject locally and never
  reach the network.
- `t1-live-canary.js` (added by the `integration` workstream) is excluded from
  default `app-t1.sh` glob runs; run it explicitly with `--live` for report-only
  live-provider checks.
- The private bus isolates the single-instance handshake. The repo rule
  "`kill $(pgrep -x gjs)` first" is **not needed and must not be used on a worker**
  (section 10).
- `extension/tools/prefs-smoke.mjs` (extension prefs search, live geocode) runs
  under the same Xvfb + private bus pattern from `extension/` in about 2 s;
  sentinel `PREFS-SMOKE OK`.

### T2 — extension cards in a headless gnome-shell (4 s one slug, about 91 s all 99)

Must be serialized host-wide and launched **from a script file** (section 10).

```bash
#!/usr/bin/env bash
# shell-cards.sh <extension-dir> <out-dir> <check|bless> <slug...|all>
EXT="$1"; OUT="$2"; shift 2
mkdir -p "$OUT" /tmp/opencode
RT="$(mktemp -d /tmp/wgqa-rt.XXXXXX)"; chmod 700 "$RT"
cd "$EXT" || exit 2
XDG_RUNTIME_DIR="$RT" WG_PROBE_OUT="$OUT/wg-probe.json" WG_PROBE_PNG="$OUT/cards" \
WG_PROBE_PNG_FILE="$OUT/probe.png" WG_PROBE_SRC="$OUT/src" \
  flock /tmp/opencode/wg-shell.lock bash tools/shell-golden.sh card "$@"
rc=$?
bash "$REPO/scripts/qa/stop-ephemeral.sh" "$RT"
exit $rc
```

**The checked-in goldens do not match on this worker and must not be used as a
pass/fail signal here.** They were blessed on GNOME Shell 51.1; the worker runs
50.1 without a GPU. `card check style-solid-dark` reports `330x477 vs 330x495`,
20.82 % changed — identically at `0a74029` and at the bless commit `9136eff`, so
it is the host, not the code.

Worker verdict for T2 is therefore **structural plus differential**:

1. Structural: copy the tree, render everything, require no `fatal` in
   `wg-probe.json.final`, a full slug registry, one PNG per slug, and zero
   `JS ERROR` lines in `/tmp/opencode/wg-nested.log`.
   ```bash
   mkdir -p "$Q/head" && git -C "$REPO" archive HEAD extension | tar -x -C "$Q/head"
   shell-cards.sh "$Q/head/extension" "$Q/head-out" bless all   # writes ONLY into the copy
   ```
   `git archive` captures committed state; for uncommitted edits use
   `cp -r "$REPO/extension" "$Q/head/"` instead.
2. Differential: render the base ref the same way into `$Q/base`, copy
   `$Q/base/extension/tools/golden/shell/` over the head copy's goldens, then run
   `check all` in the head copy. Exit 0 means no pixel moved against base. Only
   the HEAD-vs-HEAD form of this was run (99/99 `SAME`, max delta 0); the
   base-vs-feature composition is **not run**.

Diff sheets are written to the shared path `/tmp/opencode/wg-card-diff-<slug>.png`.
Copy the ones you need into `$FLOCKIT_ARTIFACT_DIR` and delete your own.

### T3 — real zip install and boot (about 30 s, serialized like T2)

`tools/zipcheck.sh` installs `dist/<uuid>.zip` with `gnome-extensions install`,
boots a headless shell with the extension plus the `menutest` probe, toggles the
popup ten times against a live Seattle forecast, and greps the log. It needs
`tools/package.sh`, which needs gettext.

- With gettext installed: `bash tools/package.sh && bash tools/zipcheck.sh`
  from a throwaway copy of `extension/`, under the same lock and private
  `XDG_RUNTIME_DIR`. **Not run** in this form (gettext is absent).
- What was run: the same two commands in a throwaway copy with no-op
  `xgettext`/`msgmerge`/`msgfmt` shims on `PATH`, so the checked-in
  `locale/*.mo` shipped unchanged. Result `zipcheck: PASS`, zero error-gate
  lines. Treat that as a boot proof only, not as a packaging verdict.
- `zipcheck.sh` hardcodes `/tmp/opencode/zipcheck-home` and
  `/tmp/opencode/zipcheck.log`; two concurrent runs clobber each other.

### Operator host only (not available to worker QA)

`tools/certify.sh` printing `CERTIFIED`, the golden lock against checked-in
goldens, `card bless` in the real tree, `tools/certify-all-shells.sh`, `shexli`,
`tools/film.sh`, `tools/nested-test.sh` and `tools/hover-check.sh` (both expect
the extension installed under `~/.local/share/gnome-shell/extensions/`), the
app warm-start ≤ 150 ms timing sign-off (`WEATHERGLASS_STARTUP_MARKS=1`), 2×
frame time, GeoClue consent, `maximized` window state, pointer drag, and
logout/login live-session verification. On a worker `certify.sh` cannot reach
`CERTIFIED`: the golden stage fails on the foreign shell and packaging fails
without gettext.

## 4. Lifecycle: bring-up, readiness, teardown

There is no long-lived stack to pre-boot; `scripts/qa/start-ephemeral.sh`
creates an isolated per-run sandbox directory and `instance.env` without
starting any background daemon, and `scripts/qa/stop-ephemeral.sh` tears it
down safely. Both are wired into `.flockit/qa-env.json` (`bringup_command` and
`teardown_command`).

```bash
# Manual bring-up, seed, capture, and teardown:
eval "$(bash "$REPO/scripts/qa/start-ephemeral.sh")"
bash "$REPO/scripts/qa/seed.sh" --env-file "$WG_QA_INSTANCE_ENV" --preset default --with-cache
bash "$REPO/scripts/qa/app-session.sh" --env-file "$WG_QA_INSTANCE_ENV" \
  --size 1040x740 --theme dark --screenshot "$FLOCKIT_SCRATCH_DIR/shot.png"
bash "$REPO/scripts/qa/stop-ephemeral.sh" "$WG_QA_INSTANCE_ENV"
```

| Target | Readiness signal |
|---|---|
| App T0 / T1 test driver | Exit code `0` + stdout sentinel (`<SENTINEL> PASSED`, `UI INTEGRATION PASSED`, `ALL CHECKS PASSED`) + clean stderr |
| App offline capture (`offline-app.js`) | `WG-MARK first-content` (with `WEATHERGLASS_STARTUP_MARKS=1`) or `--ready-pattern` in `app-session.sh` |
| App `src/main.js` | No signal exposed unless `WEATHERGLASS_STARTUP_MARKS=1`; live forecasts took ~12 s after launch |
| Headless shell cards | `${WG_PROBE_OUT}.final` exists and contains no `fatal` key |
| Zip boot | `menutest: DONE` in `/tmp/opencode/zipcheck.log` |

**Teardown needs `scripts/qa/stop-ephemeral.sh`.** Killing or timing out an Xvfb
or headless-shell run orphans the private `dbus-daemon` and its helpers (8 to 18
processes: gvfs, portals, at-spi) and leaves FUSE mounts at `$RT/doc` and
`$RT/gvfs`, causing `rm -rf` to fail with `Device or resource busy`.
`stop-ephemeral.sh`:

- Saves and unsets `XDG_RUNTIME_DIR` immediately so its own child tools never
  inherit the target runtime directory.
- Excludes its own PID and every ancestor PID up to PID 1, so even a caller
  shell that exported `XDG_RUNTIME_DIR=$RT` survives teardown.
- Matches ONLY current-user processes whose `/proc/<pid>/environ` carries exact
  `XDG_RUNTIME_DIR=$RT` (`SIGTERM`, 2 s grace, then `SIGKILL`).
- Unmounts leaked FUSE mounts under `$RT/` deepest-first via `fusermount3 -u` /
  `-uz`.
- Removes `$RT` (only if matching `/tmp/wgqa-rt.*`) and the sandbox directory
  (only if marked with `.wgqa-sandbox` by `start-ephemeral.sh`).

Keep `XDG_RUNTIME_DIR` under `/tmp` (short): the Wayland socket path is limited
to 108 bytes and `$FLOCKIT_SCRATCH_DIR` is too long for the shell tier.

Parallel safety across 4 worker slots:

| Tier | Concurrent? | Why |
|---|---|---|
| T0 (`app-t0.sh`, `fast-gate.sh --app-only`) | Yes | Per-run scratch cwd and private XDG dirs |
| T1 (`app-t1.sh`, `app-session.sh`) | Yes | Per-run sandbox, private bus, private XDG dirs, `xvfb-run -a` |
| T2, T3 | **No — one at a time per host** | Hardcoded `/tmp/opencode/*` paths, and the harness cleanup runs `pkill -9 -f` on every headless harness shell on the machine |

The `flock /tmp/opencode/wg-shell.lock` convention only protects runs that use
it; the checked-in extension scripts do not take the lock themselves.

## 5. Authentication

None. No login, token, cookie, session, or test account exists in either
product. `auth_strategy` stays `"none"` and no login helper exists. Weather
providers (Open-Meteo, MET Norway, NOAA NWS, plus the alert feeds) are public
and keyless. `required_env_vars` is empty and nothing needs to be loaded from
`$FLOCKIT_QA_ENV_FILE`.

Optional tuning variables (names only): `WG_PROBE_OUT`, `WG_PROBE_PNG`,
`WG_PROBE_PNG_FILE`, `WG_PROBE_SRC`, `WG_PROBE_TIMEOUT`, `WG_SHELL_BUDGET`,
`WG_SHELL_THRESHOLD`, `WG_SHEXLI`, `WEATHERGLASS_DATADIR`,
`WEATHERGLASS_STARTUP_MARKS`, `WG_T0_TIMEOUT`, `WG_T1_TIMEOUT`, `WG_T1_SCREEN`.

## 6. Fixtures and seeding

### App — offline fixture tier and `scripts/qa/seed.sh`

The app has a deterministic offline fixture seam (`S1` `FixtureTransport` in
`app/tests/lib/fixture-transport.js`, `S2` `TestClock` in
`app/tests/lib/fake-clock.js`, and recorded fixtures under
`app/tests/fixtures/default/` and `app/tests/fixtures/providers/`). Unmatched
URLs reject locally with `TransportError('network')`, so fixture runs never
touch the network.

Use `scripts/qa/seed.sh` to seed a deterministic **v2 `config.json`** (all PRD
7.1 keys validated against `app/src/store.js` `ENUMS` and `RANGES`) and an
optional **v1 `cache.json`** (`--with-cache` normalizes the default fixtures
through `app/src/providers/open-meteo.js` and `app/src/cache.js` and validates
every entry against `validateForecast()` and `entryIsUsable()`):

```bash
# Default 4 cities (Bengaluru, San Francisco, London, Tokyo) + warm schema-2 cache:
bash "$REPO/scripts/qa/seed.sh" --env-file "$WG_QA_INSTANCE_ENV" --preset default --with-cache

# Custom layout, theme backdrop, units, and window geometry (no animation for crisp shots):
bash "$REPO/scripts/qa/seed.sh" --env-file "$WG_QA_INSTANCE_ENV" \
  --preset imperial --backdrop solid --animate false --window 1440x900 --with-cache

# Empty first-run state (cities: [] is never re-seeded by v2 store):
bash "$REPO/scripts/qa/seed.sh" --env-file "$WG_QA_INSTANCE_ENV" --preset empty

# Stale cache (2 hours old relative to fixtures/default/MANIFEST.json pinnedNowMs):
bash "$REPO/scripts/qa/seed.sh" --env-file "$WG_QA_INSTANCE_ENV" \
  --preset default --with-cache --cache-age-sec 7200
```

Available presets: `default`, `empty`, `single-nairobi`, `imperial`, `solid`,
`accent`, `nws-us`, `met-norway`. Individual flags (`--units`, `--hour-format`,
`--refresh`, `--windy-threshold`, `--backdrop`, `--animate`, `--animate-sky`,
`--animate-icons`, `--sky-floor`, `--sky-floor-scene`, `--hourly-view`,
`--condition-strip`, `--text-emphasis`, `--text-emboss`, `--provider`,
`--om-model`, `--auto-location`, `--window`, `--maximized`, `--cities-json`,
`--active-city`, `--cache-file`, `--cache-age-sec`, `--cache-now-ms`) override
any preset field. `seed.sh` refuses to write to `~/.config` or `~/.cache`.

An empty sandbox with no `config.json` still self-seeds four default cities
(Bengaluru, San Francisco, London, Tokyo), metric, 15-minute refresh, animated
backdrop, `textEmboss: true`.

### Extension — fixtures by construction

`card` mode hands the real `ForecastPanel` a fixture state per slug (weather,
location, clock); no provider is ever constructed, so T2 needs no network and no
seeding. The slug registry lives in
`extension/tools/harness/probe@vijaybala.dev/card-mode.js`. `zipcheck` seeds
GSettings itself (imperial, Seattle, auto-location off) and does fetch live
data. Unit tests use recorded provider fixtures with no network.

## 7. UI verification and capture

### App — `scripts/qa/app-session.sh`

No window manager runs in the sandbox, so GTK4 places the window at `0,0`.
`scripts/qa/app-session.sh` sizes Xvfb to the requested `--size WxH` (and aligns
a seeded `config.json`'s `window` geometry when present), sets light or dark
mode via an isolated `GSETTINGS_BACKEND=keyfile` inside the sandbox's private
`XDG_CONFIG_HOME` (verified on this worker: libadwaita 1.9 ignores `GTK_THEME`,
whereas the private keyfile switches `Adw.StyleManager.get_default().dark`
between `false` and `true` without touching real dconf), and grabs PNG and/or
WebM via `ffmpeg -f x11grab`:

```bash
# Default driver is app/tests/offline-app.js (pinned clock + FixtureTransport,
# delivered by the ui_foundation workstream):
bash "$REPO/scripts/qa/app-session.sh" \
  --size 1040x740 --theme dark \
  --ready-pattern "WG-MARK first-content" \
  --screenshot "$FLOCKIT_SCRATCH_DIR/forecast-1040-dark.png" \
  --video "$FLOCKIT_SCRATCH_DIR/forecast-1040-dark.webm" --video-sec 4

# Responsive width matrix (390, 600, 1040, 1440 px) and text scale 1.25:
bash "$REPO/scripts/qa/app-session.sh" \
  --size 390x844 --theme light --text-scale 1.25 \
  --screenshot "$FLOCKIT_SCRATCH_DIR/narrow-390-light.png"

# Run a custom GJS driver in scratch and grade on its stdout sentinel:
bash "$REPO/scripts/qa/app-session.sh" \
  --driver "$FLOCKIT_SCRATCH_DIR/my-driver.mjs" \
  --size 1040x740 --theme dark \
  --sentinel "^MY DRIVER PASSED$" \
  --screenshot "$FLOCKIT_SCRATCH_DIR/driver.png"
```

Interaction stays **in-process**, because no external input driver exists: write
a GJS driver in `$FLOCKIT_SCRATCH_DIR` (or a `t1-*.js` suite under `app/tests/`)
that installs `FixtureTransport` / `TestClock` before `app.run()`, subclasses
`WeatherGlassApp`, and drives through `this.bus.config.*`,
`this.window.lookup_action(name).activate()`, widget-tree walks by CSS class,
`set_active(true)`, and `emit('clicked')`.

### Extension

The probe writes one PNG per slug to `$WG_PROBE_PNG`; compare with
`extension/tools/shot-diff old.png new.png --out sheet.png` (exit 0 same,
1 changed). No video path exists on workers.

### Playwright / Chromium / `flockit screenshot`

Not applicable to either desktop product. Their only valid use here is rendering
static HTML mocks such as `docs/brand-style-guide.html` or feature `mockup.html`
artifacts.

## 8. Helper scripts

Existing, checked in:

| Path | Role |
|---|---|
| `scripts/qa/start-ephemeral.sh` | Bring-up: creates isolated per-run XDG sandbox + short `/tmp/wgqa-rt.*`, checks host tools, writes `instance.env` (no daemon) |
| `scripts/qa/stop-ephemeral.sh` | Teardown: reaps processes carrying the sandbox `XDG_RUNTIME_DIR` (excluding caller ancestors), unmounts FUSE mounts, deletes dirs |
| `scripts/qa/seed.sh` | Seed: writes validated v2 `config.json` and optional schema-2 v1 `cache.json` (`--with-cache`) into a sandbox |
| `scripts/qa/app-t0.sh` | App T0 gate: parity + `design-tokens.js` + `smoke.js` + `chart-render.js` + glob `t0-*.js` from scratch cwd with truthful exit |
| `scripts/qa/app-t1.sh` | App T1 gate: `ui-integration.js` + glob `t1-*.js` (excludes `t1-live-canary.js` unless `--live`) in per-suite Xvfb + D-Bus sandboxes |
| `scripts/qa/app-session.sh` | App capture/driver runner: boots `offline-app.js` or a given driver at `--size WxH` and `--theme light\|dark`, captures PNG/WebM |
| `scripts/qa/fast-gate.sh` | Combined hermetic gate: extension hermetic stages + `scripts/qa/app-t0.sh` with truthful exit |
| `scripts/check-design-parity.py` | Extension / shared art / app design parity gate |
| `app/tests/smoke.js`, `app/tests/design-tokens.js`, `app/tests/chart-render.js`, `app/tests/t0-*.js` | Hermetic app T0 locks |
| `app/tests/ui-integration.js` | App UI integration suite (wrapped by `scripts/qa/app-t1.sh`) |
| `extension/tools/shell-golden.sh` | Headless shell card render, `check` / `bless` |
| `extension/tools/harness/probe@vijaybala.dev/card-mode.js` | Fixture registry for card slugs |
| `extension/tools/shot-diff` | Pixel diff between two PNGs |
| `extension/tools/package.sh`, `extension/tools/zipcheck.sh` | Build the extension zip, install and boot it |
| `extension/tools/certify.sh` | Full staged extension gate (operator host) |
| `extension/tools/qa/run-old-shell.sh` | Older-shell ladder in a Fedora container (podman) |
| `extension/tools/prefs-smoke.mjs` | Extension prefs city-search smoke |

Remaining recommended extension helpers (not yet built):

| Path | Purpose | Why |
|---|---|---|
| `scripts/qa/shell-cards.sh` | smoke | T2 wrapper: host lock, private runtime dir, throwaway copy, structural grade, differential against a base ref. |
| `scripts/qa/zip-boot.sh` | smoke | T3 in a throwaway copy under the lock; fail loudly if gettext is missing. |

Remaining host gaps: install `gettext` and `xdotool` on workers; make the
extension shell tools read their temp root from an environment variable instead
of hardcoding `/tmp/opencode`. (The app gaps from `0a74029` — offline fixture
seam, truthful exit harness, and `scripts/qa/` app/sandbox helpers — are now
implemented.)

## 9. Known baselines on this worker

### Foundation baseline at `a523d5d` (measured with `scripts/qa/*`, prior to `ui_foundation`)

| Check | Result | Notes |
|---|---|---|
| `scripts/qa/fast-gate.sh --ext-only` | **13/13 stages PASS** (~8 s) | Extension syntax, imports, 8 unit suites, 205/205 pixel cells, 480/480 grid glyphs, 3/3 motion checks |
| `scripts/qa/app-t0.sh` | **16/17 PASS, 1 FAIL** (~2.5 s) | Pre-existing merge conflict in `app/tests/t0-coordinator.js` (3 failures: switches to `met-norway` without a MET Norway fixture route after `providers` `1f0689b` replaced the stub); all 16 other T0 suites (`check-design-parity.py`, `design-tokens.js`, `smoke.js`, `chart-render.js`, `t0-alerts`, `t0-almanac`, `t0-cache`, `t0-city-time`, `t0-config`, `t0-contrast`, `t0-i18n-audit`, `t0-nws-classifier`, `t0-providers`, `t0-seams-lint`, `t0-seams`, `t0-timezone`) pass |
| `scripts/qa/app-t1.sh ui-integration.js` | **FAIL (exit 1, ~32 s)** | Pre-`ui_foundation` live `ui-integration.js` still exits 0 internally with 2 failures: pre-existing `Sky-first order is hero, city, days, then chart tabs ys=0,0,0,0` and v1-key `sky=false persisted` after v2 config migration. `app-t1.sh` truthfully exits `1` (`missing sentinel; FAIL/FAILURE(S) reported`) and reaps the sandbox cleanly |
| `scripts/qa/app-session.sh` (probe driver) | **PASS** (~7 s) | Verified `600x480` dark PNG (mean luma 35.2) + 2 s WebM and `390x600` light PNG (mean luma 249.1); `Adw.StyleManager.dark` toggled via isolated keyfile |
| `scripts/qa/seed.sh --with-cache` | **PASS** | Generated v2 `config.json` and v1 `cache.json` loaded and hydrated 4/4 cities cleanly via `Config` and `CacheStore`; refused `~/.config` |
| `scripts/qa/stop-ephemeral.sh` | **PASS** | Reaped sandbox orphans while sparing both a caller that exported `XDG_RUNTIME_DIR` and an unrelated bystander process |

### Historical baseline at `0a74029` (main checkout before 1.0 wave)

| Check | Result |
|---|---|
| Extension syntax, imports, 8 unit suites | all pass, 3 s |
| Pixel certify | 205/205 cells |
| App `smoke.js` / `design-tokens.js` / parity | 68 pass / 12 pass / OK |
| App `ui-integration.js` | **34 pass, 1 fail**, twice in a row: `Sky-first order is hero, city, days, then chart tabs ys=0,0,0,0` |
| T2 structural | 99/99 cards, no fatal, 0 JS errors |
| T2 against checked-in goldens | fails by environment (see T2) |
| T3 zip boot (gettext shimmed) | PASS |

The `ui-integration.js` layout-order failure at `0a74029` is pre-existing; once
`ui_foundation` migrates `ui-integration.js` onto `FixtureTransport` and
`harness.js` (S7) and lands `offline-app.js`, both `app-t1.sh` and
`app-session.sh` default offline captures will run with zero network.

## 10. Do Not Touch

- **Never run `kill $(pgrep -x gjs)` or any unscoped `pkill gjs` / `pkill gnome-shell`.**
  On a shared host `gjs` matches the display manager's helpers and other workers'
  tests. Isolation comes from the private bus and `scripts/qa/stop-ephemeral.sh`.
- **Never put the harness launch string (`gnome-shell`, `--wayland`, `--headless`
  in that order) in an inline shell command** — not in `pgrep`, `grep`, or
  `bash -c`. The harness cleanup runs `pkill -9 -f` on that text and killed the
  shell that typed it. Put such commands in a script file, or bracket one
  character (`headles[s]`).
- Never run T2 or T3 without the host lock, and never two at once.
- Never run `card bless` in the worktree or main checkout. Bless only inside a
  throwaway copy. Re-blessing real goldens is an operator-approved ceremony.
- Never run `extension/install.sh`, `app/install.sh`, `gnome-extensions enable`,
  or anything that writes `~/.local/share/gnome-shell/extensions/`,
  `~/.local/bin/weatherglass`, `~/.config/weatherglass/` or real dconf.
- Never work in the main checkout (the deployment tree); never `git push`, open
  a PR, or merge from a QA run.
- Never upload to extensions.gnome.org, bump `metadata.json` `version`, or edit
  `shell-version`.
- Never raise `WG_SHELL_BUDGET` or `WG_SHELL_THRESHOLD` to turn a red check green.
- Never run app tests with the repo as the current directory (they drop PNGs
  there), and leave `git status --porcelain` empty.
- Keep provider traffic polite: no load loops against Open-Meteo, MET Norway or
  NWS, and do not alter the identifying User-Agent MET Norway requires.
- Delete only what you created in `/tmp/opencode` (it is shared with other
  agents), and reap only your own `/tmp/wgqa-rt.*` directory.
- Never commit with a personal email address; this repo requires the noreply
  identity in `AGENTS.md`.
