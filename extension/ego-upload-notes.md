# EGO upload kit -- integer 14

The release ritual (every command, in order: review, bump, certify,
GitHub release, live gate, captures, publish, README links, upload)
lives in `skills/weatherglass-release/SKILL.md`. This kit holds only
EGO-page material: the artifact identity, the capture list, the
canonical description block, and the standing reviewer answers.

Upload at: https://extensions.gnome.org/upload/
Artifact:  dist/weatherglass@vijaybala.dev.zip  (integer 14; must be
certified on every declared shell, 45 through 51; the EGO-served bytes
must match).

The recorded all-shells certification of integer 14 is the bump commit
9c23a4a (release-v14, PR #105, merged as 4a83bde; zip sha256
8d5e01149977496f288462ac98c4b5bbae10912a7a0fc12b80e0def0af3a6aa1 per
that PR). `main` has moved on under the same integer -- see "Landed
since the integer-14 certification" below -- so a zip built from `main`
today is NOT that certified artifact and needs its own certify run.

## Last shipped (the step-0 audit anchor; update at every upload)

Last shipped commit: 1b543fe
(integer 13, EGO serial 23 / pk 77951; the integer-14 audit used
1b543fe, the release-v13 merge, as its base: shipped changes since are
the `sky-floor` preference (`Show ground scenes` toggle, defaulting to
`false`) and `sky-floor-scene` preference (`Ground scene` selector:
`auto`, `hills`, `beach`, `chalet`, `koi`, `frogs`, defaulting to
`beach` Cape Cod seashore when enabled) in `prefs.js`, `menu.js`,
`extension.js`, `schemas/`, and `po/locale`, plus `live-temp` runtime
sync and upgraded seasonal/weather ground scenes in `sky.js` (`C2` Cape
Cod National Seashore with Nauset Light on headland bluff, spinning
beacon, gaff schooner, curved bay tides, and beach crab; `S2` 3D faceted
Swiss Alps massif with Mönch, Matterhorn, and Eiger for the Alpine
chalet & snowman scene; summer/winter seasonal adaptations across `C1`,
`C2`, `S2`, `K1`, `T3` at `<= 0°C`; moonlit `C1` pastoral hills & lit
windmill at night; rolling fog overlay across ground scenes; rain
splashes/ripples scoped to `K1` and `T3`); dead-code sweep clean.)

Integer 14 adds the `Show ground scenes` (`sky-floor`, default `false`)
and `Ground scene` (`sky-floor-scene`, default `beach`) settings in
`prefs.js`, `menu.js`, `extension.js`, and `schemas/`, translates the
new ground scene options across all 21 locales (`po/` and `locale/`),
and upgrades the ground scene landscapes in `sky.js` (Cape Cod National
Seashore with Nauset Light on a grassy/rocky headland bluff, spinning
beacon, gaff schooner, curved S-curve bay tides, and beach crab; 3D
faceted Swiss Alps massif for the Alpine chalet & snowman scene;
summer/winter seasonal adaptations across all ground scenes driven by
`live-temp <= 0°C`; moonlit pastoral hills and lit windmill at night;
rolling advection fog banks in fog conditions; and rain splashes/ripples
scoped to the pond scenes).
The upload imagery is the goldens,
so the v7-era lesson -- live-photo sets that "photograph whatever bugs
shipped then" -- no longer applies: see skill step 5.

### Landed since the integer-14 certification (documented at 6a813bd)

This kit records no upload of integer 14: the anchor above is still
integer 13. The newest GitHub release is v12 (published 2026-10-30;
checked 2026-11-29) -- the `v14` and `v17` releases are older
serial-named tags from October, not integers 14 and 17 -- so nothing
was released there for integer 13 or 14 and the skill step-3 lineage
line applies. If integer 14 did go to EGO from the 9c23a4a build,
record it in the anchor (skill step 9) and the changes below ship as
integer 15; if it did not, they ship as integer 14. Either way they
are outside the audit and certification recorded above, so the next
step-0 audit must cover them:

- 9704c3e -- preferences Preview page follows the live weather
  condition and the dropdown's aspect ratio (`prefs.js`, `menu.js`).
- 0a74029 (#107) -- the animation switch is split in two: `animate`
  (`Animate the icon`, panel icon only) and the new `animate-menu`
  key (`Animate menu sky`, default `true`: menu sky backdrop, chart
  transitions and hourly scroll); `show-icon` is relabelled `Show
  weather icon`. Touches `animation.js`, `extension.js`, `menu.js`,
  `prefs.js`, `schemas/` and all 21 locales.
- 6a813bd (#114, GH #108) -- optional air quality from US EPA AirNow or
  OpenAQ v3, off by default. Four new shipped modules (`aqi.js`,
  `aqi-client.js`, `aqi-secret.js`, `aqi-view.js`, all in the
  `tools/package.sh` zip list), two new settings keys (`aqi-provider`,
  default `none`; `aqi-credentials-rev`, an integer change counter),
  an `Air quality` group on the preferences Data page, a collapsible
  AQI row on today's card (`menu.js`, `stylesheet.css`), key redaction
  in the shared HTTP helper (`weather.js`), the manifest pitch (one
  bullet and one privacy paragraph, mirrored below) and all 21
  locales. Design and contracts: `docs/air-quality.md`.

Gate state those changes leave behind: #114 added six `aqi-*` card
fixtures to the golden registry (`aqi-c3-airnow-stack-s2`,
`aqi-c4-openaq-solid-light-expanded`, `aqi-c6-beyond-500`,
`aqi-accordion-adv-to-aqi`, `aqi-rtl-ar`, `aqi-de-usg-wrap`) but
`tools/golden/shell/` was not re-blessed -- it still holds the 99 PNGs
of the integer-14 bump, none of them `aqi-*`. The feature's own
manifest, `../scripts/qa/ext-golden-manifest-108.txt`, lists the delta
it expects on the blessing host: 32 slugs, the 6 new ones plus 26
existing cards expected to change (the five `advisory-*` and all 21
`i18n-*`). The golden lock fails any registry slug that has no blessed
PNG, so `CERTIFIED` is out of reach on `main` until the
operator-approved bless ceremony (skill step 2) lands them. None of
the upload images below is in that manifest.

## Before uploading (manual verification gate)

The full gate is skill steps 1-6; in short: bump the manifest integer
before the final build, certify the release commit, install the exact
artifact, one logout/login, walk panel + menu in dark/light theme, all
three backdrop styles, hover + selected tiles and prefs, then cast
the demo video from this build with film mode (below) and rehost it
on the v8 GitHub release
-- byte-identical zip verified = zip uploaded. The card screenshots
need no reshoot: they are the goldens below. The preferences capture
is the exception and is currently stale (see Screenshots).

Must-sees to add to the walk for the changes listed above: `Animate
the icon` and `Animate menu sky` each stop only their own animation;
with air quality off (the default) today's card shows no AQI row and
nothing prompts for the keyring; with a provider and a saved key
(Preferences, Data page, `Air quality` group) the AQI row appears on
today's card and expands.

## Screenshots (upload in this order -- the goldens themselves, prefs last)

Upload imagery IS the golden lock (`tools/golden/shell/`, re-rendered
and diffed at a zero-changed-pixel budget by the `golden lock (shell)`
stage of `tools/certify.sh`; the tree has no `.github/` workflow, so
that certify stage, not a push hook, is what holds them; rationale in
skill step 5). These replace
the old live-photo set entirely -- the one honest exception is the
prefs window, which goldens (cards) cannot photograph:

1. cov-clear-night.png       -- hero: night sky, moon, temperature curve
2. cov-clear-day.png         -- clear day, ink glyphs on the bright foot
3. cov-clear-descent-early.png   --} golden hour as a passage:
4. cov-clear-golden.png          --}  same Berlin evening at four clock
5. cov-clear-descent-afterglow.png --}  readings (night glyphs flip
6. cov-clear-descent-twilight.png  --}  family mid-strip)
7. cov-storm-night.png       -- lightning + glow-family rain at night
8. cov-moon-new-day.png      -- the new moon as a visible dark disc
9.  style-solid-dark.png     --} backdrop styles: solid and accent,
10. style-solid-light.png    --}  each in dark and light themes
11. style-accent-dark.png    --}
12. style-accent-light.png   --}
13. screenshots/05-preferences.png -- prefs window (window-sized)

All twelve goldens above exist in `tools/golden/shell/` and none is in
the 32-slug manifest named above.

The prefs capture is STALE and needs a reshoot before the next upload:
the file dates from 2026-09-29 (commit 3f325b6, the v5 era) and shows
a Display page that no longer exists -- `Show animated icon` (now
`Show weather icon`), the old `Animate the icon` subtitle, and a `Menu
background` group without `Use system theme`, `Show ground scenes`,
`Ground scene` or `Animate menu sky`. The skill's rule is that this
image is replaced when the prefs UI changes; it has changed several
times since.

The set carries no air quality image. Once blessed, the six `aqi-*`
goldens are candidates (`aqi-c3-airnow-stack-s2` is the collapsed row
under an advisory stack; `aqi-c4-openaq-solid-light-expanded` is the
open drawer); whether one joins the upload order is an operator call.

## Video

The demo video is GENERATED, not hand-recorded: film mode
(`tools/film.sh`, #60) casts `weatherglass-demo-card.mp4` headlessly
from a disposable nested gnome-shell -- the same engine and the real
widgets the golden lock certifies, with only the scene fixture-forced
(clock + weather, the hero card) and the timing real: chart morphs,
the animated sky and the scripted beats run live on the nested frame
clock (ritual: skill step 5; frames are not byte-diffable, so the
goldens remain the pixel canon). Rehost on the GitHub release (tag
v8). The video is pending only if the generating host lacks
gnome-shell or an h264 encoder -- film mode then SKIPs the encode
loudly; the URL is stable, so a later attach lights the EGO demo link
with no zip re-upload (attach well before approval is plausible).
The v8 release carries `weatherglass-demo-card.mp4` today (checked
2026-11-29), so the manifest link resolves; that file was attached on
2026-10-12, before ground scenes and air quality existed.
Direct link for the EGO description:
https://github.com/vijaybala-lang/weatherglass/releases/download/v8/weatherglass-demo-card.mp4

## Description text (for the EGO page)

**Canonical source: the `description` field in `metadata.json`.** EGO
renders the extension page from the uploaded zip's manifest, so every
upload replaces the site copy with the manifest's text -- the old
upload-form textarea is gone. Edit the pitch in the manifest (a PR, so
it stays reviewed); the mirror below is generated from the manifest and
must equal it verbatim.

Weather that lives in your top bar.

The panel icon animates with the sky outside - sun, drifting clouds, rain, snow, thunderstorms - beside a live temperature. Open the menu and the whole card is the sky: a live animated backdrop of drifting clouds, twinkling stars and falling precipitation, painted frame by frame.

What's inside:
* Animated menu backdrop with eleven scenes, from clear sun and moon to fog, sleet, hail and lightning
* Hourly chart: switch between temperature, precipitation or wind
* The moon carries the real lunar phase at night; sunrise and sunset bathe the card in golden-hour light
* Eight days of forecast tiles, current conditions at a glance
* Official weather advisories where a public source covers your location (US, Canada, Norway, most of Europe)
* Optional air quality from US EPA AirNow or OpenAQ: the index, its category and the main pollutant on today's card - off by default
* 21 languages with full bidirectional support: the entire card mirrors in Arabic, Hebrew, Persian and Urdu
* Metric or imperial units, 12- or 24-hour clock, live scene previews in preferences
* Three backdrop styles: animated sky, solid, or theme background with accent charts

Weather data from Open-Meteo (global), Met.no (ECMWF) and NOAA NWS - choose your favourite forecaster, no API keys needed. Location: detected automatically through GNOME's own location service (IP lookup where none is available), or a city you pick.

No accounts, no tracking, no analytics: weather requests go straight from your machine to the provider you choose. Official weather advisories are fetched for your location from the responsible public services (NOAA NWS, Met.no, Environment Canada or MeteoAlarm) - also keyless and direct. Automatic detection prefers the system location service, with the standard GNOME prompt naming this extension; its IP-lookup and city-label fallbacks each contact one free keyless endpoint and are used only when needed. Nothing is cached on disk.

Air quality is optional and off by default. If you turn it on, you add your own free API key from AirNow or OpenAQ. The key is kept in your GNOME keyring, never in settings or logs, and your location and key go straight from your machine to the provider you chose, only while it is on.

Demo: https://github.com/vijaybala-lang/weatherglass/releases/download/v8/weatherglass-demo-card.mp4

## Standing answers for the reviewer

- Try/catch: every remaining catch guards a genuinely throwing API
  (network sends, JSON parsing of provider payloads, Intl with odd
  locales, GSettings keys a distro schema may lack, Clutter transforms
  on unlinked actors). Removal is proven fatal by the nested-boot
  gate. The stylesheet load/unload blocks flagged last round are gone
  (`enable()` and `disable()` call the theme load/unload bare). Two
  more families exist today: opening a link in the default handler
  (`Gio.AppInfo.launch_default_for_uri` in `menu.js`, `Gtk.UriLauncher`
  with that fallback in `prefs.js`), and the air quality path, where
  every keyring call in `aqi-secret.js`
  and every request in `aqi-client.js` is caught and mapped to a
  status (typelib absent, keyring service absent, collection locked,
  D-Bus error, timeout, cancellation) so a failure can only hide the
  AQI row.
- Non-ASCII: typography only, never decoration. It sits in translatable
  strings (degree signs, ellipses, dashes, the middle dot), in the few
  untranslated text joins that reuse the same marks (the middle-dot
  separator in `menu.js` and `aqi-view.js`, the en dash of a time
  range in `menu.js`, the degree sign and ellipsis in `weather.js`), in the
  unit string `µg/m³`, in the bullet that masks a stored key in
  preferences (`AQI_KEY_MASK`), in two patterns that match a bullet in
  incoming text, and in comments. Icons are drawn, not typed.
- Sky-painter one-letter names are cairo-loop graphics notation
  (cr, sx/sy, R), mirroring cairo docs idiom.
- Timer (formerly EGO-L-004): restructured after the v8 finding -- the
  sky animation source is created on notify::mapped (menu actually mapped)
  and removed on unmap, with an inline safety remove in SkyArea.destroy();
  enable() itself creates no animation source for the menu. The panel
  icon's clock (`WeatherIcon`) follows the same notify::mapped rule and
  is removed in its destroy handler; with `animate` off it never starts,
  and with `animate-menu` off the menu sky never starts. The one source
  armed while enable() builds the indicator is the forecast refresh
  timeout (`WeatherCoordinator.restartTimer()`, one-shot, re-armed per
  `refresh-minutes`), removed inline in `WeatherCoordinator.destroy()`
  together with the location debounce. Chart morph, hourly scroll and
  city-clock timers are removed inline in `ForecastPanel.destroy()`;
  the 12 s preview timeout inline in the indicator's `destroy()`; the
  GeoClue probe caps in `WeatherClient.destroy()`. The local shexli
  stage (`tools/shexli-check.sh`) re-verifies this every certify.
- Schemas: XML only in the zip, per EGO-P-006. Delivery compiles what
  it serves (EGO server-side; the Extensions app locally), so users get
  a working schema without a blob in our package; CLI installs from a
  checkout compile via ./install.sh. (An early v8 build shipped the
  compiled blob for install robustness; the reviewer's engine flagged
  it, and the policy won.)
- Automatic location (new in v7): GeoClue first (system service, standard
  GNOME consent prompt), public-IP lookup fallback with a second endpoint
  on failure, reverse-geocode used only to label coordinate-only fixes.
  One HTTP GET per detection (cached 30 min), all to documented keyless
  endpoints; disclosed in the manifest pitch and README Privacy.
- Desktop-entry registration: while automatic detection is ON, one
  NoDisplay, Exec-less entry ("Weatherglass", with X-Geoclue-Reason) is
  written to XDG data applications so the GNOME consent agent -- which
  only prompts for apps resolvable to a desktop file -- can name this
  extension honestly. Removed on toggle-off and on extension disable.
  No other file writes outside the extension directory (an air quality
  key, if the user saves one, goes to the keyring through libsecret
  from the preferences window -- see the air quality answer below).
- Known limitation (consent agent): on our test platform (Fedora 44,
  GNOME 50.5, geoclue 2.8.2) the shell's GeoClue consent agent does not
  answer extension-originated requests at all -- not a deny, silence to
  the D-Bus timeout -- even with the desktop entry installed; upstream
  code says resolvable apps get the prompt, so this is a platform bug
  we are reporting, not a workaround. Where the agent does answer, the
  desktop entry yields the standard named prompt; where it does not,
  the attempt is capped at 5 s, falls back to the IP lookup (the
  pre-v7 behavior), and backs off -- never a hang, never a wrong label.
- Air quality (optional): off by default (`aqi-provider = 'none'`);
  when off, no network request is made and `gi://Secret` is never loaded
  or touched. When enabled, the user chooses either US EPA AirNow or
  OpenAQ v3 and supplies their own free personal API key. Keys are stored
  only through `libsecret` (`gi://Secret?version=1`, dynamically imported
  on first use, schema `dev.vijaybala.weatherglass.AirQualityKey` in
  `Secret.COLLECTION_DEFAULT`) using asynchronous calls only (no `*_sync`
  methods, no `Gio._promisify` on `Secret`, and no `Secret.Service.get`
  or `Secret.Collection.for_alias`). In the shell process, keys are
  looked up non-interactively via `Secret.password_search` with
  `SearchFlags.LOAD_SECRETS` and without `UNLOCK`, so a locked login
  keyring never triggers an unlock prompt; interactive unlock, store,
  and clear happen only in `prefs.js` on explicit user action. Keys are
  never written to GSettings (the schema stores only `aqi-provider` and
  an integer `aqi-credentials-rev` change counter) or logs (errors use
  status-only `AqiError`; the AirNow key travels as an `API_KEY` query
  parameter, so URLs pass through `redactUrl` before any error text is
  built, while the OpenAQ key travels in an `X-API-Key` header and
  never enters a URL; the sole log line is `Weatherglass: air quality
  <status>` on status change, and no fetch, key or keyring path calls
  `logError`). Requests go over HTTPS only to constant
  hosts `www.airnowapi.org` or `api.openaq.org` (coordinates rounded to
  four decimal places) and only while enabled. The air quality path
  creates no timer in `enable()`: one request-deadline
  `GLib.timeout_add_seconds` source (10 s) and one `Gio.Cancellable`
  exist per in-flight request, are removed when it settles, and are
  removed/cancelled inline in `AqiClient.destroy()` (plus
  `AqiSecretStore.cancel()` in `WeatherCoordinator.destroy()` and on
  prefs close). Nothing is written to disk outside the keyring; all AQI
  and station caches live in memory only and die with `disable()`.
  Full contracts: `docs/air-quality.md`.

## EGO numbers uploads; they are NOT our version integer

Every upload lands in the All-Versions table under SweetTooth's own
counter (at the v8 round our 12 uploads had run 1..12 no matter what
the metadata said; integer 13 landed as serial 23), and the zip Served
for download is re-stamped: metadata.json
arrives with "_generated: Generated by SweetTooth", keys reordered,
and "version" REWRITTEN to the serial. Consequences, learned the slow
way during the v8 review round:

- A "version 11/12" on the review page is not a repo bump: our integer
  stayed 8 the whole round (and the review-round-never-bump rule says
  it must -- same integer, new sha).
- The GNOME 50 shell updater compares the INSTALLED metadata version
  against the SERVED serial. To verify an install without the shell
  silently overwriting it, the installed copy's integer must sit ABOVE
  the newest active serial (v8 round: installed 10 > served 9).
- "Rejected" next to a serial is not always a reviewer finding: an
  upload superseded by a newer one is AUTO-rejected (serial 10 was).
  Read "Previous Reviews on this Version" before panicking.

## After approval

- The metadata "url" points at the GitHub repo per the EGO review
  guidelines (must be a GitHub/GitLab project URL) -- keep it there even
  after approval; link the EGO page from the repo README instead.
- Keep integer version bumps for every future upload (next: 15).
