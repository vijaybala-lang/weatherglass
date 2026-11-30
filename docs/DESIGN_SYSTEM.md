# WeatherGlass Design System

> **Status:** living spec, discovered from the code at `0a74029`. **Intended home:** `docs/DESIGN_SYSTEM.md`.
> **Companions:** `docs/brand-style-guide.html` (visual specimen) and `docs/design-system.json` (machine registry).
> **Gate:** any change to the values below must still pass `python3 scripts/check-design-parity.py`.
> **Promoted components:** §6.2 adds four feature-born components from *Support OpenAQ for Air Quality* (GH #108, PR #114 @ `bf225e0`, not yet on `main`).

WeatherGlass ships twice from one design brain:

- the **GNOME Shell extension**: an St/Clutter top-bar indicator plus a 330 px dropdown card, with a GTK4/libadwaita preferences window;
- the **standalone GTK4/libadwaita app** `dev.vijaybala.weatherglassapp`.

There is no web front end. This document is the brand and component contract for both products.

---

## 0. Read this first: the four rules that override everything

1. **Tokens are literals, not variables.** St CSS has no custom properties, and the parity gate greps exact `rgba(...)` strings. The `--wg-*` names in this document are *documentation aliases* only. Always write the literal into `extension/stylesheet.css` / `app/data/style.css`. Never introduce `var()`.
2. **Furniture over the animated sky is always dark glass.** That holds whether the OS is light or dark (`menu.js` `THEME_CONFIG`). Parity check 3b fails any `app/data/style.css` selector line that mentions `.ink-light`/`.ink-dark` together with `day-tile` or `:checked`; lines using `:not(` are exempt, which is how the idle metric-tab ramp passes. Light/dark only re-skins the **solid** menu style and the judged ink.
3. **Text ink over the sky is judged, not chosen.** `chart.js judgeInk()` reads the painted pixels and picks the light or dark family. `ink-policy.js` groups labels so that a row never splits its verdict. Never hard-code white text over sky.
4. **Hierarchy by weight, never by opacity.** Lows are dimmed only to .85/.80 *colour* with weight 400. Dim tiers are fixed colour tokens, not widget `opacity`: fading a widget also fades its emboss and multiplies alphas (.95 × .6 ≠ .62).

---

## 1. Brand identity

### 1.1 Essence
*A weather glass*: a glass orb that holds the day's sky. The product **is** the sky. Chrome stays out of its way: glass slabs, hairlines and type ride on top of a living, physically lit backdrop (sun and moon geometry, twilight, precipitation, ground scenes).

**Personality:** calm, precise, quietly delightful. It behaves like a native GNOME citizen, never a dashboard.

### 1.2 Voice and tone
| Principle | Do | Don't |
|---|---|---|
| Plain and native | "Fetching weather…", "Could not load the forecast" | "Oops! Something went wrong 😬" |
| Say what, then what next | "No matches. Try another spelling, or add coordinates below." | "No results." |
| Consequence in subtitles | "Turn off for zero idle GPU and battery use" | "Disable animation" |
| Verbs on buttons | "Add a City", "Try Again", "Confirm Remove" / "Keep" | "OK", "Yes", "Cancel" for destructive choices |
| Credit data honestly | "All keyless · MET Norway data licensed CC BY-SA 4.0" | Hiding provider or licence |
| Sentence case, ellipsis char `…` | "Search a city" | "SEARCH A CITY", "Fetching..." |

All user-visible strings go through gettext (`_()` / `N_()`); extension translations live in `extension/po/` (built with `extension/tools/i18n-build.sh`), and app 1.0 strings are extracted into `app/po/weatherglass.pot` via `gjs -m app/tools/extract-pot.js`.

### 1.3 Logo and mark
The mark is a **glass weather orb holding a sun and a cloud**, set on a rounded card whose sky runs from deep zenith blue down to an ember horizon.

- **Source of truth (vector, generated):** `shared/art/icon-render.mjs`. It is pure Cairo and deterministic. The extension keeps a byte-synced copy at `extension/tools/icon-render.mjs`, enforced by the parity gate.
- **Rasters in the repo:** `extension/assets/weatherglass-icon-128.png`, `extension/assets/weatherglass-icon-512.png`, and the app icon ladder `app/data/icons/dev.vijaybala.weatherglassapp-{32,48,64,96,128,256,512,1024}.png`.
- **Regenerate:** `cd app && gjs -m tools/branding-icon.mjs`.
- **There are no SVG logo files.** Every size is drawn from the Cairo pipeline rather than scaled. Do not hand-trace an SVG. If a vector export is ever needed, add an SVG surface emitter below the `OUTPUT EMISSION` marker.

**Usage rules**
- Card corner radius = 22.5 % of the edge. A 0.8 %-width white hairline at 20 % keeps the card legible on light pages.
- Minimum size is 32 px. Below that, use the symbolic weather glyph instead.
- Never recolour, outline, add drop shadows, or place the mark on a busy photo. Clear space is ≥ 12.5 % of the edge on all sides.
- The animated demo `extension/assets/weatherglass-demo.gif` is a product shot, not a logo.

### 1.4 Brand colour: the card sky (`icon-render.mjs paintCard`)
| Stop | Hex | Alias |
|---|---|---|
| 0% (zenith) | `#173880` | `--wg-brand-sky-0` |
| 45% (daylight) | `#3d78cc` | `--wg-brand-sky-45` |
| 78% (rose) | `#d18c9e` | `--wg-brand-sky-78` |
| 100% (ember horizon) | `#ffad66` | `--wg-brand-sky-100` |

Use the brand gradient only for the mark, store art and marketing. Inside the product the *live* sky (`sky.js SKY_PALETTES`) is the brand.

---

## 2. Theme model: three menu styles × two OS themes

| Menu style (`menu-style` key) | Surface | Furniture (tiles, tabs, plates) | Text ink | Light vs dark changes… |
|---|---|---|---|---|
| **animated** (default) | Live Cairo sky | **Always dark glass** (`--wg-glass-*` dark values) | Judged per pixel (`judgeInk`) | nothing in the furniture; only the sky palette (day/night) |
| **solid** | Sky + per-theme scrim (`--wg-surface-solid`) | `.aw-dark` / `.aw-light` glass | `.aw-dark` / `.aw-light` families | **everything in §3.1** |
| **accent** ("Use system theme") | Transparent; the Shell popup shows through | `st-mix(-st-accent-color, …)` washes | Shell variant (`theme.js resolveShellDark`) | follows the Shell, not the app |

The app implements all three backdrop styles (`backdropStyle: 'animated' | 'solid' | 'accent'` in `app/src/window.js` / `app/src/prefs.js`): `.sky-on` (`animated`) keeps always-dark furniture over the live sky, `solid` adds the per-theme scrim, and `accent` uses plain Adwaita with an `@accent_bg_color` selection wash.

The theme verdict comes from `org.gnome.desktop.interface color-scheme` via `extension/theme.js` (`resolveIsDark`, `resolveShellDark`; see the `'default'` = light note there, issue #89).

---

## 3. Colour tokens

Every value below was machine-checked against the cited file at `0a74029`. See `design-system.json → tokens.sources`.

### 3.1 Paired light/dark semantic tokens (solid style + judged ink families)
| Alias | Light | Dark | Role | Source |
|---|---|---|---|---|
| `--wg-surface-solid` | `rgba(247, 249, 254, 0.80)` | `rgba(8, 11, 20, 0.78)` | Solid-style card ground: scrim painted over the sky (menu.js THEME_CONFIG.scrimSolid) | `extension/menu.js` |
| `--wg-ink` | `#101823` | `rgba(255, 255, 255, 0.95)` | Primary text (judged ink families; .aw-dark/.aw-light colour) | `extension/stylesheet.css` |
| `--wg-ink-dim` | `rgba(16, 24, 35, 0.66)` | `rgba(255, 255, 255, 0.62)` | Caption tier: .aw-desc / .aw-clockline / placeholder text; app .hero-cond, .section-note | `app/data/style.css`, `extension/stylesheet.css` |
| `--wg-ink-low` | `rgba(16, 24, 35, 0.8)` | `rgba(255, 255, 255, 0.85)` | Forecast lows: dimmed only to .85/.80 + weight 400 (hierarchy by weight, never opacity) | `extension/stylesheet.css` |
| `--wg-ink-faint` | `rgba(16, 24, 35, 0.45)` | `rgba(255, 255, 255, 0.38)` | App-only "Updated …" stamp tier (.hero-updated) | `app/data/style.css` |
| `--wg-tab-idle` | `rgba(16, 24, 35, 0.55)` | `rgba(255, 255, 255, 0.6)` | Inactive metric-tab label (.aw-tab / .metric-tab:not(:checked)) | `extension/stylesheet.css` |
| `--wg-tab-hover` | `rgba(16, 24, 35, 0.8)` | `rgba(255, 255, 255, 0.85)` | Hovered inactive tab label | `extension/stylesheet.css` |
| `--wg-icon-btn` | `rgba(16, 24, 35, 0.75)` | `rgba(255, 255, 255, 0.85)` | Ghost icon button glyph (.aw-icon-btn) | `extension/stylesheet.css` |
| `--wg-icon-btn-hover` | `rgba(16, 24, 35, 0.1)` | `rgba(255, 255, 255, 0.16)` | Ghost icon button hover disc | `extension/stylesheet.css` |
| `--wg-glass-hover` | `rgba(255, 255, 255, 0.4)` | `rgba(16, 20, 28, 0.28)` | Day-tile hover glass (.aw-day:hover). PARITY TOKEN (dark). | `app/data/style.css`, `extension/stylesheet.css` |
| `--wg-glass-selected` | `rgba(255, 255, 255, 0.68)` | `rgba(16, 20, 28, 0.45)` | Selected tile / active tab glass (.aw-day-sel, .aw-tab-active). PARITY TOKEN (dark). | `app/data/style.css`, `extension/stylesheet.css` |
| `--wg-glass-border` | `rgba(16, 24, 35, 0.35)` | `rgba(255, 255, 255, 0.18)` | Hairline on selected glass. PARITY TOKEN (dark). | `app/data/style.css`, `extension/stylesheet.css` |
| `--wg-ink-on-selected` | `#0b1220` | `#ffffff` | Label on selected glass (flip to full-strength ink) | `extension/stylesheet.css` |
| `--wg-emboss` | `0 1px 3px rgba(255, 255, 255, 0.6)` | `0 1px 4px rgba(0, 0, 10, 0.65)` | Card-wide text emboss (.aw-content / .aw-light); switchable via "Text emboss" pref (.aw-flat) | `extension/stylesheet.css` |
| `--wg-emboss-judged` | `0 1px 3px rgba(255, 255, 255, 0.6), 0 0 8px rgba(255, 255, 255, 0.5)` | `0 1px 4px rgba(0, 0, 10, 0.65), 0 0 10px rgba(0, 0, 10, 0.6)` | Stacked glow when a judged ground is < 3:1 (app .emboss-light/.emboss-dark) | `app/data/style.css` |

**Parity-gated literals** (`scripts/check-design-parity.py TOKENS`). These must appear verbatim in **both** stylesheets:
`rgba(16,20,28,0.28)`, `rgba(16,20,28,0.45)`, `rgba(255,255,255,0.18)`, `rgba(16,24,35,0.66)`, `rgba(255,255,255,0.62)`, `rgba(255,255,255,0.85)`, `rgba(255,255,255,0.95)`

### 3.2 Theme-invariant tokens
| Alias | Value | Group | Role | Source |
|---|---|---|---|---|
| `--wg-accent-fallback` | `rgb(50, 128, 220)` | accent | Fallback selection blue when -st-accent-color is unknown (.aw-theme) | `extension/stylesheet.css` |
| `--wg-accent-system` | `-st-accent-color \| @accent_bg_color` | accent | System accent: St -st-accent-color / GTK @accent_bg_color (never hard-code) | `app/data/style.css`, `extension/stylesheet.css` |
| `--wg-accent-drag` | `#3584e4` | accent | Organize-mode drag ghost + drop bar (Adwaita blue 3) | `app/data/style.css` |
| `--wg-focus-ring` | `inset 0 0 0 2px rgba(50, 128, 220, 0.8)` | accent | Keyboard focus ring (.aw-theme): inset 2px accent at 80% | `extension/stylesheet.css` |
| `--wg-danger` | `#c01c28` | status | Destructive fill: city remove pill (Adwaita red 3) | `app/data/style.css` |
| `--wg-danger-hover` | `#a51d2d` | status | Remove pill :hover | `app/data/style.css` |
| `--wg-danger-active` | `#8b1725` | status | Remove pill :active | `app/data/style.css` |
| `--wg-warning-banner` | `alpha(@warning_color, 0.12) / alpha(@warning_color, 0.5)` | status | Stale-data inline banner: @warning_color at 12% fill / 50% border | `app/data/style.css` |
| `--wg-sky-card` | `rgba(13, 15, 23, 0.52)` | furniture | App card over the animated sky (.sky-on card) | `app/data/style.css` |
| `--wg-sky-card-border` | `rgba(255, 255, 255, 0.12)` | furniture | Hairline on sky cards | `app/data/style.css` |
| `--wg-sidebar-shell` | `rgba(8, 12, 18, 0.58)` | furniture | Tinted-glass sidebar over the window sky | `app/data/style.css` |
| `--wg-sidebar-ink` | `#e8edf1` | furniture | Sidebar text | `app/data/style.css` |
| `--wg-sidebar-ink-dim` | `rgba(232, 237, 241, 0.62)` | furniture | Sidebar caption | `app/data/style.css` |
| `--wg-sidebar-row-hover` | `rgba(255, 255, 255, 0.06)` | furniture | Sidebar row :hover | `app/data/style.css` |
| `--wg-sidebar-row-selected` | `rgba(255, 255, 255, 0.11)` | furniture | Sidebar row :selected | `app/data/style.css` |
| `--wg-sidebar-divider` | `rgba(255, 255, 255, 0.10)` | furniture | Sidebar right edge | `app/data/style.css` |
| `--wg-plate-rest` | `rgba(16, 20, 28, 0.34)` | furniture | Window-close plate at rest (button.win-close) | `app/data/style.css` |
| `--wg-plate-hover` | `rgba(16, 20, 28, 0.52)` | furniture | Plate :hover | `app/data/style.css` |
| `--wg-plate-pressed` | `rgba(16, 20, 28, 0.65)` | furniture | Plate :active | `app/data/style.css` |
| `--wg-chip-glass` | `rgba(16, 20, 28, 0.4)` | furniture | "More details" glass pill + NOW badge (.details-toggle / .now-badge) | `app/data/style.css` |
| `--wg-adv-s0-slab` | `rgba(16, 20, 28, 0.52)` | severity | Advisory slab s0: Unknown severity (colourless) | `app/data/style.css`, `extension/stylesheet.css` |
| `--wg-adv-s0-icon` | `#c9d2dd` | severity | Advisory icon s0 | `app/data/style.css`, `extension/stylesheet.css` |
| `--wg-adv-s1-slab` | `rgba(122, 96, 22, 0.55)` | severity | Advisory slab s1: Minor / advisory (amber) | `app/data/style.css`, `extension/stylesheet.css` |
| `--wg-adv-s1-icon` | `#f5c542` | severity | Advisory icon s1 | `app/data/style.css`, `extension/stylesheet.css` |
| `--wg-adv-s2-slab` | `rgba(122, 63, 18, 0.58)` | severity | Advisory slab s2: Moderate / watch (orange) | `app/data/style.css`, `extension/stylesheet.css` |
| `--wg-adv-s2-icon` | `#f07f2e` | severity | Advisory icon s2 | `app/data/style.css`, `extension/stylesheet.css` |
| `--wg-adv-s3-slab` | `rgba(116, 36, 40, 0.60)` | severity | Advisory slab s3: Severe / warning (red) | `app/data/style.css`, `extension/stylesheet.css` |
| `--wg-adv-s3-icon` | `#ff6b72` | severity | Advisory icon s3 | `app/data/style.css`, `extension/stylesheet.css` |
| `--wg-adv-s3-dot` | `#e5484d` | severity | Severe day-dot (tile marker). NOTE: differs from adv-s3-icon #ff6b72 by design (solid dot vs glyph) | `app/data/style.css`, `extension/menu.js` |
| `--wg-adv-ink` | `#f4f7fa` | severity | Advisory text on every slab | `extension/stylesheet.css` |
| `--wg-adv-ink-dim` | `rgba(244, 247, 250, 0.72)` | severity | Advisory "when" + arrow | `extension/stylesheet.css` |
| `--wg-adv-ink-meta` | `rgba(244, 247, 250, 0.55)` | severity | Issuer / meta line | `app/data/style.css`, `extension/stylesheet.css` |
| `--wg-adv-instr` | `rgba(10, 14, 20, 0.35)` | severity | Instruction inset slab | `app/data/style.css`, `extension/stylesheet.css` |
| `--wg-adv-border` | `rgba(255, 255, 255, 0.16)` | severity | Advisory slab hairline | `extension/stylesheet.css` |
| `--wg-metric-temp` | `#f5a624` | data | Temperature curve/area/bars accent (menu.js METRICS.temp); re-safened to >=3.1:1 by contrastSafe() | `extension/menu.js` |
| `--wg-metric-precip` | `#4da3ff` | data | Precipitation curve/area/bars accent (menu.js METRICS.precip); re-safened to >=3.1:1 by contrastSafe() | `extension/menu.js` |
| `--wg-metric-wind` | `#3dcf8f` | data | Wind curve/area/bars accent (menu.js METRICS.wind); re-safened to >=3.1:1 by contrastSafe() | `extension/menu.js` |
| `--wg-ink-dark-judged` | `#101823` | data | chart.js INK_DARK: the dark ink family the judge flips to over bright grounds | `extension/chart.js` |

#### 3.2.1 Air-quality tokens (promoted from #108; ship with PR #114)
The AQI slab is **neutral** glass. Hue appears only in the six category fills. The fills are theme-invariant and do not follow the OS theme, because they are the official US EPA colours tuned for contrast (DEC-8).

| Alias | Value | Role | Source |
|---|---|---|---|
| `--wg-aqi-slab` | `rgba(16, 20, 28, 0.74)` | AQI slab fill on **every** style; hairline is `--wg-adv-border` | `extension/stylesheet.css` |
| `--wg-aqi-ink-dim` | `rgba(244, 247, 250, 0.85)` | `.aw-aqi-dim`: pollutant, age, ticks, meta, attribution (main ink is `--wg-adv-ink`) | `extension/stylesheet.css` |
| `--wg-aqi-fill-border` | `rgba(255, 255, 255, 0.62)` | 1 px border on badge, chip pills and scale segments; carries the edge where a fill fails against the slab | `extension/stylesheet.css` |
| `--wg-aqi-marker` / `--wg-aqi-marker-border` | `#f4f7fa` / `rgba(10, 14, 20, 0.6)` | 4 × 14 px scale marker | `extension/stylesheet.css` |
| `--wg-aqi-f1` | `#5ccf86` + ink `#101823` | Good (0–50) | `extension/stylesheet.css` (class chosen by `aqiFillClass()` in `extension/aqi-view.js`) |
| `--wg-aqi-f2` | `#f2d33a` + ink `#101823` | Moderate (51–100) | `extension/stylesheet.css` |
| `--wg-aqi-f3` | `#ff9a3d` + ink `#101823` | Unhealthy for Sensitive Groups (101–150) | `extension/stylesheet.css` |
| `--wg-aqi-f4` | `#ff6b72` + ink `#101823` | Unhealthy (151–200) | `extension/stylesheet.css` |
| `--wg-aqi-f5` | `#8e44ad` + ink `#ffffff` | Very Unhealthy (201–300) | `extension/stylesheet.css` |
| `--wg-aqi-f6` | `#7e1a36` + ink `#ffffff` | Hazardous (301+; values above 500 print `500+`) | `extension/stylesheet.css` |
| `--wg-slab-focus-ring` | `inset 0 0 0 2px #99c1f1` | Fixed focus ring on slab-borne controls (`.aw-adv-head`, `.aw-aqi-head`, `.aw-adv-link`). Differs from `--wg-focus-ring` on purpose: the accent fails 3 : 1 on dark accents | `extension/stylesheet.css` |
| (reused) `--wg-adv-instr` | `rgba(10, 14, 20, 0.35)` | Pollutant chip and stale-tag inset | `extension/stylesheet.css` |

Adwaita named colours (`@accent_bg_color`, `@warning_color`, `@error_color`) are used by reference and **never** copied as hex into app CSS. They follow the user's accent and theme.

### 3.3 WCAG contrast guidance
**Method.** WCAG 2.x relative luminance. Alpha layers are composited over six real grounds from `extension/sky.js`:
clear-day-horizon `#bfe0f7`, clear-day-zenith `#2e6eb3`, overcast-day-horizon `#b5c2cf`, golden-hour-horizon `#ffb847`, clear-night-zenith `#0a0f26`, storm-day-zenith `#1c2130`

Each figure is the **worst ground**. Emboss `text-shadow` is excluded, because WCAG does not count it. Targets: 4.5 : 1 for body text, 3 : 1 for large/bold text and non-text graphics.

| Pair | Surface | Ratio | Grade | Worst ground | Fix / note |
|---|---|---|---|---|---|
| `solid-dark/ink` | Solid dark | **10.59** | AAA | clear-day-horizon |  |
| `solid-dark/ink-dim` | Solid dark | **5.55** | AA | clear-day-horizon |  |
| `solid-dark/ink-low` | Solid dark | **8.85** | AAA | clear-day-horizon |  |
| `solid-dark/tab-idle` | Solid dark | **5.30** | AA | clear-day-horizon |  |
| `solid-dark/ink-faint` | Solid dark | **3.09** | AA-large | clear-day-horizon | app-only stamp; decorative timestamp |
| `solid-dark/ink-on-selected` | Solid dark + selected glass | **14.68** | AAA | clear-day-horizon |  |
| `solid-dark/metric-temp` | Solid dark | **5.69** | PASS-3:1 | clear-day-horizon | non-text graphic: 3:1 target; chart.js contrastSafe()/lineInk() re-safen at paint time |
| `solid-dark/metric-precip` | Solid dark | **4.40** | PASS-3:1 | clear-day-horizon | non-text graphic: 3:1 target; chart.js contrastSafe()/lineInk() re-safen at paint time |
| `solid-dark/metric-wind` | Solid dark | **5.78** | PASS-3:1 | clear-day-horizon | non-text graphic: 3:1 target; chart.js contrastSafe()/lineInk() re-safen at paint time |
| `solid-light/ink` | Solid light | **10.92** | AAA | clear-night-zenith |  |
| `solid-light/ink-dim` | Solid light | **4.63** | AA | clear-night-zenith |  |
| `solid-light/ink-low` | Solid light | **6.85** | AA | clear-night-zenith |  |
| `solid-light/tab-idle` | Solid light | **3.42** | AA-large | clear-night-zenith |  |
| `solid-light/ink-faint` | Solid light | **2.64** | FAIL | clear-night-zenith | app-only stamp; decorative timestamp |
| `solid-light/ink-on-selected` | Solid light + selected glass | **16.16** | AAA | clear-night-zenith |  |
| `solid-light/metric-temp` | Solid light | **1.24** | FAIL | clear-night-zenith | non-text graphic: 3:1 target; chart.js contrastSafe()/lineInk() re-safen at paint time |
| `solid-light/metric-precip` | Solid light | **1.61** | FAIL | clear-night-zenith | non-text graphic: 3:1 target; chart.js contrastSafe()/lineInk() re-safen at paint time |
| `solid-light/metric-wind` | Solid light | **1.22** | FAIL | clear-night-zenith | non-text graphic: 3:1 target; chart.js contrastSafe()/lineInk() re-safen at paint time |
| `sky/white-ink-unjudged` | Animated sky (raw) | **1.35** | FAIL | clear-day-horizon | FAILS on bright horizon -> judgeInk flips to INK_DARK + emboss; never ship static white over sky |
| `sky/dark-ink-unjudged` | Animated sky (raw) | **1.06** | FAIL | clear-night-zenith | FAILS at night -> judge keeps light family |
| `sky/judged-dark-on-bright` | Animated sky (judge picks dark) | **9.82** | AAA | overcast-day-horizon |  |
| `sky/judged-light-on-dark` | Animated sky (judge picks light) | **4.94** | AA | clear-day-zenith |  |
| `furniture/selected-tile` | Selected tile glass .45 over sky | **3.85** | AA-large | clear-day-horizon | raise slab alpha 0.45 -> 0.51 for >= 4.5:1 on every reference sky |
| `furniture/sky-card` | App sky card .52 | **4.57** | AA | clear-day-horizon |  |
| `furniture/sky-card-dim` | App sky card .52 | **2.93** | FAIL | clear-day-horizon | raise slab alpha 0.52 -> 0.71 for >= 4.5:1 on every reference sky |
| `furniture/sidebar` | Sidebar shell .58 | **5.09** | AA | clear-day-horizon |  |
| `furniture/sidebar-dim` | Sidebar shell .58 | **3.03** | AA-large | clear-day-horizon | raise slab alpha 0.58 -> 0.75 for >= 4.5:1 on every reference sky |
| `furniture/win-close` | Close plate .34 (glyph) | **2.89** | FAIL | clear-day-horizon | raise slab alpha 0.34 -> 0.36 for >= 3.0:1 on every reference sky |
| `advisory/s0-ink` | Advisory s0 slab | **4.36** | AA-large | clear-day-horizon | raise slab alpha 0.52 -> 0.54 for >= 4.5:1 on every reference sky |
| `advisory/s1-ink` | Advisory s1 slab | **2.69** | FAIL | clear-day-horizon | raise slab alpha 0.55 -> 0.88 for >= 4.5:1 on every reference sky |
| `advisory/s2-ink` | Advisory s2 slab | **3.37** | AA-large | clear-day-horizon | raise slab alpha 0.58 -> 0.73 for >= 4.5:1 on every reference sky |
| `advisory/s3-ink` | Advisory s3 slab | **4.07** | AA-large | clear-day-horizon | raise slab alpha 0.6 -> 0.65 for >= 4.5:1 on every reference sky |
| `advisory/s3-meta` | Advisory s3 slab | **2.34** | FAIL | clear-day-horizon | meta tier: small text; below AA on brightest skies -> keep to non-essential metadata |
| `danger/remove-pill` | Danger pill | **6.11** | AA | danger |  |
| `accent/drag-ghost` | Drag ghost | **3.77** | AA-large | accent |  |

**How to read this.**
- **The sky alone fails both ink families** (rows `sky/*-unjudged`). That is why `judgeInk` exists. Once judged, ink reaches ≥ 4.9 : 1 on every reference ground.
- **Runtime policy, in code:**
  - `judgeInk`: dark ink only if its worst ratio is ≥ 1.35 × white's worst; emboss when the chosen ink is < 3 : 1.
  - `contrastSafe`: chart accents are lerped toward ink until ≥ 3.1 : 1.
  - `lineInk`: cool curves are deepened until ≥ 3.0 : 1; warm amber is exempt.
- **Raw metric accents fail on the light solid surface** (≈1.2–1.6 : 1). Never paint a metric accent without passing it through `contrastSafe()` / `lineInk()`.
- **Known risks.** These are worst cases at the brightest clear-day horizon. Advisories actually sit near the card top (zenith), and emboss helps, but neither counts toward WCAG.
  - The advisory **s1** (amber) slab is the weakest.
  - The sky-card caption tier (.62) is also weak.
  - The close plate glyph sits just under 3 : 1.
  - The table's *fix* column gives the minimum slab alpha that clears the target on every reference sky.
  - These are **recommendations for the extension (re-bless Shell goldens if adopted)**.
- **App 1.0 contrast remediations (shipped in `app/data/style.css`, verified by `app/tests/t0-contrast.js`):** without mutating `extension/` or parity-locked literals, the app raised its own sky furniture and advisory slabs to clear WCAG AA on all six reference grounds:
  - `.sky-on card` / `.card`: `alpha(#0d0f17, 0.64)` with caption `rgba(255, 255, 255, 0.78)` (**5.05 : 1**; body ink **6.55 : 1**).
  - `.sky-window .sidebar-shell`: `rgba(8, 12, 18, 0.66)` with caption `rgba(232, 237, 241, 0.78)` (**4.76 : 1**).
  - `button.win-close` / `button.back-plate`: `rgba(16, 20, 28, 0.38)` rest (**3.21 : 1** non-text; hover `.52` / active `.65`).
  - `.sky-on button.details-toggle`, `.now-badge`, `.sky-on .warning-banner`: `rgba(16, 20, 28, 0.56)` (**4.95–5.28 : 1**).
  - Hourly pills: `rgba(16, 20, 28, 0.56)` (now `0.72`); crosshair readout pill `rgba(16, 20, 28, 0.72)` (**8.62 : 1** / dim **6.02 : 1**).
  - Advisory slabs: `s0` `rgba(16, 20, 28, 0.56)` (**4.91**), `s1` `rgba(88, 66, 8, 0.72)` (**4.77**), `s2` `rgba(100, 48, 12, 0.66)` (**4.59**), `s3` `rgba(116, 36, 40, 0.66)` (**4.66**); `.adv-meta` and when-line use `#f4f7fa` weight 400 (**4.59 : 1**).
  - Removed widget `opacity` on `.day-lo` and `.stat-title` (Rule 4).

---

## 4. Typography

**Widget text:** the GNOME UI font, inherited from the Shell or GTK theme and never bundled. That is **Adwaita Sans** on GNOME 48+ and Cantarell on 45–47; the extension declares Shell 45–51.
**Canvas text:** the extension Cairo chart and pill labels **hard-code `Cantarell`** (`extension/chart.js:136`). The standalone app resolves the active desktop UI font from `org.gnome.desktop.interface font-name` via `app/src/fontname.js`, falling back to `Cantarell` (see §9).
**Specimen stack:** `"Adwaita Sans", Cantarell, "Noto Sans", system-ui, sans-serif`.
**Numerals:** `font-feature-settings: "tnum"` on every figure (temperatures, clock, ranges, city temps). There is no monospace in the product. `ui-monospace` is for docs and code only.

| Role | App (GTK, px) | Shell card (St, em of the Shell UI font) | Class |
|---|---|---|---|
| Display temperature | 56 / **200** / tnum | 3em / 200 | `.hero-temp` / `.aw-current-temp` |
| City title | 26 / 700 | 1.15em / bold | `.hero-city` / `.aw-city` |
| Clock | 17 / 650 / tnum | 0.85em | `.hero-clock` / `.aw-clockline` |
| Metric tab | 15 / 600 | 0.9em / bold | `.metric-tab` / `.aw-tab-label` |
| Sidebar city temp | 15 / 800 / tnum | — | `.city-temp` |
| Stat value (KPI) | 15 / 600 | — | `.stat-value` |
| Body / condition | 13.5 / 400 | 0.85em | `.hero-cond` / `.aw-desc` |
| Section title | 12.5 / 700 | — | `.section-title` |
| Tile name / hi / lo | 11.7 / 700 · 600 · 400 | 0.8em / bold · 600 · 400 | `.day-*` / `.aw-day-*` |
| Micro / note | 11 | 0.75em | `.hero-updated`, `.section-note` / `.aw-adv-meta` |
| Overline | 10.5 / 700 / UPPER / +0.6px | — | `.stat-title` |
| Badge | 10.5 / 700 / +0.4px | — | `.now-badge` |

**Signature:** a huge *thin* numeral (weight 200) against a bold city name. The contrast comes from weight, never colour.

---

## 5. Spacing, radii, elevation, motion

**Spacing.** A 2 px micro-grid with a product rhythm of **4 · 6 · 8 · 10 · 12 · 14**.
- The **14 px gutter** is the signature: every Shell card row pads 14 px horizontally, as does the app's `.metric-tabs`.
- Tile gaps are 4–5 px; tab gaps are 8 px.
- The chart is full-bleed (`chart.js PADDING_X = 2`); rows pad themselves, never the card.
- Shell card: `width: 330px; min-height: 430px; padding: 12px 0 8px`.

**Radii.**

| Role | Value | Used on |
|---|---|---|
| hairline | 2 px | drop bar |
| sm | 8 px | instruction inset, drag ghost |
| row | 9 px | sidebar rows, add button |
| banner | 10 px | warning banner |
| tile | 12 px | day tile, advisory slab |
| card | 18 px | Shell card, sky cards |
| pill | 99 / 999 px | tabs, badges, icon buttons, plates |

**Elevation is glass, not shadow.**

| Level | Treatment |
|---|---|
| 0 · sky | Ink on the sky, plus the emboss text-shadow (`--wg-emboss`) |
| 1 · glass | Alpha slab plus a 1 px hairline, `rgba(255,255,255,.12–.18)` |
| 2 · plate | Furniture plate, `.34` rest (extension) / `.38` rest (app 1.0, DEC-1) → `.52` hover → `.65` pressed |
| 3 · drag | `0 6px 16px rgba(0,0,0,.45)`. Drag ghost only. |
| overlay | Platform (Shell popup, `Adw.Dialog`). No custom shadows. |

**Motion.**
- Sky runs at 20 fps (`SKY_FRAME_INTERVAL_MS = 50`); chart morph takes 420 ms.
- **Furniture has no transitions** (`transition: none`): hover lands on the same frame as the state change. This overrides Adwaita's 200 ms button smear.
- "Animate the icon" and "Animate menu sky" switches must fully stop idle GPU work.

---

## 6. The 18-primitive component kit

**Status vocabulary:**
- `core`: implemented and reusable as-is.
- `partial`: implemented, but some standard variants are missing.
- `adapted`: the standard primitive is replaced by a domain equivalent.
- `proposed`: not in the repo; a recommended native widget is given.
- `not_applicable`: no use case.

Code paths are relative to the repo root.

| # | Primitive | Status | Real implementation | Classes |
|---|---|---|---|---|
| 1 | **Button** (`button`) | `core` | `app/src/window.js`, `app/src/citypage.js`, `app/src/addcity.js`, `app/src/sidebar.js`, `app/data/style.css`, `extension/menu.js`, `extension/stylesheet.css` | `.suggested-action, .destructive-action, button.details-toggle, button.win-close, button.back-plate, button.plate-menu, button.city-remove-pill, .aw-icon-btn, .aw-hour-nav, button.hour-nav, .aw-adv-link` |
| 2 | **Text Input (Entry Row)** (`text-input`) | `core` | `app/src/addcity.js`, `extension/prefs.js`, `app/data/style.css` | `entryrow, entryrow.error, button.addcity-clear` |
| 3 | **Textarea** (`textarea`) | `not_applicable` | — (recommended: Gtk.TextView wrapped in a .card inside an Adw.PreferencesGroup) | — |
| 4 | **Select (Combo Row)** (`select`) | `core` | `extension/prefs.js`, `app/src/prefs.js` | `row.combo` |
| 5 | **Switch / Toggle (Checkbox & Radio)** (`toggle-controls`) | `partial` | `extension/prefs.js`, `app/src/prefs.js`, `app/src/citypage.js` | `row.switch, button.day-tile:checked, button.metric-tab:checked, button.scene-thumb:checked` |
| 6 | **Badge / Chip / Severity Dot** (`badge`) | `core` | `app/src/citypage.js`, `app/src/addcity.js`, `app/data/style.css`, `extension/menu.js`, `extension/stylesheet.css` | `.now-badge, .added-pill, .aw-day-dot, .adv-dot-s1\|s2\|s3, .aw-adv-link` |
| 7 | **Card / KPI Tile / Forecast Tile** (`card`) | `core` | `extension/menu.js`, `extension/stylesheet.css`, `app/src/citypage.js`, `app/src/astro.js`, `app/data/style.css` | `.aw-content, .card, .stat-tile, .current-strip, .aw-day / button.day-tile, .solar-arc, .moon-tile` |
| 8 | **Data Display (Chart, Tile Grid, City List)** (`data-table`) | `adapted` | `extension/chart.js`, `app/src/chart.js`, `app/src/hourlyzone.js`, `app/src/hourly-pills.js`, `app/src/citypage.js`, `app/src/sidebar.js`, `extension/menu.js` | `.hourly-chart, .chart-zone, .hourly-pills, .aw-days-grid, .current-grid, .navigation-sidebar row` |
| 9 | **Tabs / Segmented Pills** (`tabs`) | `core` | `extension/menu.js`, `extension/stylesheet.css`, `app/src/citypage.js`, `app/data/style.css`, `extension/prefs.js`, `app/src/prefs.js` | `.aw-tabs .aw-tab.aw-tab-active, .metric-tabs .metric-tab:checked` |
| 10 | **Dialogs (Standard / Destructive / Form)** (`modal-dialog`) | `core` | `app/src/addcity.js`, `app/src/prefs.js`, `app/src/shortcuts.js`, `app/src/window.js` | `dialog, .destructive-action` |
| 11 | **Drawer / Dropdown Sheet / Disclosure** (`drawer-sheet`) | `adapted` | `extension/extension.js`, `extension/menu.js`, `app/src/citypage.js`, `app/src/addcity.js` | `.aw-menu, .details-toggle, row.expander` |
| 12 | **Notifications (Inline Banner / Toast / Feed)** (`notifications`) | `core` | `app/src/citypage.js`, `app/src/window.js`, `app/src/undo.js`, `app/data/style.css`, `extension/menu.js`, `extension/stylesheet.css` | `.warning-banner, toast, .aw-adv.aw-adv-s0..s3, .alerts-list row.adv-s0..s3, .aw-alerts-more` |
| 13 | **Desktop Navigation Shell** (`desktop-nav`) | `core` | `app/src/window.js`, `app/src/sidebar.js`, `app/data/style.css`, `extension/extension.js`, `extension/stylesheet.css` | `.sky-window .sidebar-shell, .navigation-sidebar row, .aw-panel-box` |
| 14 | **Narrow / Mobile Navigation Shell** (`mobile-nav`) | `core` | `app/src/window.js`, `app/src/sidebar.js`, `app/data/style.css` | `.narrow, button.back-plate, button.plate-menu, button.win-close` |
| 15 | **Avatar → Weather Glyph** (`avatar`) | `adapted` | `app/src/glyph.js`, `extension/painter.js`, `app/src/painter.js`, `shared/art/painter.js` | `.aw-panel-icon-offset (offset only); glyph is a DrawingArea` |
| 16 | **Empty States (First-Run / No-Results)** (`empty-state`) | `core` | `app/src/window.js`, `app/src/addcity.js`, `extension/prefs.js` | `.suggested-action` |
| 17 | **Error & Recovery States** (`error-state`) | `core` | `app/src/citypage.js`, `app/data/style.css`, `extension/menu.js`, `extension/sky.js` | `.warning-banner, .aw-placeholder, entryrow.error` |
| 18 | **Loading (Spinner + Loading Sky)** (`loading-skeleton`) | `core` | `app/src/citypage.js`, `app/src/addcity.js`, `extension/menu.js`, `extension/extension.js` | `.aw-placeholder, .aw-placeholder-text, Adw.Spinner` |

App 1.0 also promotes 9 domain components into `docs/design-system.json`: `chart-crosshair-readout`, `solar-arc-tile`, `moon-phase-tile`, `glass-back-plate`, `undo-toast`, `organize-reorder-controls`, `sidebar-filter`, `added-pill`, and `scene-picker`.

### 6.1 Anatomy and rules per primitive

**1 · Button.**
- *Anatomy:* label or icon. Pill (99 px) for furniture, Adwaita default for dialogs.
- *Variants:* `suggested-action` (first-run "Add a City", "Try Again", "Add this point"); `destructive-action` ("Confirm Remove"); `.flat`; glass pill `.details-toggle`; plate `.win-close` (30 px); danger pill `.city-remove-pill` (32 px, `#c01c28`); ghost icon `.aw-icon-btn` (24 px circle, emboss on the glyph); stepper `.aw-hour-nav` (22 × 74).
- ✅ Do use exactly one `suggested-action` per view. ✅ Do set `transition: none` on furniture.
- ❌ Don't put a white button on the sky. ❌ Don't give icon-only buttons no tooltip.

**2 · Text input.**
- `Adw.EntryRow` in a boxed list. Search runs debounced (350 ms) and on Enter (`entry-activated`), with a suffix flat clear button (`edit-clear-symbolic`, shown only when non-empty; `Adw.EntryRow` does not provide a built-in clear-icon property). Coordinates state their range in the title and validate on submit only (`entryrow.error` + alert text).
- ❌ Don't validate on every keystroke with red outlines.

**3 · Textarea.** Not applicable. If one is ever needed, use `Gtk.TextView` inside a `.card` in an `Adw.PreferencesGroup`.

**4 · Select.**
- `Adw.ComboRow` for every enumerated pref, with a subtitle that explains the consequence. Dependent rows go *insensitive*, not hidden.
- ❌ Don't use a combo for booleans (use a switch).

**5 · Switch / checkbox / radio.**
- `Adw.SwitchRow` for every boolean. Exclusive choices on the forecast are toggle groups (metric pills, day tiles).
- Use checkbox/radio (`Gtk.CheckButton`) only for a future multi-select list.

**6 · Badge / chip / dot.**
- `NOW` glass badge (10.5 px bold); severity day-dots (7 px; s1 `#f5c542`, s2 `#f07f2e`, s3 `#e5484d`); "Full advisory" link chip.
- ❌ A dot is never the only severity signal.

**7 · Card / KPI / tile.**
- Shell card `.aw-content` (330 px, r18, full-bleed). App `.sky-on card` (glass `.64` + hairline + `.78` caption). `.stat-tile` KPI with an uppercase overline and a 15 px/600 value. Day tile: transparent → `.28` hover → `.45` selected + hairline + full ink.
- ❌ Don't add a card background behind the chart.

**8 · Data display** (in place of a table).
- Hourly line chart or pills (`chart.js`), 8-day tile grid (2 × 4 in the Shell card, FlowBox in the app), stat FlowBox, sidebar city list.
- ✅ Pair every chart with a text summary (`.day-summary`). ✅ Use tabular numerals.

**9 · Tabs / segmented.**
- Three metric pills: idle → hover → active glass. The idle row is ink-judged as one group. In the prefs window, Adwaita page tabs.
- ❌ No underline tabs and no hairline rule.

**10 · Dialogs.**
- *Form:* `AddCityDialog` (`Adw.Dialog` 380 × 460) and `PreferencesDialog` (`Adw.PreferencesDialog` with General / Appearance / Data pages).
- *Standard:* `Adw.AboutDialog`, `Adw.ShortcutsDialog` (generated from `SHORTCUTS` in `app/src/shortcuts.js`).
- *Destructive:* immediate remove in Organize mode with a 5 s **Undo** toast (`Adw.ToastOverlay` + `app/src/undo.js`); `Adw.AlertDialog` only if a destructive action spans multiple items.

**11 · Drawer / sheet.**
- The Shell card *is* the dropdown sheet. Use `Gtk.Revealer` ("More details") and expander rows for disclosure.
- On a narrow app window, `Adw.Dialog` already presents as a bottom sheet.

**12 · Notifications.**
- **Tier 1, inline banners (core):**
  - `.warning-banner`, for stale data, with the last-good data kept visible;
  - advisory slabs s0–s3, expander rows: severity icon, title, time window, then body, instruction inset, issuer meta and link chip.
- **Tier 2, toasts (core):** `Adw.ToastOverlay` in `app/src/window.js` for city removed (**Undo**, 5 s), city added/duplicate, cache cleared, and config-save/recovery notices. Never use Shell `Main.notify` for routine events.
- **Tier 3, feed (adapted):** the advisories list with "+N more". There is no unread state, and severity order is the ordering.

**13 · Desktop nav.**
- App: `Adw.NavigationSplitView`. The sidebar is a tinted-glass shell (`rgba(8,12,18,.66)`) over one window-wide sky; rows are glyph · name · local clock · temp; Organize mode adds a drag handle, keyboard/button Up/Down movers, remove pills and a drop bar.
- Shell: the top-bar indicator `.aw-panel-box` (glyph + bold temp).

**14 · Mobile / narrow nav (core).**
- `Adw.Breakpoint` (`max-width: 600sp`) in `app/src/window.js` collapses `Adw.NavigationSplitView` (`collapsed = true`) and adds `.narrow`.
- The sidebar becomes the root page and activating a city pushes its `CityPage` over the same window-wide sky. Top plates (`button.back-plate`, `button.plate-menu`, `button.win-close`) and narrow interactive controls enforce 44 × 44 px touch targets; `Alt+Left` pops back.

**15 · Avatar → weather glyph.**
- No people. The animated glyph (`glyph.js` → `painter.js`) fills the leading-visual slot. It is decorative: the condition text carries the meaning.

**16 · Empty states.**
- *First-run:* "No cities yet. / Add a city or region to see its forecast here." plus a suggested **Add a City** button (and **Enable My Location** when auto-location is off).
- *No-results:* "No matches. Try another spelling, or add coordinates below." (app); "No matches" row (prefs).

**17 · Error and recovery.**
- *Cold:* "Could not reach the weather service." plus **Try Again** (suggested).
- *Stale:* warning banner over last-good data.
- *Shell:* "Could not load the forecast" on the `error` sky palette.
- *Field:* `entryrow.error`.
- ❌ Never blank good data on a failed refresh.

**18 · Loading.**
- No skeletons, by design. Cold loads and in-flight search/refresh indicators in the app use `Adw.Spinner` (libadwaita ≥ 1.6) alongside "Fetching the forecast…" on the neutral `loading` sky. The Shell placeholder shows the loading glyph plus "Fetching weather…". A refresh keeps existing forecast content visible.

### 6.2 Promoted components (feature-born)

These components were promoted from feature work into the kit. Status `promoted` means the component is reviewed and reusable, and is owned by the feature that added it until it is merged. The four entries below come from **Support OpenAQ for Air Quality** (`added_by_feature: support-openaq-for-air-quality`, GH #108). Their code is on `flockit/feat/support-openaq-for-air-quality` @ `bf225e0` (**PR #114, draft: not yet on `main`**).

The four entries form two **pattern / instance** pairs, because the promotion proposals overlapped:

| # | Component | Category | Role | Code | Classes / widget names |
|---|---|---|---|---|---|
| P1 | **AQI Row** (`aqi-row`) | data | Instance: Shell card header, visibility, placement | `extension/menu.js`, `extension/stylesheet.css` | `.aw-aqi-slab, .aw-aqi-head, .aw-aqi-badge.aw-aqi-f1..f6, .aw-aqi-label, .aw-aqi-pollutant, .aw-aqi-age` |
| P2 | **Air Quality Strip** (`aqi-strip`) | data | Pattern: drawer anatomy + Shell-free view models (`aqi-view.js`) for the app v2 mirror | `extension/menu.js`, `extension/aqi-view.js` | `.aw-aqi-body, .aw-aqi-scale*, .aw-aqi-chip, .aw-aqi-pill, .aw-aqi-meta, .aw-aqi-foot` |
| P3 | **Air Quality Preferences Group** (`aqi-prefs-group`) | forms | Instance: AQI copy, providers, Data-page placement | `extension/prefs.js` | `#aqi-group, #aqi-provider-row, #aqi-key-row, #aqi-status-row, #aqi-confirm-row, #aqi-get-key-row, #aqi-credit` |
| P4 | **Provider API Key Group** (`api-key-group`) | forms | Pattern: any keyed provider (secret + live check + keyring failure) | `extension/prefs.js`, `extension/aqi-view.js`, `extension/aqi-secret.js` | `Adw.PasswordEntryRow`, `entryrow.error`, status `Adw.ActionRow` |

**Code wins over the proposals.** The promotion blurbs predate the final code (DEC-7, unified dark stack). Each JSON entry's `implementation_notes` lists the differences:
- the slab is **neutral**, not category-tinted;
- the slab alpha is .74 on **every** style;
- the buttons read **Test Again / Remove Key**;
- the providers read **Off / AirNow (US EPA) / OpenAQ (worldwide)**;
- the apply control is a suffix button, not `show-apply-button`;
- the remove confirm is an inline row, not a revealer.

**P1 · AQI Row.**
- *Placement:* the last child of `.aw-alerts`, after the advisory slabs, on **Today only** (`day > 0` hides it). It shares the advisories' single `expandedKey` accordion, so one slab is open at a time.
- *Collapsed anatomy (one `St.Button`):* `AQI {aqi}` badge (fill `f{n}`, tabular numerals, `.62` border) · category word (bold .92 em, **wraps**, never ellipsized) · `· {pollutant}` (dim) · optional clock glyph + `{hours} h ago` (3–24 h only) · pan arrow.
- *States:*
  - **hidden** (0 px, no error on the card): off, missing/invalid key, keyring unavailable, out of coverage, cold error, older than 24 h;
  - **fresh**;
  - **retained** (refresh failed, last good reading under 3 h; looks like fresh);
  - **stale** (3–24 h: age hint in the header, stale tag in the drawer);
  - **hover**;
  - **focus-visible**;
  - **tiers 1–6**;
  - `500+`.
- *Light family:* solid-light and accent-light keep the same `.74` slab **and the dark emboss**. `.aw-light .aw-aqi-slab` overrides the white halo. With `.aw-flat`, the emboss goes away.
- ✅ Hide the row instead of showing an error: air quality is optional. ❌ Never tint the slab by category. ❌ Never show it on future days.

**P2 · Air Quality Strip (drawer).**
- *Anatomy, top to bottom:*
  1. EPA health line;
  2. a 6-segment scale with the marker at `aqiScaleFraction()` (mirrored in RTL) and the ticks `0 · 50 · 100 · 150 · 200 · 300 · 500+`;
  3. pollutant chips in a flow layout: code, the raw value (OpenAQ only), a `main` tag on the dominant pollutant, and a sub-index pill;
  4. place: `station · distance` for OpenAQ, the reporting area for AirNow (ellipsized; full text in the a11y description);
  5. `Observed {time}`, the stale tag, and a note: *Preliminary data · not for regulatory use* (AirNow) or *Estimated US EPA AQI from latest reading* (OpenAQ);
  6. the wrapped attribution and an `.aw-adv-link` chip (`AirNow.gov ↗` / `OpenAQ ↗`).
- *Provider variants:* AirNow shows sub-index chips only. OpenAQ shows the value plus a computed sub-index, and the licence in the attribution (`Source: OpenAQ · {upstream} ({license})`).
- *Reuse:* `aqiCollapsedModel()` / `aqiDrawerModel()` are Shell-free and return every string and class. The app v2 mirror renders the same models in an `Adw.ExpanderRow`; it is deferred under DEC-2.
- ❌ Don't drop the `.62` fill border: f5/f6 fills are ≈1:1 against the slab.

**P3 · Air Quality Preferences Group.**
- *Placement:* Preferences → Data, between *Data source* and *Updates*.
- *Copy:*
  - group *Air quality*: "Optional and off by default. When on, Weatherglass sends only your location and your own API key, straight to the provider you choose.";
  - provider row *Air quality provider*;
  - key row *{provider} API key*;
  - link row *Get a free {provider} API key* (`docs.airnowapi.org` · key by email / `explore.openaq.org` · free account);
  - provider credit caption.
- *Rule:* with the provider **Off**, the key, status, link and credit rows are **hidden** (not greyed). Switching cancels any in-flight test and bumps `aqi-credentials-rev`, so the card drops its reading at once.

**P4 · Provider API Key Group (pattern).**
- *Rows:*
  1. provider `Adw.ComboRow`;
  2. `Adw.PasswordEntryRow` with a flat suffix apply button (`object-select-symbolic`, tooltip + accessible label *Save and test*; visible only with text) that also submits on Enter;
  3. a status `Adw.ActionRow`: icon or `Gtk.Spinner` prefix, flat *Test Again* and flat-destructive *Remove Key* suffixes;
  4. an inline confirm row, *Remove the {provider} key from your keyring?*, with *Keep* / *Confirm Remove*;
  5. an activatable get-key row;
  6. a dim caption credit.
- *The nine states (`aqiKeyStatusView`):*

| State | Icon / class | Title | Test | Remove | `entryrow.error` |
|---|---|---|---|---|---|
| required | `dialog-password` · dim | API key required | – | – | – |
| stored | `emblem-ok` · success | Key saved in your keyring | ✓ | ✓ | – |
| testing | spinner | Testing your key… | – | – | – |
| verified | `emblem-ok` · success | Key verified and saved | ✓ | ✓ | – |
| no-station | `dialog-warning` · warning | Key verified, but no station nearby | ✓ | ✓ | – |
| invalid | `dialog-error` · error | Invalid or inactive API key (*not saved*) | – | if stored | **✓** |
| rate-limited | `dialog-warning` · warning | Key saved, not verified yet | ✓ | ✓ | – |
| network | `dialog-warning` · warning | Key saved, not verified yet | ✓ | ✓ | – |
| keyring | `dialog-error` · error | Keyring unavailable or locked (*nothing saved*) | if stored | if stored | – |

- ✅ Keys live only in libsecret (one item per provider), never in GSettings or logs. ✅ Apply `entryrow.error` only after a failed test, and clear it on the next edit. ❌ Never validate on each keystroke.

**Mobile / narrow behaviour.**
- *Card (330 px):* the slab is 302 px wide. The category word and drawer text wrap, chips reflow, and the card grows instead of scrolling inside the slab.
- *Preferences (≥ 360 px):* titles and subtitles wrap and the rows grow taller. **Open item:** `Adw.ActionRow` suffixes never wrap, so at about 360 px *Test Again* + *Remove Key* leave the status title only about 100 px, and the confirm row has the same limit. This is not yet checked in a real 360 px window. Recommended fix: an `Adw.Breakpoint` (`max-width: 400sp`) that moves the buttons into their own row, as the narrow specimen shows.

**Accessibility contract (measured on the six reference grounds, worst case; the `aqi*` rows in `contrast.pairs`):**

| Pair | Ratio | Grade |
|---|---|---|
| Ink `#f4f7fa` on AQI slab over sky | 8.54 | AAA |
| Dim `.85` on AQI slab over sky | 6.72 | AA |
| Ink / dim on AQI slab over solid-light scrim | 7.76 / 6.16 | AAA / AA |
| Chip / stale-tag ink on inset | 11.68 | AAA |
| Link chip ink | 6.41 (5.89 solid-light) | AA |
| Fill text f1 / f2 / f3 / f4 / f5 / f6 | 9.11 / 12.03 / 8.45 / 6.46 / 5.87 / 10.06 | AAA / AAA / AAA / AA / AA / AAA |
| Fill border `.62` vs slab | 4.69 | PASS-3:1 |
| f5 / f6 fill vs slab | 1.57 / 1.01 | FAIL: the border and text carry it |
| `#99c1f1` focus ring vs slab | 4.92 (4.47 solid-light) | PASS-3:1 |

- **Category** is shown three ways: fill, number and word. Every chip has a full accessible name. The scale is decorative.
- **Focus stops:** the AQI head (name: *Air quality index {aqi}, {category}. Main pollutant: {pollutant}. Show/Hide details*; the stale variant adds *Observed at {time}*) and the link chip.
- **Not computed:** accent-light / accent-dark grounds, which depend on the user's accent. Re-measure if the slab alpha ever drops below .74.

**Known drift for the promoted components** (also in `promotions[0].known_drift`):
- Code paths resolve only on the feature branch until #114 merges.
- #114 also retunes the advisory slabs to `.86/.88`, `adv-ink-dim`/`adv-ink-meta` to `.85`, and the s2/s3 icons to `#ffab66` / `#ff9da1`. §3.2 keeps `main`'s values; update them when #114 lands.
- The app has no `aqi-*` literals yet, so the parity gate doesn't cover them.
- The Preferences status row uses `Gtk.Spinner`.
- The narrow Preferences status row squeezes its text at about 360 px (see *Mobile / narrow behaviour*).

---

## 7. Accessibility checklist
- [ ] New text over the sky goes through the ink judge (`ink-policy.js chromeVerdicts` / `judgeInk`). It never uses static white.
- [ ] New glass meets ≥ 4.5 : 1 text / 3 : 1 icons on the six reference grounds. Re-run the contrast table.
- [ ] Dim tiers are colour tokens, not `opacity`. Lows keep weight 400 and ≥ .80 alpha.
- [ ] Selection is shown by slab + border + ink flip, never by colour alone. Severity is shown by hue + icon + text.
- [ ] Icon-only controls have `tooltip_text` / accessible names. Keyboard focus is visible (Adwaita outline / `.aw-theme` inset 2 px accent).
- [ ] Animation switches stop idle GPU work. The "Text emboss" switch (`.aw-flat`) must not drop any ink below the targets above.
- [ ] All strings go through gettext. Layouts survive 30 % longer translations, so `max-width` + ellipsize on `.aw-city` and `.aw-desc`.
- [ ] New slab-borne controls use `--wg-slab-focus-ring` (`#99c1f1`), not the accent ring. A colour-graded fill never stands alone: border + number + word (see §6.2).
- [ ] Credentialed settings follow `api-key-group`: secrets only in libsecret, an icon-only apply button with tooltip **and** accessible label, and `entryrow.error` only after a failed test.

## 8. Change workflow (from AGENTS.md)
1. Edit in a worktree (`git worktree add ../wg-work/<slug> -b <slug> main`), never in the main checkout.
2. Design values flow **extension → `shared/art` → app**. `painter.js`, `moon.js` and `sky.js` are byte-synced.
3. Run `python3 scripts/check-design-parity.py`. For Shell visuals, `extension/tools/shell-golden.sh card check`; re-bless only on intended change.
4. Commit as `vijaybala-lang <vijaybala-lang@users.noreply.github.com>`. Do not push without operator approval.

## 9. Known drift and open items
- `docs/design/main-panel-mocks.html` uses metric accents `#f5a524` / `#57a8ff` / `#3ecf8e`; shipped code (`menu.js METRICS`) is `#f5a624` / `#4da3ff` / `#3dcf8f`. Code wins.
- Severe red differs by role: icon `#ff6b72` vs day-dot `#e5484d` (app + `menu.js`). Intentional (glyph on slab vs bare dot) but undocumented until now.
- `shared/tokens/` is reserved (`shared/README.md`) but empty; `docs/design-system.json` is the interim token registry.
- App 1.0 chart canvas resolves `org.gnome.desktop.interface font-name` (`app/src/fontname.js`, fallback `Cantarell`), while `extension/chart.js` still hard-codes `Cantarell`.
- App 1.0 migrated all spinners to `Adw.Spinner` (libadwaita ≥ 1.6); the Shell extension uses its procedural loading glyph.
- **App-only WCAG AA contrast remediations vs extension (follow-up to port together with Shell golden re-bless):**
  - Advisory slabs `s0–s3`, `.adv-meta`, and the advisory when-line in `app/data/style.css` differ from `extension/stylesheet.css` (`s0` `.56`, `s1` `rgba(88,66,8,0.72)`, `s2` `rgba(100,48,12,0.66)`, `s3` `rgba(116,36,40,0.66)`, full `#f4f7fa` weight-400 meta/when).
  - App-only sky surfaces raised for AA: `.sky-on card` `.64` + `.78` caption, `.sidebar-shell` `.66` + `.78` caption, `button.win-close` / `button.back-plate` `.38` rest.
  - Parity-locked residuals that stay until both products move together: selected day tile & active metric pill `.45` (3.86:1 on brightest horizon), resting transparent day tiles (2.41:1 on `.28` hover; sit in the zenith half with emboss), decorative `.hero-updated` stamp tier (`.38`/`.45`), and transient drag ghost white on `#3584e4` (3.57:1).
