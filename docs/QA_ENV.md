# QA Environment Runbook — WeatherGlass

Canonical path: `docs/QA_ENV.md`. Measured on a Flockit worker at commit `0a74029`
(Ubuntu 26.04, GNOME Shell 50.1, gjs 1.88.0, GTK 4.22.4, libadwaita 1.9.1).
Every command below was run on that worker unless it is marked **not run**.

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
| Isolated temp DB | Private `XDG_CONFIG_HOME` (app state is one JSON file) / keyfile GSettings backend (extension). No DB client needed. |
| Health check | No HTTP. Readiness is a file or stdout sentinel (section 4). |
| Auth | None (section 5). |
| Seed | `config.json` for the app; by-construction fixtures for the extension (section 6). |
| Browser runner | Not a web UI. Capture is `ffmpeg -f x11grab` (app) or probe PNGs (extension) (section 7). |

```mermaid
flowchart TD
    A[T0 hermetic gjs and python locks] --> B[T1 app live UI in Xvfb]
    A --> C[T2 extension cards in headless gnome-shell]
    C --> D[T3 dist zip install and boot]
    B --> E[Worker QA verdict]
    D --> E
    E --> F[Operator host only: certify.sh CERTIFIED, golden bless, all-shells, live login]
```

## 2. Worker host facts

| Present | Missing on the worker |
|---|---|
| `gjs`, `gnome-shell`, `gnome-extensions`, `dbus-run-session`, `glib-compile-schemas`, `gsettings`, `busctl` | `xgettext` / `msgmerge` / `msgfmt` (gettext) — `tools/package.sh` exits 127 |
| `xvfb-run`, `ffmpeg` with `x11grab`, `xwd`, `xprop` | `podman` — `tools/qa/run-old-shell.sh` and `certify-all-shells.sh` cannot run (`docker` is present but the script calls `podman image exists`) |
| `python3` + Pillow, `zip`, `flock`, `fusermount3` | `shexli` — that certify stage prints SKIP |
| `docker`, Chromium, `playwright-core` | Any X window manager, `xdotool`, AT-SPI Python bindings — no external click/keyboard driver |

Two environment traps:

- **`XDG_RUNTIME_DIR` is unset** in worker shells. Without it the headless shell
  aborts with `Failed to create socket`. Always export a private one.
- **No GPU access** (`/dev/dri` is permission-denied), so mutter runs its
  surfaceless software renderer. Rendering is still byte-deterministic across
  boots (99/99 cards identical on a second boot).

## 3. Test tiers and exact commands

`REPO` is the worktree root. Run everything from a worktree, never the main
checkout.

### T0 — hermetic locks (about 5 s, no display, no network, parallel-safe)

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
python3 "$REPO/scripts/check-design-parity.py"

# App tests write PNGs into the CURRENT directory: run them from scratch, never from the repo.
mkdir -p "$FLOCKIT_SCRATCH_DIR/app-out" && cd "$FLOCKIT_SCRATCH_DIR/app-out"
gjs -m "$REPO/app/tests/smoke.js"          # exit 1 on failure; sentinel: ALL CHECKS PASSED
gjs -m "$REPO/app/tests/design-tokens.js"  # throws on failure; sentinel: DESIGN TOKENS PASSED
```

Extension outputs land in `extension/tools/out/` (gitignored). All of these exit
non-zero on failure.

### T1 — app live UI (about 33 s, parallel-safe, needs HTTPS egress)

```bash
Q="$(mktemp -d "$FLOCKIT_SCRATCH_DIR/wgqa.XXXXXX")"
RT="$(mktemp -d /tmp/wgqa-rt.XXXXXX)"; chmod 700 "$RT"
mkdir -p "$Q/config" "$Q/data" "$Q/cache" "$Q/cwd" && cd "$Q/cwd"
env -u WAYLAND_DISPLAY \
  XDG_CONFIG_HOME="$Q/config" XDG_DATA_HOME="$Q/data" XDG_CACHE_HOME="$Q/cache" \
  XDG_RUNTIME_DIR="$RT" GSETTINGS_BACKEND=memory GDK_BACKEND=x11 NO_AT_BRIDGE=1 \
  timeout 120 xvfb-run -a -s "-screen 0 1030x730x24" \
  dbus-run-session -- gjs -m "$REPO/app/tests/ui-integration.js" > "$Q/ui.log" 2>&1
grep -q '^UI INTEGRATION PASSED' "$Q/ui.log" && echo PASS || { grep '^FAIL' "$Q/ui.log"; echo FAIL; }
```

- **The process exit code is always 0**, even with failures. Grade on the stdout
  sentinel `UI INTEGRATION PASSED` and the `^FAIL` lines, never on `$?`.
- The private bus is what isolates the single-instance handshake. The repo rule
  "`kill $(pgrep -x gjs)` first" is **not needed and must not be used on a worker**
  (section 9).
- Data is live Open-Meteo for four default cities; there is no offline fixture
  seam for the app, so temperatures and scenes differ per run.
- `tools/prefs-smoke.mjs` (extension prefs search, live geocode) runs under the
  same wrapper from `extension/` in about 2 s; sentinel `PREFS-SMOKE OK`.

### T2 — extension cards in a headless gnome-shell (4 s one slug, about 91 s all 99)

Must be serialized host-wide and launched **from a script file** (section 9).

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
# then reap "$RT" as in section 4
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
the extension installed under `~/.local/share/gnome-shell/extensions/`), and the
logout/login live-session verification. On a worker `certify.sh` cannot reach
`CERTIFIED`: the golden stage fails on the foreign shell and packaging fails
without gettext.

## 4. Lifecycle: bring-up, readiness, teardown

There is no long-lived stack to pre-boot; each suite boots its own sandbox
(`skip_preflight: true`). `bringup_command` and `teardown_command` are empty in
`qa-env.json` until the helpers in section 8 exist.

| Target | Readiness signal |
|---|---|
| App test driver | stdout sentinel (`UI INTEGRATION PASSED`, `ALL CHECKS PASSED`) |
| App `src/main.js` | No signal exposed. Forecasts were on screen 12 s after launch; the checked-in test waits 30 s to absorb a cold retry. |
| Headless shell cards | `${WG_PROBE_OUT}.final` exists and contains no `fatal` key |
| Zip boot | `menutest: DONE` in `/tmp/opencode/zipcheck.log` |

**Teardown needs an explicit reaper.** Killing or timing out the wrapper orphans
the private `dbus-daemon` and its helpers (8 to 18 processes: gvfs, portals,
at-spi) and leaves FUSE mounts at `$RT/doc` and `$RT/gvfs`, so `rm -rf` fails.
A clean exit of `dbus-run-session` (the T1 test quitting on its own) leaves
nothing behind; the shell harness and any SIGTERM path always leak.

```bash
# reap <private XDG_RUNTIME_DIR> — run from a shell that does NOT export that dir
RT="$1"
case "$RT" in /tmp/wgqa-rt.*) ;; *) echo "refusing $RT" >&2; exit 2;; esac
pids=()
for d in /proc/[0-9]*; do
  [ -O "$d" ] || continue
  tr '\0' '\n' < "$d/environ" 2>/dev/null | grep -qxF "XDG_RUNTIME_DIR=$RT" && pids+=("${d#/proc/}")
done
[ ${#pids[@]} -eq 0 ] || { kill "${pids[@]}" 2>/dev/null; sleep 1; kill -9 "${pids[@]}" 2>/dev/null; }
for m in $(grep -F " $RT/" /proc/mounts | awk '{print $2}'); do fusermount3 -u "$m" || fusermount3 -uz "$m"; done
rm -rf "$RT"
```

It selects processes by an exact match on the unique runtime-dir path, so it
cannot reach the real session or another worker. If the calling shell itself
exports that `XDG_RUNTIME_DIR`, the reaper kills its own caller before removing
the directory — pass the variable per command, or exclude ancestors.

Keep `XDG_RUNTIME_DIR` under `/tmp` (short): the Wayland socket path is limited
to 108 bytes and `$FLOCKIT_SCRATCH_DIR` is too long for the shell tier.

Parallel safety across 4 worker slots:

| Tier | Concurrent? | Why |
|---|---|---|
| T0 | Yes | Per-worktree outputs; app tests need a per-run cwd |
| T1 | Yes | Private bus, private config dir, `xvfb-run -a` |
| T2, T3 | **No — one at a time per host** | Hardcoded `/tmp/opencode/*` paths, and the harness cleanup runs `pkill -9 -f` on every headless harness shell on the machine |

The `flock /tmp/opencode/wg-shell.lock` convention only protects runs that use
it; the checked-in scripts do not take the lock themselves.

## 5. Authentication

None. No login, token, cookie, session, or test account exists in either
product. Weather providers (Open-Meteo, MET Norway, NOAA NWS, plus the alert
feeds) are public and keyless. `required_env_vars` is empty and nothing needs to
be loaded from `$FLOCKIT_QA_ENV_FILE`. There are no login URLs or TTLs to manage.

Optional tuning variables (names only): `WG_PROBE_OUT`, `WG_PROBE_PNG`,
`WG_PROBE_PNG_FILE`, `WG_PROBE_SRC`, `WG_PROBE_TIMEOUT`, `WG_SHELL_BUDGET`,
`WG_SHELL_THRESHOLD`, `WG_SHEXLI`, `WEATHERGLASS_DATADIR`.

## 6. Fixtures and seeding

**App — seed by writing the config file before launch.** An empty sandbox
self-seeds four cities (Bengaluru, San Francisco, London, Tokyo), metric,
15-minute refresh. For a chosen state write
`$XDG_CONFIG_HOME/weatherglass/config.json`:

```json
{"version":1,
 "cities":[{"id":"qa-nairobi","name":"Nairobi","admin1":"Nairobi County","country":"Kenya",
            "countryCode":"KE","latitude":-1.2921,"longitude":36.8219}],
 "activeCityId":"qa-nairobi","units":"imperial","refreshMinutes":60,"animate":false,"sky":true}
```

Verified: the app booted with exactly the seeded cities, active city and units.
Set `"animate": false` for steadier screenshots. Weather values stay live — the
app has no fixture or endpoint-override seam, so app screenshots are never
byte-stable.

**Extension — fixtures by construction.** `card` mode hands the real
`ForecastPanel` a fixture state per slug (weather, location, clock); no provider
is ever constructed, so T2 needs no network and no seeding. The slug registry
lives in `extension/tools/harness/probe@vijaybala.dev/card-mode.js`. `zipcheck`
seeds GSettings itself (imperial, Seattle, auto-location off) and does fetch live
data. Unit tests use recorded provider fixtures with no network.

## 7. UI verification and capture

**App.** No window manager runs in the sandbox, so the window sits at `0,0` at
its default 1030x730. Size the Xvfb screen to match and grab the root:

```bash
# inside the xvfb-run wrapper, with the app already running
ffmpeg -loglevel error -y -f x11grab -video_size 1030x730 -i "$DISPLAY" -frames:v 1 shot.png
ffmpeg -loglevel error -y -f x11grab -framerate 15 -video_size 1030x730 -i "$DISPLAY" \
  -t 4 -c:v libvpx-vp9 -b:v 600k clip.webm      # 4 s was about 330 KB
```

Interaction is **in-process**, because no external input driver exists: write a
GJS driver in `$FLOCKIT_SCRATCH_DIR` that subclasses `WeatherGlassApp` the way
`app/tests/ui-integration.js` does, import it by absolute `file://` URL, and
drive through `this.bus.config.*`, `this.window.lookup_action(name).activate()`,
widget-tree walks by CSS class, `set_active(true)` and `emit('clicked')`.

**Extension.** The probe writes one PNG per slug to `$WG_PROBE_PNG`; compare
with `extension/tools/shot-diff old.png new.png --out sheet.png` (exit 0 same,
1 changed). No video path exists on workers.

**Playwright / Chromium / `flockit screenshot`.** Not applicable to either
product. Their only valid use here is rendering the static mocks under
`docs/design/*.html`, for example
`flockit screenshot docs/design/sky-mocks.html --out mock.png` (**not run**).

## 8. Helper scripts

Existing, checked in:

| Path | Role |
|---|---|
| `extension/tools/shell-golden.sh` | Headless shell card render, `check` / `bless` |
| `extension/tools/harness/probe@vijaybala.dev/card-mode.js` | Fixture registry for card slugs |
| `extension/tools/shot-diff` | Pixel diff between two PNGs |
| `extension/tools/package.sh`, `extension/tools/zipcheck.sh` | Build the zip, install and boot it |
| `extension/tools/certify.sh` | Full staged gate (operator host) |
| `extension/tools/qa/run-old-shell.sh` | Older-shell ladder in a Fedora container (podman) |
| `extension/tools/prefs-smoke.mjs` | Prefs city-search smoke |
| `app/tests/smoke.js`, `app/tests/design-tokens.js` | Hermetic app locks |
| `app/tests/ui-integration.js` | Live app boot, CRUD and persistence |
| `scripts/check-design-parity.py` | Extension / shared art / app parity |

No `scripts/qa/` directory exists. Recommended, in priority order:

| Path | Purpose | Why |
|---|---|---|
| `scripts/qa/stop-ephemeral.sh` | teardown | The reaper above, with ancestor exclusion. Without it every shell run leaks processes and mounts. |
| `scripts/qa/start-ephemeral.sh` | bringup | Create the sandbox dirs, write `instance.env`, check host tools. No long-lived process. |
| `scripts/qa/shell-cards.sh` | smoke | T2 wrapper: lock, private runtime dir, throwaway copy, structural grade, differential against a base ref. |
| `scripts/qa/app-session.sh` | smoke | T1 wrapper: Xvfb plus private bus, screenshot and video, exit code derived from the sentinel. |
| `scripts/qa/seed.sh` | seed | Write a deterministic `config.json` from arguments. |
| `scripts/qa/fast-gate.sh` | smoke | T0 in one command with a truthful exit code. |
| `scripts/qa/zip-boot.sh` | smoke | T3 in a throwaway copy under the lock; fail loudly if gettext is missing. |

Host and product gaps worth closing: install gettext on workers; give
`ui-integration.js` a non-zero exit on failure; add an offline forecast fixture
seam to the app; make the shell tools take their temp root from an environment
variable instead of `/tmp/opencode`.

## 9. Known baselines on this worker at `0a74029`

| Check | Result |
|---|---|
| Extension syntax, imports, 8 unit suites | all pass, 3 s |
| Pixel certify | 205/205 cells |
| App `smoke.js` / `design-tokens.js` / parity | 68 pass / 12 pass / OK |
| App `ui-integration.js` | **34 pass, 1 fail**, twice in a row: `Sky-first order is hero, city, days, then chart tabs ys=0,0,0,0` |
| T2 structural | 99/99 cards, no fatal, 0 JS errors |
| T2 against checked-in goldens | fails by environment (see T2) |
| T3 zip boot (gettext shimmed) | PASS |

The one `ui-integration` failure is pre-existing, not a display limitation: a
separate probe in the same sandbox read correct coordinates for the same widgets
in steady state. The cause is not established. Do not report it as a new
regression; do report any additional `FAIL` line.

Seen once and not investigated: with `units: imperial` seeded at boot, the hourly
chart's value labels read 17–25 while the hero and day tiles read 63° and 78°/61°.

## 10. Do Not Touch

- **Never run `kill $(pgrep -x gjs)` or any unscoped `pkill gjs` / `pkill gnome-shell`.**
  On a shared host `gjs` matches the display manager's helpers and other workers'
  tests. Isolation comes from the private bus.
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
