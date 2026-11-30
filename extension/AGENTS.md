# AGENTS.md — Weatherglass

GNOME Shell 45-51 weather extension (uuid `weatherglass@vijaybala.dev`,
GPL-2.0-or-later). JavaScript/GJS, Cairo painting, no build step.
Optional air quality (US EPA AirNow or OpenAQ v3, off by default) runs
beside the weather pipeline and has its own rules section below.

Maps to read before the rules: [docs/onboarding.md](docs/onboarding.md)
(module map, boot sequence, fetch pipeline) and
[docs/air-quality.md](docs/air-quality.md) (AQI contracts, failure
matrix, keyring rules, test seams, operator gates).

## Workflow rules

Monorepo workflow lives in [../AGENTS.md](../AGENTS.md) and wins on
worktrees, branch base (`main`), identity, push/merge approval, and
cleanup. Do extension work in a topic-branch worktree from `main`; do
not push, open a pull request, or merge until the operator explicitly
says to. This file keeps only the extension-specific verification,
codebase, and release-review rules below.

## Identity & PII

Follow the repo-wide identity and PII hard rules in
[../AGENTS.md](../AGENTS.md) for every commit, merge, and release note.

## Verification gates (run in this order before reporting done)

```sh
bash tools/certify.sh        # THE gate: staged fast->slow and exit-0 gated
```

`certify.sh` runs, in order: syntax + import graph; the unit locks in
`tests/*.test.mjs` — every file matching that glob is its own stage, so
a new lock needs no registration (color space, glyph-bar verdicts, chart
slot/plateau regressions, WMO day/night mapping, almanac, formatting,
advisory parsers, the auto-location chain, provider `parse()`, the
system dark/light verdict, the HTTP seam — mocked in `http`, real
libsoup on loopback in `http-live` — the seven `aqi*` suites, and the
`guide` lock — EGO best-practice token rules over the shipped modules,
see [BEST-PRACTICES.md](BEST-PRACTICES.md)); the scenario matrix —
every glyph pose × ground tier × day/night rendered offscreen and
**pixel-graded** by `tools/certify-pixels.py` against the contrast
each ground was promised; card previews and the coverage grid
(`tools/out/cards`, `tools/out/demo`, each glyph's family re-derived
from measured pixels); the motion frames (`tests/motion-frames.mjs`,
graded by `certify-pixels.py --motion` for rain-lane occupancy and
storm-bolt presence — choreography the static matrix cannot see); the
ONLY golden lock — every golden-named fixture rendered as REAL St
widgets inside a disposable headless gnome-shell, byte-diffed against
blessed rendered truth (`tools/shell-golden.sh`, host-gated: SKIPs
without gnome-shell); finally `package.sh` → `zipcheck.sh` (nested-shell
boot proof of the real dist zip) and `shexli-check.sh` (the review
engine EGO itself runs -- host-gated; its exit code is a lie, the gate
reads its JSON). Only `CERTIFIED` on its output counts as done for the
host shell — and when the host-gated golden lock does run, it must have
real fixtures: a fatal probe report or zero expanded slugs is a FAIL by
design, never a silent PASS over emptiness. A release ZIP additionally
owes the all-declared-shells certification owned by the release skill:
host green alone never proves the older majors in `shell-version`.

- Every bug fixed gets a **named regression lock** in `tests/` —
  e.g. "the Kilimanjaro plateau keeps every hour column". Pure logic
  goes in a `*.test.mjs`; anything a screenshot could catch must also
  be representable as a matrix cell with an expected family.
- Visual changes cannot be confirmed locally: GJS caches extension
  modules per process, so toggles never reload code. Ask the operator
  for **one logout/login**, then verify from their screenshot
  (pixel forensics with PIL against measured grounds, never eyeball).
- A fixture slug without a blessed PNG fails `card check` ("has no
  blessed golden -- bless first"), and a restyled card mismatches. New
  or restyled cards therefore keep the golden stage red until the
  operator blesses them on the blessed GNOME 51.1 host — new goldens
  are public imagery and need operator approval (release skill). Never
  bless in a worktree to turn the stage green, and never raise
  `WG_SHELL_BUDGET` / `WG_SHELL_THRESHOLD` to pass. The air-quality
  feature's owed set is
  [`../scripts/qa/ext-golden-manifest-108.txt`](../scripts/qa/ext-golden-manifest-108.txt)
  (26 restyled advisory/i18n slugs + 6 new `aqi-*` slugs); the bless
  ceremony is gate OG-1 in docs/air-quality.md.
- On a worker host `CERTIFIED` is out of reach (goldens are valid only
  on the blessed host). Prove what the host can with the
  `../scripts/qa/ext-*` helpers —
  [`../scripts/qa/README-extension.md`](../scripts/qa/README-extension.md):
  `ext-sandbox.sh` (private D-Bus session, XDG dirs, optional Xvfb, and
  a Secret Service that is unlocked, locked, uninitialised or absent),
  `ext-shell-cards.sh` (structural renders and a same-host differential
  against a base ref, in a throwaway copy, serialized under
  `/tmp/opencode/wg-shell.lock`), `ext-prefs-driver.mjs` (the real
  `prefs.js` window under Xvfb), `ext-gettext.sh` (user-space gettext).
  No unscoped kills of `gjs` or `gnome-shell` on a shared host, and no
  real API keys in any test, fixture, or QA run.
- `tests/soup-mock.mjs` must be imported **before** the module under
  test; an unrouted request fails the test. The mock replaces
  `send_and_read_async` and `Soup.Message`'s `get_status`, so it cannot
  see what libsoup itself does: redirect following, the warning that
  prints a rejected header value, and `get_status()` throwing for a
  code outside the `Soup.Status` enum (a real 429 does — measured on
  libsoup 3 / gjs 1.88). A mocked lock proves the client's state
  machine, not the wire: wire-level claims need a loopback
  `Soup.Server` lock in the style of `tests/http-live.test.mjs` (it
  needs a working `lo`; its header carries the network-namespace
  invocation).
- A new top-level module is registered by hand in **seven** lists: the
  `cp` and `zip` lists in `tools/package.sh`, the fallback loop in
  `install.sh`, `OURJS` in `tools/qa/run.sh`; `tools/imports-check.mjs`
  when it is shell-free; the probe copy loops in `tools/shell-golden.sh`
  and `tools/film.sh` when `menu.js` imports it, even transitively
  (miss that one and every card dies at boot). The `guide` lock checks
  all seven. A module with user-visible strings also goes in
  `po/POTFILES`.
- `schemas/gschemas.compiled` is tracked but never shipped (`package.sh`
  fails a zip that carries it). After editing the schema XML, run
  `glib-compile-schemas schemas/` and commit both; the `guide` lock
  compares them for the `aqi-*` keys.
- After touching a user-visible string, run `bash tools/i18n-build.sh`
  and commit `po/` **and** `locale/` together (EGO ships the compiled
  catalogs; `TRANSLATORS` comments are extracted into the template).
- `po/` and `locale/` churn from builds: `package.sh` rebuilds the
  catalogs, and `certify.sh` ends by restoring both directories from
  the index — so stage or commit deliberate catalog changes before
  running it. After a bare `package.sh`, `git checkout -- po/ locale/`
  before committing.

## Referee & palette rules (the bugs that shipped taught these)

- `lumOf()` is **WCAG (gamma-corrected) luminance**, not a plain
  channel mean: daylight grounds read ~0.3–0.7, never 0.8+. Never
  calibrate a threshold from plain-mean numbers (the v6 regression:
  a 0.62 bar in WCAG space silently made every day card "night").
  Prefer deriving gates from `pickInk` — the verdict labels get — over
  new magic numbers.
- The glyph legibility bar has **one home**: `painter.GLYPH_INK_BAR`
  re-exported as `chart.GLYPH_BAR` + `tileGlyphPale`. Menu verdict,
  chart strip, painter ink tier and the certification matrix all read
  that number — adding a fourth gate with its own constant is banned.
- Luminance sampling of composited grounds is useless (sky + glass +
  blur + fill); the day/night flag + sampled-ground referee is what
  works. Documented at `painter.groundLight()`.

## Air quality, keys & network rules

The contracts, the EPA tables and the full failure matrix live in
[docs/air-quality.md](docs/air-quality.md). These are the rules a
change must not break; each one is held by a lock in `tests/aqi*.test.mjs`,
`tests/http*.test.mjs`, or the `guide` lock.

- **Off means zero.** With `aqi-provider = 'none'` (the default) there
  is no AQI request, `gi://Secret` is never loaded, the keyring is
  never touched, and the card gives the row 0 px.
- **Weather never waits.** `WeatherCoordinator.fetch()` paints the
  forecast, then fires `_resolveAqi()` without awaiting it. An AQI
  failure may only hide the AQI row — it never reaches the weather
  error path, the retry backoff, or the panel icon. Failures are silent
  on the card; the detail is shown only in Preferences (Data → Air
  quality).
- **Keys live in the keyring and nowhere else.** GSettings holds
  exactly two `aqi-*` keys (`aqi-provider` and the `aqi-credentials-rev`
  change counter); a third fails the `guide` lock. A key is a local
  variable for one fetch — never on `this`, never read back into a
  widget (Preferences shows `AQI_KEY_MASK`), never in a log. Errors are
  `AqiError` with the fixed message `air quality: <kind>`; URLs pass
  through `redactUrl`; the one log line is
  `Weatherglass: air quality <status>` on a status change; AQI code
  never calls `logError` (which would also fail `zipcheck.sh`). Tests
  use the canary keys in `tests/aqi-fixtures.mjs` and assert they
  appear in no message or captured log.
- **libsecret goes through `AqiSecretStore` only** (`aqi-secret.js`):
  `gi://Secret?version=1` imported dynamically on first use, async
  calls only — no `*_sync`, no `Gio._promisify` on `Secret`.
  `Secret.Service.get` and `Secret.Collection.for_alias` are banned
  everywhere: on a bus without a Secret Service they print an
  in-process `libsecret-CRITICAL`, and `zipcheck.sh` fails on any
  `CRITICAL` line. The shell process does a non-interactive `lookup()`
  and nothing else (`Secret.password_search` with `LOAD_SECRETS`,
  without `UNLOCK`); `Secret.password_lookup` is banned there because a
  locked login keyring answers it with the system unlock prompt during
  a background refresh. Interactive unlock, store and clear belong to
  `prefs.js`, on an explicit user action.
- **One HTTP helper.** Every request goes through `weather.js`
  `getText()`. Keyed requests pass `noRedirect: true`, so a 3xx
  surfaces as `HttpError` instead of carrying the key to another
  origin; `getText` refuses a header value containing CR, LF or NUL
  and names only the header. Hosts are the constants in
  `AQI_PROVIDERS`; coordinates go out at four decimal places.
- **Third-party text is hostile.** Station, provider, licence and
  reporting-area names pass through `cleanText()` and render as plain
  `St.Label` text, never markup; attribution is clamped view-side
  (`AQI_ATTRIB_MAX_CHARS`); `sourceUrl` is built from a validated
  integer id, never copied from a response.
- **Four shell-free modules.** `aqi.js`, `aqi-client.js`, `aqi-view.js`
  and `aqi-secret.js` import no `St`, `Clutter`, `Gtk`, `Gdk`, `Adw` or
  Shell resource, so the shell, `prefs.js` and plain `gjs -m` tests all
  load the same code. Keep them that way.
- **Strings.** Every AQI msgid is an `N_()` literal in `aqi-view.js`
  with a `TRANSLATORS` comment, translated at call time and never at
  module load; pollutant codes are never translated. The copy is locked
  verbatim in `tests/aqi-view.test.mjs` — a wording change is a copy
  decision, not a refactor.
- **EPA math is table-driven.** Breakpoints are integer quantum tables
  from the EPA documents cited in docs/air-quality.md, with the
  truncation and half-up rules written out there. Do not simplify them
  into float comparisons; the reference vectors in `tests/aqi.test.mjs`
  exist to catch exactly that.
- **Extension only, for now.** Air quality changed nothing under
  `../app`, `../shared`, or the byte-synced `painter.js` / `sky.js` /
  `moon.js`. The extension's dense advisory slabs deliberately differ
  from the app's until the app follow-up lands (docs/air-quality.md,
  "Deliberate v1 divergence") — do not mirror AQI or advisory-slab
  tokens across as a side effect of extension work.

## Codebase notes

- `painter.js` owns the glyph palettes and the palette referee
  (`groundLight()`): day/night flag on a sampled surface decides ink
  vs glow; `pale: true` is the caller override for dark slabs; label
  and glyph share one `pickInk` verdict per surface. Do not reintroduce
  luminance crossovers — they provably cannot survive the composited
  card.
- `menu.js` `_applyTileInk()` is the single place tile labels + glyph
  glow are judged together (hover glass / selection glass composited
  before `pickInk`). St.Button has **no** `hovered` property — hover
  tracking uses Clutter ENTER/LEAVE events into `panel._hoverDay`.
- `menu.js` keeps advisories and the AQI row in one `.aw-alerts` stack
  with one `_expandedKey` slot (an advisory id or `'aqi'`): at most one
  body is open. `setAqi(aqi, { defer })` parks an appear or disappear
  while the menu is open, `flushAqi()` applies it on open/close, and
  `clearAqi()` removes the row — the card must not jump under a reader.
- `animation.js` `WarningIcon` takes `palette: 'dense'` for card
  advisories only; the panel icon keeps the default palette.
- St CSS has no custom properties: the tokens in `stylesheet.css` are
  literals, and `tests/aqi-card.test.mjs` locks the advisory and AQI
  ones.
- Keep the reviewer's pet peeves away: no defensive try/catch without a
  concrete failure mode, no mojibake, no filler comments.
- `?.` is banned on guaranteed APIs by the `guide` lock. Only
  `weather.js` and `aqi.js` are exempt (`CHAINING_EXEMPT`), because
  provider JSON fields are genuinely optional — do not widen the list
  to quiet a finding.
- The `guide` lock bans `.destroy(` in `prefs.js` (GTK4 removed
  `GtkWidget.destroy`), which is why the keyring store's cleanup is
  `AqiSecretStore.cancel()`.
- GSettings `get_*` throws a GError (JS exception) when a key is absent
  from the resolved schema — the theme watcher's try/catch around
  `org.gnome.desktop.interface` is load-bearing, proven by zipcheck
  (removing it once failed the nested boot). Delete try/catch only
  around calls with a measured non-throwing contract.

## Pre-upload release review (mandatory before any EGO zip)

Before building the ZIP for extensions.gnome.org, review the full diff
since the last released version and simplify the code in its wake
(the anchor is the commit whose bytes last shipped — ancestor-verified,
never the newest tag blindly — then read every hunk side-by-side; the
built artifact is additionally diffed against the zip EGO currently
serves. The commands are skill steps 0 and 2):

1. **Justify every hunk.** Each change must trace to a user-reported
   issue or a shipped PR description. Anything you cannot explain —
   leftovers from debugging rounds, superseded experiments (e.g. a
   signal that never existed, an option whose consumer was deleted) —
   gets removed in a follow-up commit before packaging.
2. **Sweep dead & repetitive code.** Every exported symbol,
   module-level `const`, and import must have a consumer — the sweep
   is a maintained tool (`tools/dead-code-sweep.py`, skill step 0),
   not a hand grep: the hand version covered only declaration-form
   exports and shipped a dead const plus an unused import for
   multiple releases. Delete orphans. Equal or near-equal blocks in
   ≥2 places become a helper (see gjs.guide "Use Helper Functions
   Instead of Code Duplication").
3. **Audit against the official rules.** Apply [BEST-PRACTICES.md](BEST-PRACTICES.md)
   — our working distillation of the EGO
   [review guidelines](https://gjs.guide/extensions/review-guidelines/review-guidelines.html)
   and [best practices](https://gjs.guide/extensions/review-guidelines/best-practices.html)
   — to every file that changed since `$PREV`: lifecycle cleanup,
   process isolation, modern GJS, clean-code rules, settings/metadata
   hygiene, and ZIP contents. The token rules (no `?.` on guaranteed
   APIs, no `typeof`-function checks, silent catches, lifecycle flags,
   line length, schema hygiene, entry-point shape) are machine-enforced
   by the `guide` lock in `tests/guide.test.mjs` — this audit is the
   semantic half: what no regex can see. Fix findings in the same pass;
   escalate anything that contradicts how this extension works (e.g.
   the measured-ground referee) with a comment for the reviewer. A
   change to what the extension contacts, stores, or prompts for
   (hosts, keyring, timers, disk) also owes an update to the manifest
   description and to the standing reviewer answers in
   `ego-upload-notes.md`: the `guide` lock keeps the description mirror
   verbatim, but the answers are prose only a reader can check.
4. **Verify & bump.** The version bump rules, the certify gate on the
   release commit, the zip + sha record -- commands in the skill.
   Certification is per shell, not per machine: every major listed in
   `shell-version` must have presented a green guest cert on the same
   zip bytes, refreshed whenever shipped code changed since that cert
   was struck. A shell version without a current cert does not ride in
   the metadata -- and a version that would need branched code to keep
   is dropped, per BEST-PRACTICES.md.
5. **Live verification.** Headless gates prove the zip boots; only a
   live session proves the card. The install/login/surface-walk
   sequence and the byte-identity rule ("the verified zip IS the
   uploaded zip") live in the skill. The air-quality walk (provider
   off, both providers with real keys, a locked login keyring at boot)
   is gate OG-3 in docs/air-quality.md.

Every concrete release command -- review through upload to post-
approval hygiene -- lives in
[`skills/weatherglass-release/SKILL.md`](skills/weatherglass-release/SKILL.md),
in one canonical order (a `guide` lock enforces this file staying
command-free and the skill holding the ritual). Read the principles
above as the *why*; the skill is the *how*.

