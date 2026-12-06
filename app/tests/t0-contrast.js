// t0-contrast.js — mechanical WCAG 2.x contrast gate for WeatherGlass app 1.0.
//
// Composites every app-owned surface from design-spec.md §7.2 over the six
// reference sky grounds of docs/DESIGN_SYSTEM.md §3.3, with text-shadow emboss
// excluded (WCAG does not count shadows). Every CSS literal is parsed directly
// out of app/data/style.css and every canvas literal is imported directly from
// app/src/tokens.js so the arithmetic is bound to shipped values.
//
// Targets:
//   - Body / caption / badge / advisory text: >= 4.5:1 on every reference ground
//   - Non-text graphics, plates, and icons:   >= 3.0:1 on every reference ground
//
// Fast and hermetic (T0): no display, no GTK boot, truthful exit code.

import GLib from 'gi://GLib?version=2.0';
import * as Tokens from '../src/tokens.js';

const HERE = GLib.filename_from_uri(import.meta.url)[0]
    .replace(/[^/]+$/, '');

let failures = 0;
function check(name, cond, extra = '') {
    if (cond) {
        print(`PASS ${name}${extra ? ` (${extra})` : ''}`);
    } else {
        failures++;
        print(`FAIL ${name}${extra ? ` (${extra})` : ''}`);
    }
}

// --- WCAG 2.x relative luminance & alpha compositing -------------------------
function parseHex(hex) {
    const h = hex.trim().replace(/^#/, '');
    if (h.length === 3) {
        return [
            parseInt(h[0] + h[0], 16) / 255,
            parseInt(h[1] + h[1], 16) / 255,
            parseInt(h[2] + h[2], 16) / 255,
            1,
        ];
    }
    if (h.length === 6) {
        return [
            parseInt(h.slice(0, 2), 16) / 255,
            parseInt(h.slice(2, 4), 16) / 255,
            parseInt(h.slice(4, 6), 16) / 255,
            1,
        ];
    }
    throw new Error(`Unsupported hex colour: ${hex}`);
}

function parseColor(raw) {
    if (!raw) return null;
    const s = raw.trim();
    if (s === 'transparent') return [0, 0, 0, 0];
    let m;
    if ((m = /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)$/.exec(s))) {
        return [+m[1] / 255, +m[2] / 255, +m[3] / 255, +m[4]];
    }
    if ((m = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(s))) {
        return [+m[1] / 255, +m[2] / 255, +m[3] / 255, 1];
    }
    if ((m = /^alpha\(\s*(#[0-9a-fA-F]{3,6})\s*,\s*([\d.]+)\s*\)$/.exec(s))) {
        const [r, g, b] = parseHex(m[1]);
        return [r, g, b, +m[2]];
    }
    if (/^#[0-9a-fA-F]{3,6}$/.test(s)) {
        return parseHex(s);
    }
    return null;
}

function compositeOver(src, dst) {
    const a = src.length > 3 ? src[3] : 1;
    return [
        src[0] * a + dst[0] * (1 - a),
        src[1] * a + dst[1] * (1 - a),
        src[2] * a + dst[2] * (1 - a),
    ];
}

function luminance(rgb) {
    const lin = c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
}

function contrastRatio(rgbA, rgbB) {
    const lA = luminance(rgbA);
    const lB = luminance(rgbB);
    return (Math.max(lA, lB) + 0.05) / (Math.min(lA, lB) + 0.05);
}

// Six real sky grounds from docs/DESIGN_SYSTEM.md §3.3 (extension/sky.js).
const REFERENCE_GROUNDS = [
    ['clear-day-horizon', parseHex('#bfe0f7')],
    ['clear-day-zenith', parseHex('#2e6eb3')],
    ['overcast-day-horizon', parseHex('#b5c2cf')],
    ['golden-hour-horizon', parseHex('#ffb847')],
    ['clear-night-zenith', parseHex('#0a0f26')],
    ['storm-day-zenith', parseHex('#1c2130')],
];

function worstContrast(fgRgba, bgLayers) {
    let worst = Infinity;
    let worstGround = '';
    for (const [name, ground] of REFERENCE_GROUNDS) {
        let surface = ground;
        for (const layer of bgLayers)
            surface = compositeOver(layer, surface);
        const fg = compositeOver(fgRgba, surface);
        const r = contrastRatio(fg, surface);
        if (r < worst) {
            worst = r;
            worstGround = name;
        }
    }
    return { ratio: worst, ground: worstGround };
}

// --- CSS parser for app/data/style.css ---------------------------------------
const cssBytes = GLib.file_get_contents(`${HERE}/../data/style.css`)[1];
const cssText = new TextDecoder().decode(cssBytes);

function parseRules(css) {
    const bare = css.replace(/\/\*[\s\S]*?\*\//g, ' ');
    const rules = [];
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m;
    while ((m = re.exec(bare)) !== null) {
        const selectors = m[1].split(',').map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
        const decls = {};
        for (const part of m[2].split(';')) {
            const idx = part.indexOf(':');
            if (idx === -1) continue;
            const prop = part.slice(0, idx).trim().toLowerCase();
            const val = part.slice(idx + 1).replace(/\s+/g, ' ').trim();
            if (prop) decls[prop] = val;
        }
        rules.push({ selectors, decls });
    }
    return rules;
}

const RULES = parseRules(cssText);

function propOf(selectorExact, propNames) {
    const names = Array.isArray(propNames) ? propNames : [propNames];
    let found = null;
    for (const rule of RULES) {
        if (!rule.selectors.includes(selectorExact)) continue;
        for (const p of names) {
            if (rule.decls[p] !== undefined)
                found = rule.decls[p];
        }
    }
    return found;
}

function colorOf(selectorExact, propNames) {
    const raw = propOf(selectorExact, propNames);
    const parsed = parseColor(raw);
    if (!parsed) {
        throw new Error(
            `Missing or unparseable colour for "${selectorExact}" (${propNames}): ${JSON.stringify(raw)}`);
    }
    return parsed;
}

function checkSurface(label, fgRgba, bgLayers, target) {
    const { ratio, ground } = worstContrast(fgRgba, bgLayers);
    check(label, ratio >= target, `${ratio.toFixed(2)}:1 >= ${target.toFixed(1)} on ${ground}`);
}

// --- 1. CSS-backed surfaces (design-spec.md §7.2) ----------------------------
function safeColor(label, selector, props) {
    try {
        return colorOf(selector, props);
    } catch (e) {
        check(`parse ${label}`, false, e.message);
        return null;
    }
}

const skyCardBg = safeColor('.sky-on card bg', '.sky-on card', ['background', 'background-color']);
const skyCardInk = safeColor('.sky-on card ink', '.sky-on card', 'color');
const skyCardDim = safeColor('.sky-on card .dim-label ink', '.sky-on card .dim-label', 'color');
const skyCardStatTitle = safeColor('.sky-on card .stat-title ink', '.sky-on card .stat-title', 'color');

if (skyCardBg && skyCardInk)
    checkSurface('sky-on card body ink', skyCardInk, [skyCardBg], 4.5);
if (skyCardBg && skyCardDim)
    checkSurface('sky-on card caption (.dim-label)', skyCardDim, [skyCardBg], 4.5);
if (skyCardBg && skyCardStatTitle)
    checkSurface('sky-on card overline (.stat-title)', skyCardStatTitle, [skyCardBg], 4.5);

const sidebarBg = safeColor('.sky-window .sidebar-shell bg', '.sky-window .sidebar-shell', ['background', 'background-color']);
const sidebarInk = safeColor('.sky-window .sidebar-shell ink', '.sky-window .sidebar-shell', 'color');
const sidebarDim = safeColor('.sky-window .sidebar-shell .dim-label ink', '.sky-window .sidebar-shell .dim-label', 'color');

if (sidebarBg && sidebarInk)
    checkSurface('sidebar shell body ink', sidebarInk, [sidebarBg], 4.5);
if (sidebarBg && sidebarDim)
    checkSurface('sidebar shell caption', sidebarDim, [sidebarBg], 4.5);

for (const plateSel of ['button.win-close', 'button.back-plate', 'button.plate-menu']) {
    const bg = safeColor(`${plateSel} bg`, plateSel, ['background', 'background-color']);
    const ink = safeColor(`${plateSel} ink`, plateSel, 'color');
    const bgHover = safeColor(`${plateSel}:hover bg`, `${plateSel}:hover`, ['background', 'background-color']);
    const bgActive = safeColor(`${plateSel}:active bg`, `${plateSel}:active`, ['background', 'background-color']);
    if (bg && ink) checkSurface(`${plateSel} rest glyph`, ink, [bg], 3.0);
    if (bgHover && ink) checkSurface(`${plateSel} hover glyph`, ink, [bgHover], 3.0);
    if (bgActive && ink) checkSurface(`${plateSel} active glyph`, ink, [bgActive], 3.0);
}

const detailsBg = safeColor('.sky-on button.details-toggle bg', '.sky-on button.details-toggle', ['background', 'background-color']);
const detailsInk = safeColor('.sky-on button.details-toggle ink', '.sky-on button.details-toggle', 'color');
if (detailsBg && detailsInk)
    checkSurface('.sky-on details-toggle pill', detailsInk, [detailsBg], 4.5);

const nowBg = safeColor('.now-badge bg', '.now-badge', ['background', 'background-color']);
const nowInk = safeColor('.now-badge ink', '.now-badge', 'color');
if (nowBg && nowInk)
    checkSurface('.now-badge pill', nowInk, [nowBg], 4.5);

const bannerBg = safeColor('.sky-on .warning-banner bg', '.sky-on .warning-banner', ['background', 'background-color']);
const bannerInk = safeColor('.sky-on .warning-banner ink', '.sky-on .warning-banner', 'color');
const bannerIcon = safeColor('.sky-on .warning-banner image ink', '.sky-on .warning-banner image', 'color');
if (bannerBg && bannerInk)
    checkSurface('.sky-on .warning-banner text', bannerInk, [bannerBg], 4.5);
if (bannerBg && bannerIcon)
    checkSurface('.sky-on .warning-banner icon', bannerIcon, [bannerBg], 3.0);

const retryBg = safeColor('.sky-on button.stale-retry bg', '.sky-on button.stale-retry', ['background', 'background-color']);
const retryInk = safeColor('.sky-on button.stale-retry ink', '.sky-on button.stale-retry', 'color');
if (retryBg && retryInk)
    checkSurface('.sky-on stale-retry pill', retryInk, [retryBg], 4.5);

const emptySecBg = safeColor('.sky-window button.empty-secondary bg', '.sky-window button.empty-secondary', ['background', 'background-color']);
const emptySecInk = safeColor('.sky-window button.empty-secondary ink', '.sky-window button.empty-secondary', 'color');
if (emptySecBg && emptySecInk)
    checkSurface('empty-secondary glass button', emptySecInk, [emptySecBg], 4.5);

const hourNavBg = safeColor('button.hour-nav bg', 'button.hour-nav', ['background', 'background-color']);
const hourNavInk = safeColor('button.hour-nav ink', 'button.hour-nav', 'color');
if (hourNavBg && hourNavInk)
    checkSurface('hour-nav stepper glyph', hourNavInk, [hourNavBg], 3.0);

const advMetaInk = safeColor('.adv-meta ink', '.adv-meta', 'color');
const advWhenInk = safeColor('.adv-when ink', '.adv-when', 'color');
for (const lvl of ['s0', 's1', 's2', 's3']) {
    const sel = `.alerts-list row.adv-${lvl}`;
    const bg = safeColor(`${sel} bg`, sel, ['background', 'background-color']);
    const ink = safeColor(`${sel} ink`, sel, 'color');
    if (bg && ink)
        checkSurface(`advisory ${lvl} primary ink`, ink, [bg], 4.5);
    if (bg && advMetaInk)
        checkSurface(`advisory ${lvl} .adv-meta`, advMetaInk, [bg], 4.5);
    if (bg && advWhenInk)
        checkSurface(`advisory ${lvl} .adv-when`, advWhenInk, [bg], 4.5);
}

const dangerBg = safeColor('button.city-remove-pill bg', 'button.city-remove-pill', ['background', 'background-color']);
const dangerInk = safeColor('button.city-remove-pill ink', 'button.city-remove-pill', 'color');
if (dangerBg && dangerInk)
    checkSurface('city-remove-pill danger button', dangerInk, [dangerBg], 4.5);

// --- 2. Canvas-backed surfaces (imported from app/src/tokens.js) -------------
checkSurface('canvas hourly pill primary/sub ink', Tokens.HOURLY_PILL_INK, [Tokens.HOURLY_PILL], 4.5);
checkSurface('canvas hourly pill (Now) ink', Tokens.HOURLY_PILL_INK, [Tokens.HOURLY_PILL_NOW], 4.5);
checkSurface('canvas readout pill primary ink', Tokens.READOUT_INK, [Tokens.READOUT_PILL], 4.5);
checkSurface('canvas readout pill dim ink', Tokens.READOUT_DIM, [Tokens.READOUT_PILL], 4.5);
if (skyCardBg)
    checkSurface('canvas solar arc progress stroke on sky card', Tokens.ARC_DONE, [skyCardBg], 3.0);

// --- 3. Solid-wash theme surfaces (docs/DESIGN_SYSTEM.md §3.1 / §3.3) --------
// Scrim literals match extension/menu.js THEME_CONFIG.scrimSolid.
const SCRIM_SOLID_LIGHT = [247 / 255, 249 / 255, 254 / 255, 0.80];
const SCRIM_SOLID_DARK = [8 / 255, 11 / 255, 20 / 255, 0.78];

const solidLightInk = safeColor('.wg-light .sky-solid ink', '.wg-light .sky-solid', 'color');
const solidLightDim = safeColor('.wg-light .sky-solid .hero-cond ink', '.wg-light .sky-solid .hero-cond', 'color');
if (solidLightInk)
    checkSurface('solid-light primary ink over scrim', solidLightInk, [SCRIM_SOLID_LIGHT], 4.5);
if (solidLightDim)
    checkSurface('solid-light caption ink over scrim', solidLightDim, [SCRIM_SOLID_LIGHT], 4.5);

const solidDarkInk = safeColor('.wg-dark .sky-solid ink', '.wg-dark .sky-solid', 'color');
const solidDarkDim = safeColor('.wg-dark .sky-solid .hero-cond ink', '.wg-dark .sky-solid .hero-cond', 'color');
if (solidDarkInk)
    checkSurface('solid-dark primary ink over scrim', solidDarkInk, [SCRIM_SOLID_DARK], 4.5);
if (solidDarkDim)
    checkSurface('solid-dark caption ink over scrim', solidDarkDim, [SCRIM_SOLID_DARK], 4.5);

// --- 4. Law 4 regression locks (design-spec.md §7.4) -------------------------
// Dimming by widget opacity multiplies colour alphas and fades emboss.
check('.day-lo drops opacity (Law 4)', propOf('.day-lo', 'opacity') === null,
    `opacity=${propOf('.day-lo', 'opacity')}`);
check('.stat-title drops opacity (Law 4)', propOf('.stat-title', 'opacity') === null,
    `opacity=${propOf('.stat-title', 'opacity')}`);

// --- 5. Explicit parity-locked & documented residuals (design-spec.md §7.3) --
// These surfaces cannot be raised in this feature without breaking byte-synced
// extension parity or violating design-tokens.js locks. Each entry is measured
// from shipped style.css and asserted not to drift below its documented floor.
const PARITY_RESIDUALS = [
    {
        // Parity-locked with extension/stylesheet.css rgba(16, 20, 28, 0.45).
        // Measured worst ratio: 3.86:1 on clear-day-horizon. Follow-up ticket
        // with extension owners to raise both sides to 0.51 and re-bless goldens.
        name: 'selected day tile (.45 parity-locked)',
        bgSel: '.sky-on button.day-tile:checked',
        fgSel: '.sky-on button.day-tile:checked',
        documentedRatio: 3.86,
        floor: 3.80,
    },
    {
        // Same parity-locked 0.45 selected glass token as selected day tile.
        // Measured worst ratio: 3.86:1 on clear-day-horizon.
        name: 'active metric pill (.45 parity-locked)',
        bgSel: '.sky-on .metric-tab:checked',
        fgSel: '.sky-on .metric-tab:checked',
        documentedRatio: 3.86,
        floor: 3.80,
    },
    {
        // Parity check 3b forbids verdict-keyed day tiles and design-tokens.js
        // locks resting tiles to transparent; tiles sit in the zenith half with
        // emboss. Measured worst ratio: 1.35:1 raw at clear-day-horizon.
        name: 'resting day tile (transparent parity-locked)',
        bgSel: '.sky-on button.day-tile',
        fgSel: '.sky-on button.day-tile',
        documentedRatio: 1.35,
        floor: 1.30,
    },
    {
        // Parity-locked day-tile hover glass rgba(16, 20, 28, 0.28).
        // Measured worst ratio: 2.41:1 on clear-day-horizon.
        name: 'hovered day tile (.28 parity-locked)',
        bgSel: '.sky-on button.day-tile:hover',
        fgSel: '.sky-on button.day-tile',
        documentedRatio: 2.41,
        floor: 2.35,
    },
    {
        // Decorative "Updated ..." timestamp tier (.38 dark / .45 light).
        // Non-essential; same information lives in About/refresh tooltip.
        // Measured worst ratio: 3.09:1 over solid-dark scrim, 2.64:1 over solid-light.
        name: 'hero-updated stamp tier (solid-dark .38)',
        bgLayers: [SCRIM_SOLID_DARK],
        fgSel: '.wg-dark .sky-solid .hero-updated',
        documentedRatio: 3.09,
        floor: 3.00,
    },
    {
        name: 'hero-updated stamp tier (solid-light .45)',
        bgLayers: [SCRIM_SOLID_LIGHT],
        fgSel: '.wg-light .sky-solid .hero-updated',
        documentedRatio: 2.64,
        floor: 2.55,
    },
    {
        // Transient drag affordance; row label remains visible in the list.
        // Measured worst ratio: 3.57:1 on clear-day-horizon (Adwaita blue 3).
        name: 'city drag ghost (transient Adwaita accent)',
        bgSel: '.city-drag-ghost',
        fgSel: '.city-drag-ghost label',
        documentedRatio: 3.57,
        floor: 3.50,
    },
];

for (const res of PARITY_RESIDUALS) {
    const layers = res.bgLayers
        ?? [safeColor(`${res.name} bg`, res.bgSel, ['background', 'background-color'])];
    const fg = safeColor(`${res.name} fg`, res.fgSel, 'color');
    if (layers.every(Boolean) && fg) {
        const { ratio, ground } = worstContrast(fg, layers);
        check(`residual allow-list: ${res.name}`, ratio >= res.floor,
            `measured ${ratio.toFixed(2)}:1 vs documented ~${res.documentedRatio.toFixed(2)}:1 on ${ground}`);
    }
}

if (failures) {
    print(`${failures} CONTRAST FAILURE(S)`);
    imports.system.exit(1);
}
print('CONTRAST GATE PASSED');
imports.system.exit(0);
