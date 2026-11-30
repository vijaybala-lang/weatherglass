# Extension QA Helpers (`scripts/qa/ext-*`)

Worker-safe QA helpers for the WeatherGlass GNOME Shell extension (`extension/`),
introduced for GH #108 (optional Air Quality via AirNow and OpenAQ v3).

All files in this suite use the `ext-` prefix (plus this document) so they stay
disjoint from the app QA helpers (`start-ephemeral.sh`, `stop-ephemeral.sh`,
`app-*.sh`, `seed.sh`, `fast-gate.sh`, `docs/QA_ENV.md`, `.flockit/qa-env.json`).
Registering these `ext-*` helpers in `.flockit/qa-env.json` and folding them
into `docs/QA_ENV.md` is tracked as follow-up **FU-1**.

## Helper Index & QA Tiers

| File | Tier(s) | Parallel-safe | Purpose |
|---|---|---|---|
| `scripts/qa/ext-sandbox.sh` | T0 (keyring), T1 (prefs UI), T3 (isolation) | Yes | Per-run private D-Bus session, XDG dirs, short `XDG_RUNTIME_DIR`, optional Xvfb, four Secret Service modes, targeted reaper |
| `scripts/qa/ext-noservice.conf` | T0, T1, T3 | Yes | D-Bus session config with no service dirs (`--keyring=absent` mode for `ext-sandbox.sh`) |
| `scripts/qa/ext-shell-cards.sh` | T2 | No (host-locked) | Worker-safe wrapper around `extension/tools/shell-golden.sh`: host `flock`, throwaway copy, structural grade, differential check |
| `scripts/qa/ext-golden-manifest-108.txt` | T2 / Operator OG-1 | Yes (read-only) | Expected GH #108 card delta: 26 `rebless` slugs + 6 `new` slugs |
| `scripts/qa/ext-gettext.sh` | T0 (i18n), T3 (package) | Yes | Provisions real user-space GNU gettext (`xgettext`, `msgmerge`, `msgfmt`) when absent from `PATH` |
| `scripts/qa/ext-prefs-driver.mjs` | T1 | Yes | Boots the real `extension/prefs.js` inside `Adw.PreferencesWindow` under plain `gjs -m` |

Set `REPO` to your worktree root (never the live main checkout) and keep
scratch outputs under `$FLOCKIT_SCRATCH_DIR` (or a temp directory under `/tmp`).

---

## `scripts/qa/ext-sandbox.sh`

- **Serves:** T0 (real `libsecret` / keyring tests), T1 (real `prefs.js` UI tests under Xvfb), T3 (isolated D-Bus / keyring boot probes).
- **Parallel safety:** Parallel-safe across workers. Every invocation allocates its own D-Bus session, `HOME`/`XDG_*` tree, short `/tmp/wgqa-rt.XXXXXX` runtime dir, and (when `--xvfb` is passed) its own auto-selected Xvfb display.

### Options

```text
scripts/qa/ext-sandbox.sh [--xvfb] \
  [--keyring=unlocked|locked|uninitialised|absent] \
  [--gsettings=memory|keyfile] [--keep=<dir>] -- <command...>
```

- `--keyring=unlocked`: starts a private `gnome-keyring-daemon --unlock --components=secrets` with passphrase `qa-sandbox` and waits until `org.freedesktop.secrets` answers on D-Bus.
- `--keyring=locked`: starts as `unlocked`, then locks the login collection via D-Bus `org.freedesktop.Secret.Service.Lock` on `/org/freedesktop/secrets` and verifies `Locked=true` before `exec`. Combine with `--keep=<dir>` across two runs to store a secret while unlocked, then verify non-interactive lookup against a locked collection with zero prompter activations.
- `--keyring=uninitialised`: runs a standard private session bus with an empty `$XDG_DATA_HOME/keyrings` so `org.freedesktop.secrets` is activatable on demand in an uninitialised state.
- `--keyring=absent` (default): starts `dbus-run-session --config-file=scripts/qa/ext-noservice.conf` so `org.freedesktop.secrets` cannot be activated.
- `--gsettings=memory|keyfile`: selects the isolated `GSETTINGS_BACKEND` (`memory` by default; use `keyfile` with `--keep=<dir>` to inspect persisted settings).
- `--xvfb`: wraps the run in `xvfb-run -a` (`WG_SCREEN` defaults to `1280x900x24`).
- `--keep=<dir>`: preserves the sandbox `HOME` / `XDG_*` directory across runs (the runtime dir `/tmp/wgqa-rt.*` is still always reaped).
- `WG_TIMEOUT`: command timeout in seconds (default `180`).

### Runnable Example

```bash
# Verify unlocked, locked, and absent Secret Service sandboxes
"$REPO/scripts/qa/ext-sandbox.sh" --keyring=unlocked -- true
"$REPO/scripts/qa/ext-sandbox.sh" --keyring=locked -- true
"$REPO/scripts/qa/ext-sandbox.sh" --keyring=absent -- true

# Seed a key while unlocked, then re-enter the same sandbox with the login collection locked
SB="$FLOCKIT_SCRATCH_DIR/kr-keep"
"$REPO/scripts/qa/ext-sandbox.sh" --keyring=unlocked --keep="$SB" -- \
  gdbus call --session --dest org.freedesktop.secrets \
    --object-path /org/freedesktop/secrets/collection/login \
    --method org.freedesktop.DBus.Properties.Get org.freedesktop.Secret.Collection Locked
"$REPO/scripts/qa/ext-sandbox.sh" --keyring=locked --keep="$SB" -- \
  gdbus call --session --dest org.freedesktop.secrets \
    --object-path /org/freedesktop/secrets/collection/login \
    --method org.freedesktop.DBus.Properties.Get org.freedesktop.Secret.Collection Locked
rm -rf "$SB"
```

---

## `scripts/qa/ext-noservice.conf`

- **Serves:** T0, T1, T3 (simulating a desktop or minimal session with no Secret Service provider).
- **Parallel safety:** Read-only config file, parallel-safe.

Minimal D-Bus session bus configuration omitting `<standard_session_servicedirs/>`
so `org.freedesktop.secrets` (and system prompters) cannot be auto-activated.
`ext-sandbox.sh` loads this file automatically when `--keyring=absent` is passed;
it can also be passed directly to `dbus-run-session` in custom T3 probes.

### Runnable Example

```bash
# Confirm org.freedesktop.secrets cannot be activated on this bus
"$REPO/scripts/qa/ext-sandbox.sh" --keyring=absent -- bash -c '
  if gdbus call --session --dest org.freedesktop.secrets \
      --object-path /org/freedesktop/secrets \
      --method org.freedesktop.DBus.Peer.Ping 2>&1 | grep -q "not provided by any .service files"; then
    echo "ABSENT OK"
  else
    exit 1
  fi
'
```

---

## `scripts/qa/ext-shell-cards.sh`

- **Serves:** T2 (real `ForecastPanel` card rendering in a disposable headless `gnome-shell`).
- **Parallel safety:** **Host-serialized** via `flock /tmp/opencode/wg-shell.lock`. Never run two headless shell boots concurrently.

Always copies `extension/` into a throwaway `/tmp/wgqa-cards.XXXXXX` directory
before running `extension/tools/shell-golden.sh` (never mutating the worktree),
exports a short private `XDG_RUNTIME_DIR`, captures `/tmp/opencode/wg-nested.log`
while holding the lock, and reaps all sandbox processes and FUSE mounts on exit.

### Subcommands

- `bless <out> <slug...|all>`: renders the requested slugs into the throwaway copy and grades structurally (exit 0 from `shell-golden.sh`, no `fatal` key in `wg-probe.json.final`, one non-empty PNG per slug under `<out>/cards/`, and zero `'JS ERROR'` lines in `<out>/wg-probe.json.nested.log`).
- `check <out> <slug...|all>`: renders into the throwaway copy and compares against the checked-in `extension/tools/golden/shell/` PNGs. On a worker host (GNOME Shell 50.1 software renderer), checked-in goldens from GNOME Shell 51.1 differ by environment — use `bless` + `diff` on workers and `check` on the blessed operator host.
- `diff --base <ref> [--manifest <file>] [--head <ref>] <out> [slug...|all]`: renders `<ref>` (`git archive`) and HEAD (the worktree `extension/` by default, or `--head <ref>`) on the same host, grades both structurally, and compares every slug with `extension/tools/shot-diff` (also flagging dimension-only differences). Prints the three sets (`changed`, `new`, `identical`) and exits `0` **only** if `changed` equals the manifest's `# [rebless]` block, `new` equals `# [new]`, no slugs disappeared, and every other slug is identical. Diff sheets for changed slugs are saved under `<out>/diffs/`.

### Runnable Example

```bash
# Fast structural render of two slugs (worktree untouched)
"$REPO/scripts/qa/ext-shell-cards.sh" bless "$FLOCKIT_SCRATCH_DIR/cards" \
  style-solid-dark advisory-orange

# Full differential check of the feature worktree against base commit f7f1e2f
"$REPO/scripts/qa/ext-shell-cards.sh" diff \
  --base f7f1e2f "$FLOCKIT_SCRATCH_DIR/cards-diff"
```

---

## `scripts/qa/ext-golden-manifest-108.txt`

- **Serves:** T2 (`ext-shell-cards.sh diff` default manifest) and Operator Gate **OG-1** (blessing goldens on the GNOME 51.1 operator host).
- **Parallel safety:** Read-only data file, parallel-safe.

Lists the 32 slugs authorized for GH #108 as one slug per line under two
`#`-commented section headers:

- `# [rebless]` (26 slugs): `advisory-neutral`, `advisory-orange`, `advisory-red`, `advisory-yellow`, `advisory-stack`, and all 21 `i18n-*` locale cards.
- `# [new]` (6 slugs): `aqi-c3-airnow-stack-s2`, `aqi-c4-openaq-solid-light-expanded`, `aqi-c6-beyond-500`, `aqi-accordion-adv-to-aqi`, `aqi-rtl-ar`, `aqi-de-usg-wrap`.

Because section headers are `#` comments, `grep -v '^#'` yields only the 32 slug names.

### Runnable Example

```bash
# Verify manifest slug count (32 = 26 rebless + 6 new)
test "$(grep -vc -e '^#' -e '^$' "$REPO/scripts/qa/ext-golden-manifest-108.txt")" -eq 32

# Operator host (GNOME 51.1) OG-1 bless command (DO NOT run in a worker worktree):
# cd "$REPO/extension"
# bash tools/shell-golden.sh card bless $(grep -v '^#' ../scripts/qa/ext-golden-manifest-108.txt)
```

---

## `scripts/qa/ext-gettext.sh`

- **Serves:** T0 (`extension/tools/i18n-build.sh` catalog extraction/compilation) and T3 (`extension/tools/package.sh` + `zipcheck.sh`).
- **Parallel safety:** Parallel-safe when each caller passes its own `<dir>` (or reuses an already-populated directory).

Checks whether `xgettext`, `msgmerge`, and `msgfmt` are already runnable on
`PATH`. If so, prints nothing to stdout and exits `0`. Otherwise downloads the
real `gettext` package via `apt-get download gettext` into `<dir>`, unpacks it
with `dpkg -x`, locates `libgettextsrc*.so*`, verifies all three binaries run,
and prints exactly two `export` lines (`PATH` and `LD_LIBRARY_PATH`) to stdout.
Fails loudly if real gettext cannot be provisioned; never installs a no-op shim.

### Runnable Example

```bash
eval "$("$REPO/scripts/qa/ext-gettext.sh" "$FLOCKIT_SCRATCH_DIR/gettext")"
xgettext --version | head -1
msgmerge --version | head -1
msgfmt --version | head -1
```

---

## `scripts/qa/ext-prefs-driver.mjs`

- **Serves:** T1 (real `extension/prefs.js` UI and keyring lifecycle tests under Xvfb).
- **Parallel safety:** Parallel-safe when invoked inside `ext-sandbox.sh --xvfb`.

Exports:

- `openPrefs(extDir)`: registers `/usr/share/gnome-shell/org.gnome.Shell.Extensions.src.gresource`, initializes GTK4 and libadwaita, stubs `ExtensionPreferences.lookupByURL` and `ExtensionPreferences.lookupByUUID`, loads `<extDir>/prefs.js`, runs `fillPreferencesWindow(window)` on a real `Adw.PreferencesWindow`, and returns `{ window, win, prefs, settings, group, row }`.
- `findByName(root, name)`: walks the GTK4 widget tree (`get_first_child` / `get_next_sibling`) and returns the first widget whose GTK widget name matches `name`, or `null`.
- `walk(root, visit)`: pre-order depth-first walk of a GTK4 widget subtree.
- `settle(ms = 300)`: awaits a GLib main-loop timeout so async UI and D-Bus operations settle.

### Runnable Example

```bash
# Copy extension/ into scratch and boot the real Preferences window under Xvfb
COPY="$FLOCKIT_SCRATCH_DIR/ext-copy/weatherglass@vijaybala.dev"
rm -rf "$COPY" && mkdir -p "$(dirname "$COPY")"
cp -r "$REPO/extension" "$COPY"
glib-compile-schemas "$COPY/schemas"

cat > "$FLOCKIT_SCRATCH_DIR/check-prefs.mjs" <<EOF
import { openPrefs, findByName } from 'file://$REPO/scripts/qa/ext-prefs-driver.mjs';

const { window, settings, group } = await openPrefs(ARGV[0]);
const dataSource = group('Data source');
if (!dataSource)
    throw new Error('Data source group missing');
dataSource.set_name('qa-probe-group');
if (findByName(window, 'qa-probe-group') !== dataSource)
    throw new Error('findByName did not resolve widget by GTK name');
print('PREFS DRIVER OK provider=' + settings.get_string('provider'));
EOF

"$REPO/scripts/qa/ext-sandbox.sh" --xvfb --keyring=unlocked -- \
  gjs -m "$FLOCKIT_SCRATCH_DIR/check-prefs.mjs" "$COPY"
```

---

## Safety Rules (`docs/QA_ENV.md` §10)

Every run using these helpers must obey the repository QA safety rules:

1. **Never run `kill $(pgrep -x gjs)` or any unscoped `pkill gjs` / `pkill gnome-shell`.** On a shared host `gjs` matches display-manager helpers and other workers. Use `ext-sandbox.sh` for bus isolation and its targeted runtime-dir reaper.
2. **Never put the headless shell launch string in an inline command, `bash -c`, `grep`, or `pgrep`.** That launch command lives **only** inside `extension/tools/shell-golden.sh`; its cleanup runs `pkill -9 -f` on that command string and will kill any inline shell containing it.
3. **Never run T2 or T3 without `/tmp/opencode/wg-shell.lock`, and never run two headless shell boots concurrently.** Always go through `ext-shell-cards.sh` for T2.
4. **Never run `card bless` in the worktree or main checkout.** `ext-shell-cards.sh` always renders inside a throwaway copy under `/tmp`. Re-blessing checked-in goldens is an operator-host ceremony (OG-1 on GNOME 51.1).
5. **Never run `extension/install.sh`, `app/install.sh`, `gnome-extensions enable`, or anything that writes to `~/.local/share/gnome-shell/extensions/`, `~/.local/bin/weatherglass`, `~/.config/weatherglass/`, or the real dconf database.**
6. **Never work in the live main checkout (the deployment tree), and never `git push`, open a PR, or merge from a QA run.**
7. **Never upload to extensions.gnome.org, bump `extension/metadata.json` `version`, or edit `shell-version`.**
8. **Never raise `WG_SHELL_BUDGET` or `WG_SHELL_THRESHOLD` to force a failing check green.**
9. **Never run app tests with the repository as the current directory** (they write PNGs into CWD), and keep `git status --porcelain` free of scratch files.
10. **Keep provider traffic polite:** no load loops against Open-Meteo, MET Norway, NWS, AirNow, or OpenAQ, and never alter MET Norway's identifying `User-Agent`. Never use real API keys in worker QA runs.
11. **Delete only what you created in `/tmp/opencode`**, and reap only your own `/tmp/wgqa-rt.*` runtime directory.
12. **Never commit with a personal email address;** use the repository noreply identity documented in `AGENTS.md`.
