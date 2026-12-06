// chart-render.js — headless Cairo render verification for line chart,
// Rich pills, and Gauge pills across light/dark, metric/imperial, LTR/RTL,
// condition strip modes, crosshair overlay, morph, and judged-ink paths.
// Asserts non-empty rendered pixel buffers and exits truthfully via harness.js.

import GLib from 'gi://GLib?version=2.0';
import Cairo from 'gi://cairo?version=1.0';
import { section, check, finish } from './lib/harness.js';
import { paintChart, paintCrosshair } from '../src/chart.js';
import { paintHourlyPills } from '../src/hourly-pills.js';
import { resolveCanvasFont } from '../src/fontname.js';
import { daySlice } from '../src/timezone.js';

// Deterministic synthetic 72-hour forecast
const times = [], temp = [], pp = [], wind = [], windDeg = [], code = [], isDay = [];
for (let d = 0; d < 3; d++) {
    for (let h = 0; h < 24; h++) {
        times.push(`2026-10-${String(14 + d).padStart(2, '0')}T${String(h).padStart(2, '0')}:00`);
        temp.push(18 + 8 * Math.sin((h - 6) / 24 * 2 * Math.PI) + d);
        pp.push(h > 8 && h < 16 ? Math.round(30 + 60 * Math.sin((h - 8) / 8 * Math.PI)) : (h * 3) % 12);
        wind.push(8 + 6 * Math.sin(h / 5));
        windDeg.push((h * 22.5) % 360);
        code.push(h >= 9 && h <= 14 ? 61 : (h % 6 === 0 ? 3 : 2));
        isDay.push(h >= 6 && h <= 18 ? 1 : 0);
    }
}
const hourly = { time: times, temp, precipProb: pp, wind, windDeg, code, isDay };
const daily = [{ date: '2026-10-14' }, { date: '2026-10-15' }];
const cityWall = Date.UTC(2026, 9, 14, 14, 30);
const todaySlice = daySlice(hourly, daily, 0, cityWall);
const tomorrowSlice = daySlice(hourly, daily, 1, cityWall);
const fontDescription = resolveCanvasFont('Adwaita Sans 11').description;

function pngBytes(surf, filename) {
    surf.flush();
    surf.writeToPNG(filename);
    const [ok, bytes] = GLib.file_get_contents(filename);
    if (!ok) return null;
    return bytes;
}

function bytesDiffer(a, b) {
    if (!a || !b) return false;
    if (a.length !== b.length) return true;
    for (let i = 0; i < a.length; i++)
        if (a[i] !== b[i]) return true;
    return false;
}

function renderToBytes(w, h, tag, drawFn) {
    const surf = new Cairo.ImageSurface(Cairo.Format.ARGB32, w, h);
    const cr = new Cairo.Context(surf);
    cr.setSourceRGBA(0, 0, 0, 0);
    cr.paint();
    drawFn(cr);
    cr.$dispose();
    return pngBytes(surf, `_render_${tag}.png`);
}

const blankChartCache = new Map();
function blankBytes(w, h) {
    const key = `${w}x${h}`;
    if (!blankChartCache.has(key)) {
        const surf = new Cairo.ImageSurface(Cairo.Format.ARGB32, w, h);
        blankChartCache.set(key, pngBytes(surf, `_blank_${key}.png`));
    }
    return blankChartCache.get(key);
}

// --- 1. Matrix: chart, rich-pills, gauge-pills x light/dark x metric/imperial x LTR/RTL
section('Render matrix: chart, rich-pills, gauge-pills (light/dark, metric/imperial, LTR/RTL)');

const rendered = new Map();
const W = 640;

for (const mode of ['chart', 'rich-pills', 'gauge-pills']) {
    const H = mode === 'chart' ? 216 : (mode === 'rich-pills' ? 174 : 152);
    for (const dark of [false, true]) {
        for (const units of ['metric', 'imperial']) {
            for (const rtl of [false, true]) {
                const tag = `${mode}_${dark ? 'dark' : 'light'}_${units}_${rtl ? 'rtl' : 'ltr'}`;
                const bytes = renderToBytes(W, H, tag, cr => {
                    if (mode === 'chart') {
                        const state = {
                            slice: todaySlice,
                            metric: 'temp',
                            units,
                            h12: units === 'imperial',
                            dark,
                            backdropStyle: 'solid',
                            rtl,
                            fontDescription,
                            conditionStrip: 'icons',
                        };
                        paintChart(cr, W, H, state);
                        paintCrosshair(cr, W, H, { ...state, index: 5 });
                    } else {
                        paintHourlyPills(cr, W, H, {
                            slice: todaySlice,
                            mode,
                            metric: 'temp',
                            units,
                            h12: units === 'imperial',
                            dark,
                            backdropStyle: 'solid',
                            rtl,
                            scrollPx: 90,
                            fontDescription,
                        });
                    }
                });
                rendered.set(tag, bytes);
                check(`non-empty buffer: ${tag}`,
                    bytes && bytes.length > 0 && bytesDiffer(bytes, blankBytes(W, H)),
                    `bytes=${bytes?.length ?? 0}`);
            }
        }
    }

    // Distinctness locks: light vs dark, metric vs imperial, LTR vs RTL must actually paint differently.
    check(`${mode}: light vs dark buffers differ`,
        bytesDiffer(
            rendered.get(`${mode}_light_metric_ltr`),
            rendered.get(`${mode}_dark_metric_ltr`)));
    check(`${mode}: metric vs imperial buffers differ`,
        bytesDiffer(
            rendered.get(`${mode}_dark_metric_ltr`),
            rendered.get(`${mode}_dark_imperial_ltr`)));
    check(`${mode}: LTR vs RTL buffers differ`,
        bytesDiffer(
            rendered.get(`${mode}_dark_metric_ltr`),
            rendered.get(`${mode}_dark_metric_rtl`)));
}

// --- 2. Condition strips (icons/pills/off), morph, emphasis, and judged ink --
section('Chart variants: condition strips, morph, emphasis, and judged-ink pass');

{
    const base = {
        slice: tomorrowSlice,
        metric: 'temp',
        units: 'metric',
        dark: true,
        fontDescription,
    };
    const bIcons = renderToBytes(W, 216, 'strip_icons', cr =>
        paintChart(cr, W, 216, { ...base, conditionStrip: 'icons' }));
    const bPills = renderToBytes(W, 216, 'strip_pills', cr =>
        paintChart(cr, W, 216, { ...base, conditionStrip: 'pills' }));
    const bOff = renderToBytes(W, 216, 'strip_off', cr =>
        paintChart(cr, W, 216, { ...base, conditionStrip: 'off' }));
    check('conditionStrip icons/pills/off all render non-empty and distinct',
        bytesDiffer(bIcons, blankBytes(W, 216))
        && bytesDiffer(bPills, blankBytes(W, 216))
        && bytesDiffer(bOff, blankBytes(W, 216))
        && bytesDiffer(bIcons, bPills)
        && bytesDiffer(bIcons, bOff));

    const bMorph = renderToBytes(W, 216, 'morph_mid', cr =>
        paintChart(cr, W, 216, {
            ...base,
            metric: 'wind',
            morph: { from: todaySlice.temp, t: 0.5 },
            textScale: 1.15,
            textBold: true,
        }));
    check('morph mid-frame with emphasized text renders non-empty',
        bytesDiffer(bMorph, blankBytes(W, 216)));
}

// --- 3. Composite preview sheets (preserves charts-preview.png & charts-judged-preview.png)
{
    const PW = 900, PH = 216;
    const surf = new Cairo.ImageSurface(Cairo.Format.ARGB32, PW, PH * 3);
    const cr = new Cairo.Context(surf);
    [['temp', 0], ['precip', 1], ['wind', 2]].forEach(([m, row]) => {
        cr.save();
        cr.translate(0, row * PH);
        cr.rectangle(0, 0, PW, PH);
        cr.clip();
        cr.setSourceRGBA(row === 2 ? 0.13 : 0.95, row === 2 ? 0.14 : 0.95, row === 2 ? 0.17 : 0.97, 1);
        cr.paint();
        const state = { slice: todaySlice, metric: m, dark: row === 2, fontDescription };
        paintChart(cr, PW, PH, state);
        paintCrosshair(cr, PW, PH, { ...state, index: 5 });
        cr.restore();
    });
    const prevBytes = pngBytes(surf, 'charts-preview.png');
    check('charts-preview.png written and non-empty', Boolean(prevBytes && prevBytes.length > 0));

    const judged = new Cairo.ImageSurface(Cairo.Format.ARGB32, PW, PH * 3);
    const jc = new Cairo.Context(judged);
    ['temp', 'precip', 'wind'].forEach((m, row) => {
        jc.save();
        jc.translate(0, row * PH);
        jc.rectangle(0, 0, PW, PH);
        jc.clip();
        jc.setSourceRGBA(0.22, 0.27, 0.36, 1);
        jc.paint();
        const state = {
            slice: tomorrowSlice,
            metric: m,
            fgRgb: [1, 1, 1],
            seriesRgb: {
                temp: [0.9, 0.55, 0.05],
                precip: [0.05, 0.35, 0.75],
                wind: [0.05, 0.45, 0.3],
            },
            groundLum: () => 0.18,
            fontDescription,
        };
        paintChart(jc, PW, PH, state);
        paintCrosshair(jc, PW, PH, { ...state, index: 12 });
        jc.restore();
    });
    const judgedBytes = pngBytes(judged, 'charts-judged-preview.png');
    check('charts-judged-preview.png written and non-empty',
        Boolean(judgedBytes && judgedBytes.length > 0));
}

finish('CHART RENDER');
