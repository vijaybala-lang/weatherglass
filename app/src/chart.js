// chart.js — hourly profile chart (temperature / precipitation / wind) with
// zero-raster interactive crosshair overlay, 420 ms morph on the shared 50 ms
// frame heart, condition strip modes (icons | pills | off), RTL mirroring, and
// Pango system-font text (design-doc.md §4.1 S5, AC-5, AC-11).
//
// Ported from extension/chart.js at commit f7f1e2f
// (blob 0f28ac039e0d2b96d3e2991c1536bc8c69f84483).

import GLib from 'gi://GLib?version=2.0';
import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import Cairo from 'gi://cairo?version=1.0';
import Pango from 'gi://Pango?version=1.0';
import PangoCairo from 'gi://PangoCairo?version=1.0';
import { drawScene, addFrameSubscriber, removeFrameSubscriber } from './glyph.js';
import { paintWeather } from './painter.js';
import {
    READOUT_PILL, READOUT_INK, READOUT_DIM, PILL_BORDER, SOLID_CANVAS,
    CHART_SERIES_RGB,
} from './tokens.js';
import { fontDescriptionFor } from './fontname.js';
import {
    fmtTemp, fmtWind, fmtLocalIso, shortHourLabel, compass,
} from './format.js';
import { naiveMs } from './timezone.js';
import { sceneFor, wmoInfo, precipIntensity, variantForCode } from './wmo.js';
import { _, N_, fmt } from './i18n.js';

export const CHART_SERIES = {
    temp: { rgb: CHART_SERIES_RGB.temp, label: N_('Temperature') },
    precip: { rgb: CHART_SERIES_RGB.precip, label: N_('Precipitation') },
    wind: { rgb: CHART_SERIES_RGB.wind, label: N_('Wind') },
};

const EM_DASH = '—';
const PAD_X = 22;
const HOUR_BAND_H = 22;
const STRIP_BAND_H = 26;
const STRIP_GAP = 6;
const MORPH_DURATION_MS = 420;
const MAX_MORPH_TICKS = 9; // <= 10 rasters total (initial + at most 9 heart ticks)
const STRIP_PRECIP_INTENSITY = { rain: 2, snow: 2, sleet: 3, hail: 4, storm: 5 };

function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
}

function seriesValues(slice, metric) {
    if (!slice || !Array.isArray(slice.time)) return [];
    switch (metric) {
    case 'precip':
        return slice.precipProb.map(v => (v != null && Number.isFinite(v) ? v : null));
    case 'wind':
        return slice.wind.map(v => (v != null && Number.isFinite(v) ? v : null));
    default:
        return slice.temp.map(v => (v != null && Number.isFinite(v) ? v : null));
    }
}

/** ease-out cubic, 0..1 (ported from extension/chart.js at f7f1e2f). */
export function ease(progress) {
    const p = clamp(Number(progress) || 0, 0, 1);
    return 1 - Math.pow(1 - p, 3);
}

/** Align a metric/day-switch morph pair. Equal-length series pass through;
 *  length-mismatched pairs resample `from` proportionally onto `target`'s grid
 *  so Today's rolling window morphs smoothly into a 24 h calendar day.
 *  Ported from extension/chart.js at f7f1e2f. */
export function morphPair(from, target) {
    if (!Array.isArray(from) || !from.length || !Array.isArray(target) || !target.length)
        return null;
    if (from.length === target.length)
        return [from.slice(), target.slice()];
    if (from.length < 2 || target.length < 2)
        return null;
    const aligned = target.map((_, i) => {
        const pos = i * (from.length - 1) / (target.length - 1);
        const k = Math.floor(pos);
        const frac = pos - k;
        const a = from[k];
        const b = from[Math.min(from.length - 1, k + 1)];
        if (a == null && b == null) return null;
        if (a == null) return b;
        if (b == null) return a;
        return frac === 0 ? a : a + (b - a) * frac;
    });
    return [aligned, target.slice()];
}

function lerpSeries(from, to, t) {
    if (!from || !to || from.length !== to.length)
        return to ? to.slice() : [];
    return to.map((v, i) => {
        const a = from[i];
        if (a == null || v == null) return v ?? a ?? null;
        return a + (v - a) * t;
    });
}

/** Pure chart plot geometry for width × height × point count. */
export function chartGeometry(width, height, count, {
    rtl = false,
    conditionStrip = 'icons',
} = {}) {
    const w = Math.max(0, Number(width) || 0);
    const h = Math.max(0, Number(height) || 0);
    const n = Math.max(0, Math.trunc(Number(count) || 0));
    const padX = Math.min(PAD_X, Math.max(8, Math.floor(w * 0.08)));
    const plotLeft = padX;
    const plotRight = Math.max(plotLeft + 1, w - padX);
    const plotW = Math.max(1, plotRight - plotLeft);
    const plotTop = Math.min(54, Math.max(36, Math.round(h * 0.25)));
    const hasStrip = conditionStrip !== 'off';
    const stripH = hasStrip ? STRIP_BAND_H : 0;
    const hourBaselineY = Math.max(plotTop + 28, h - 5);
    const stripTop = hourBaselineY - HOUR_BAND_H - stripH + 4;
    const stripCenterY = stripTop + stripH / 2;
    const plotBottom = Math.max(
        plotTop + 20,
        hasStrip ? stripTop - STRIP_GAP : hourBaselineY - HOUR_BAND_H - 4);
    const plotH = Math.max(20, plotBottom - plotTop);
    const isRtl = Boolean(rtl);

    const xOf = i => {
        if (n <= 1) return plotLeft + plotW / 2;
        const frac = clamp(i, 0, n - 1) / (n - 1);
        return plotLeft + (isRtl ? 1 - frac : frac) * plotW;
    };

    return {
        plotLeft,
        plotRight,
        plotTop,
        plotBottom,
        plotW,
        plotH,
        stripTop,
        stripCenterY,
        stripH,
        hourBaselineY,
        rtl: isRtl,
        count: n,
        xOf,
    };
}

/** Map a widget-local x coordinate to the nearest hour index in `slice`,
 *  clamped to `[0, n - 1]`, or `-1` for an empty slice. */
export function hourAtX(x, width, slice, isRtl = false) {
    const n = slice?.time?.length ?? 0;
    if (n <= 0 || !Number.isFinite(width) || width <= 0)
        return -1;
    if (n === 1)
        return 0;
    const g = chartGeometry(width, 200, n, { rtl: Boolean(isRtl) });
    const span = g.plotRight - g.plotLeft;
    if (span <= 0)
        return 0;
    const rawFrac = (x - g.plotLeft) / span;
    const frac = isRtl ? 1 - rawFrac : rawFrac;
    return clamp(Math.round(frac * (n - 1)), 0, n - 1);
}

/** Default resting crosshair hour for a slice:
 *  - Today (`dayIndex === 0`): nearest hour to `now + 3 h`.
 *  - Future day (`dayIndex > 0`): nearest hour to `12:00`.
 *  - Empty slice: `-1`. */
export function defaultCursorHour(slice) {
    const times = slice?.time;
    const n = Array.isArray(times) ? times.length : 0;
    if (n <= 0) return -1;
    if (n === 1) return 0;

    if (slice.dayIndex === 0) {
        const first = naiveMs(times[0]);
        const last = naiveMs(times[n - 1]);
        const frac = Number.isFinite(slice.nowFrac) ? clamp(slice.nowFrac, 0, 1) : 0;
        if (Number.isFinite(first) && Number.isFinite(last) && last > first) {
            const target = first + frac * (last - first) + 3 * 3600e3;
            let best = 0;
            let bestDist = Infinity;
            for (let i = 0; i < n; i++) {
                const t = naiveMs(times[i]);
                if (!Number.isFinite(t)) continue;
                const d = Math.abs(t - target);
                if (d < bestDist) {
                    bestDist = d;
                    best = i;
                }
            }
            return best;
        }
        return clamp(Math.round(frac * (n - 1)) + 3, 0, n - 1);
    }

    // Future day: nearest 12:00 local time.
    let best = -1;
    let bestDist = Infinity;
    for (let i = 0; i < n; i++) {
        const m = /[T ](\d{2}):(\d{2})/.exec(times[i] || '');
        if (!m) continue;
        const mins = Number(m[1]) * 60 + Number(m[2]);
        const d = Math.abs(mins - 12 * 60);
        if (d < bestDist) {
            bestDist = d;
            best = i;
        }
    }
    return best >= 0 ? best : Math.floor((n - 1) / 2);
}

/** Pure view-model for the floating crosshair readout pill and slider a11y text. */
export function readoutModel(slice, index, {
    units = 'metric',
    h12 = false,
    narrow = false,
} = {}) {
    const times = slice?.time;
    if (!Array.isArray(times) || index == null || index < 0 || index >= times.length)
        return null;

    const time = fmtLocalIso(times[index], Boolean(h12));
    const code = slice.code?.[index] ?? null;
    const isDay = Boolean(slice.isDay?.[index]);
    const condDesc = wmoInfo(code).desc;
    const conditionText = narrow ? null : condDesc;
    const temp = fmtTemp(slice.temp?.[index], units);
    const rawPrecip = slice.precipProb?.[index];
    const precipProb = rawPrecip != null && Number.isFinite(rawPrecip)
        ? fmt(_('{n}%'), { n: Math.round(rawPrecip) })
        : EM_DASH;
    const wind = fmtWind(slice.wind?.[index], units);
    const windDir = compass(slice.windDeg?.[index]);

    const windA11y = windDir && wind !== EM_DASH
        ? fmt(_('{wind} {dir}'), { wind, dir: windDir })
        : wind;
    const a11yText = fmt(
        _('{time}, {condition}, {temp}, {precip} precipitation, wind {wind}'),
        {
            time,
            condition: condDesc,
            temp,
            precip: precipProb,
            wind: windA11y,
        });

    return {
        time,
        conditionText,
        code,
        isDay,
        temp,
        precipProb,
        wind,
        windDir,
        a11yText,
    };
}

/** Clamped rectangle for the floating crosshair readout pill.
 *  Guarantees `0 <= rect.x` and `rect.x + rect.width <= width` for any input. */
export function readoutPillRect(xCenter, pillWidth, pillHeight, width, margin = 6) {
    const totalW = Math.max(0, Number(width) || 0);
    const clampedW = Math.min(Math.max(0, Number(pillWidth) || 0), totalW);
    const h = Math.max(0, Number(pillHeight) || 0);
    const safeMargin = Math.min(Math.max(0, Number(margin) || 0), Math.max(0, (totalW - clampedW) / 2));
    const minX = safeMargin;
    const maxX = Math.max(minX, totalW - clampedW - safeMargin);
    const x = clamp((Number(xCenter) || 0) - clampedW / 2, minX, maxX);
    const y = 4;
    return {
        x,
        y,
        width: clampedW,
        height: h,
        right: x + clampedW,
        bottom: y + h,
    };
}

// --- Pango + Cairo drawing helpers ------------------------------------------

function textPx(cr, text, sizePt, { weight = 0, bold = false, fontDescription = null } = {}) {
    const layout = PangoCairo.create_layout(cr);
    layout.set_font_description(fontDescriptionFor(fontDescription, sizePt, { weight, bold }));
    layout.set_text(String(text ?? ''), -1);
    const [width, height] = layout.get_pixel_size();
    return [width, height, layout];
}

function drawText(cr, text, x, y, {
    size = 9,
    weight = 0,
    bold = false,
    rgba = [1, 1, 1, 1],
    anchor = 'middle',
    vcenter = null,
    fontDescription = null,
} = {}) {
    const [pixelWidth, pixelHeight, layout] = textPx(cr, text, size, {
        weight, bold, fontDescription,
    });
    const tx = anchor === 'start' ? x : anchor === 'end' ? x - pixelWidth : x - pixelWidth / 2;
    cr.setSourceRGBA(...rgba);
    cr.moveTo(tx, vcenter === null ? y - pixelHeight : vcenter - pixelHeight / 2);
    (PangoCairo.showLayout ?? PangoCairo.show_layout)(cr, layout);
    return [pixelWidth, pixelHeight];
}

function pillPath(cr, x0, y0, x1, y1, radius) {
    const r = Math.min(radius, (x1 - x0) / 2, (y1 - y0) / 2);
    cr.newPath();
    cr.moveTo(x0 + r, y0);
    cr.lineTo(x1 - r, y0);
    cr.arc(x1 - r, y0 + r, r, -Math.PI / 2, 0);
    cr.lineTo(x1, y1 - r);
    cr.arc(x1 - r, y1 - r, r, 0, Math.PI / 2);
    cr.lineTo(x0 + r, y1);
    cr.arc(x0 + r, y1 - r, r, Math.PI / 2, Math.PI);
    cr.lineTo(x0, y0 + r);
    cr.arc(x0 + r, y0 + r, r, Math.PI, 1.5 * Math.PI);
    cr.closePath();
}

function drawDroplet(cr, cx, cy, r, rgba) {
    cr.save();
    cr.setSourceRGBA(...rgba);
    cr.newPath();
    cr.moveTo(cx, cy - r * 1.35);
    cr.curveTo(cx + r * 1.15, cy - r * 0.1, cx + r * 1.05, cy + r * 1.1, cx, cy + r * 1.1);
    cr.curveTo(cx - r * 1.05, cy + r * 1.1, cx - r * 1.15, cy - r * 0.1, cx, cy - r * 1.35);
    cr.closePath();
    cr.fill();
    cr.restore();
}

function spline(cr, pts) {
    for (let i = 0; i < pts.length - 1; i++) {
        const p0 = pts[Math.max(i - 1, 0)];
        const p1 = pts[i];
        const p2 = pts[i + 1];
        const p3 = pts[Math.min(i + 2, pts.length - 1)];
        cr.curveTo(
            p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6,
            p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6,
            p2[0], p2[1]);
    }
}

function computeYBounds(vals) {
    const present = vals.filter(v => v != null && Number.isFinite(v));
    if (!present.length) return null;
    let vmin = Math.min(...present);
    let vmax = Math.max(...present);
    if (!Number.isFinite(vmin) || !Number.isFinite(vmax)) { vmin = 0; vmax = 1; }
    if (vmax - vmin < 1) { vmax += 0.5; vmin -= 0.5; }
    const padV = (vmax - vmin) * 0.22;
    vmin -= padV;
    vmax += padV;
    return { vmin, vmax };
}

function mapPlotY(val, bounds, g) {
    return g.plotTop + (1 - (val - bounds.vmin) / (bounds.vmax - bounds.vmin)) * g.plotH;
}

function valueLabel(metric, v, units) {
    if (v == null || !Number.isFinite(v)) return '';
    if (metric === 'precip') return fmt(_('{n}%'), { n: Math.round(v) });
    if (metric === 'wind') {
        const spd = units === 'imperial' ? v * 0.621371 : v;
        return `${Math.round(spd)}`;
    }
    return fmtTemp(v, units);
}

function valueUnit(metric, units) {
    if (metric !== 'wind') return '';
    return units === 'imperial' ? _('mph') : _('km/h');
}

function drawTimeFade(cr, width, height, fadeX, pastKeepAlpha, isRtl) {
    cr.save();
    cr.rectangle(0, 0, fadeX, height);
    cr.clip();
    if (isRtl)
        cr.paint();
    else
        cr.paintWithAlpha(pastKeepAlpha);
    cr.restore();
    cr.save();
    cr.rectangle(fadeX, 0, Math.max(0, width - fadeX), height);
    cr.clip();
    if (isRtl)
        cr.paintWithAlpha(pastKeepAlpha);
    else
        cr.paint();
    cr.restore();
}

function paintConditionPills(cr, w, g, slice, {
    dark, backdropStyle, groundLum, rtl,
}) {
    const n = slice.time.length;
    const PILL_HALF_HEIGHT = 10.5;
    const PILL_ICON_SCALE = 0.70;
    const MIN_PILL_WIDTH = 23;
    const PILL_RADIUS = 6;
    const BOTTOM_BORDER_HEIGHT = 1.9;
    const isGlass = backdropStyle !== 'accent';
    const isDark = backdropStyle === 'animated' ? true : dark;

    const fillColor = isGlass
        ? (isDark ? [16 / 255, 20 / 255, 28 / 255, 0.20] : [1, 1, 1, 0.25])
        : (isDark ? [1, 1, 1, 0.06] : [0.14, 0.16, 0.19, 0.04]);
    const edgeColor = isGlass
        ? (isDark ? [1, 1, 1, 0.18] : [16 / 255, 24 / 255, 35 / 255, 0.18])
        : (isDark ? [1, 1, 1, 0.16] : [0.14, 0.16, 0.19, 0.12]);

    const runs = [];
    let startIndex = 0;
    while (startIndex < n) {
        const sc = sceneFor(slice.code?.[startIndex] ?? null, Boolean(slice.isDay?.[startIndex]));
        const key = `${sc.scene}|${sc.night ? 1 : 0}`;
        let endIndex = startIndex;
        while (endIndex + 1 < n) {
            const nextSc = sceneFor(slice.code?.[endIndex + 1] ?? null, Boolean(slice.isDay?.[endIndex + 1]));
            if (`${nextSc.scene}|${nextSc.night ? 1 : 0}` !== key) break;
            endIndex++;
        }
        const x0 = startIndex === 0 ? g.xOf(0) : (g.xOf(startIndex - 1) + g.xOf(startIndex)) / 2;
        const x1 = endIndex === n - 1 ? g.xOf(n - 1) : (g.xOf(endIndex) + g.xOf(endIndex + 1)) / 2;
        const code = slice.code?.[startIndex] ?? null;
        runs.push({
            scene: sc.scene,
            night: sc.night,
            intensity: code != null ? precipIntensity(code) : (STRIP_PRECIP_INTENSITY[sc.scene] ?? 0),
            variant: code != null ? variantForCode(code) : sc.variant,
            width: Math.abs(x1 - x0),
        });
        startIndex = endIndex + 1;
    }

    const deficits = runs.map(run => Math.max(0, MIN_PILL_WIDTH - run.width));
    const totalDeficit = deficits.reduce((sum, val) => sum + val, 0);
    const surplusPool = runs.reduce((sum, run) => sum + Math.max(0, run.width - MIN_PILL_WIDTH), 0);
    const compressionRatio = surplusPool > 0 ? Math.min(1, totalDeficit / surplusPool) : 0;
    const pillWidths = runs.map((run, k) =>
        deficits[k] > 0
            ? run.width + deficits[k]
            : run.width - Math.max(0, run.width - MIN_PILL_WIDTH) * compressionRatio);
    const totalBandW = pillWidths.reduce((sum, val) => sum + val, 0);
    const bandStartX = g.plotLeft;
    const bandEndX = Math.min(w - 2, bandStartX + totalBandW);
    const cy = g.stripCenterY;

    const drawBandPath = () =>
        pillPath(cr, bandStartX, cy - PILL_HALF_HEIGHT, bandEndX, cy + PILL_HALF_HEIGHT, PILL_RADIUS);

    cr.save();
    drawBandPath();
    cr.setSourceRGBA(...fillColor);
    cr.fillPreserve();
    cr.setSourceRGBA(...edgeColor);
    cr.setLineWidth(1);
    cr.stroke();
    cr.restore();

    cr.save();
    drawBandPath();
    cr.clip();
    cr.setSourceRGBA(edgeColor[0], edgeColor[1], edgeColor[2], Math.min(0.22, edgeColor[3] * 1.05));
    cr.rectangle(bandStartX, cy + PILL_HALF_HEIGHT - BOTTOM_BORDER_HEIGHT,
        bandEndX - bandStartX, BOTTOM_BORDER_HEIGHT);
    cr.fill();

    const flowDir = rtl ? -1 : 1;
    cr.setSourceRGBA(edgeColor[0], edgeColor[1], edgeColor[2], Math.min(0.65, edgeColor[3] * 2.6));
    let currX = rtl ? bandEndX : bandStartX;
    for (let k = 0; k < runs.length - 1; k++) {
        currX += flowDir * pillWidths[k];
        for (let y = cy - PILL_HALF_HEIGHT + 2.5; y <= cy + PILL_HALF_HEIGHT - 2.5; y += 3.2) {
            cr.arc(currX, y, 0.6, 0, Math.PI * 2);
            cr.fill();
        }
    }

    currX = rtl ? bandEndX : bandStartX;
    for (let k = 0; k < runs.length; k++) {
        const run = runs[k];
        const iconCx = currX + flowDir * pillWidths[k] / 2;
        const ground = groundLum?.(iconCx, cy);
        const pale = (ground != null && ground < 0.30 && !run.night) || (isDark && !run.night);
        cr.save();
        cr.translate(iconCx - 12 * PILL_ICON_SCALE, cy - 12 * PILL_ICON_SCALE);
        cr.scale(PILL_ICON_SCALE, PILL_ICON_SCALE);
        paintWeather(cr, {
            scene: run.scene,
            time: 4.1,
            night: run.night,
            dark: isDark,
            intensity: run.intensity,
            variant: run.variant ?? null,
            staticPose: true,
            seed: Math.round(iconCx * 3),
            groundLum: ground ?? -1,
            pale,
        });
        cr.restore();
        currX += flowDir * pillWidths[k];
    }
    cr.restore();
}

/**
 * Pure renderer used both by the widget and headless tests.
 * Signature preserved: `(cr, w, h, state)`.
 * state: { slice, metric, units, h12, dark, fgRgb?, seriesRgb?, groundLum?,
 *          fontDescription?, textScale?, textBold?, rtl?, morph?, conditionStrip?,
 *          backdropStyle?, _meta? }
 */
export function paintChart(cr, w, h, state = {}) {
    const {
        slice,
        metric = 'temp',
        units = 'metric',
        h12 = false,
        dark = false,
        fgRgb = null,
        seriesRgb = null,
        groundLum = null,
        fontDescription = null,
        textScale = 1,
        textBold = false,
        rtl = false,
        morph = null,
        conditionStrip = 'icons',
        backdropStyle = 'animated',
        _meta = null,
    } = state;

    const FG = fgRgb ?? (dark ? [1, 1, 1] : [0.063, 0.094, 0.137]);
    const fg = (alpha = 1) => [FG[0], FG[1], FG[2], alpha];
    const scale = Math.max(0.8, Number(textScale) || 1);
    const valWeight = textBold ? Pango.Weight.BOLD : Pango.Weight.MEDIUM;
    const hourWeight = textBold ? Pango.Weight.MEDIUM : Pango.Weight.NORMAL;

    if (!slice || !slice.time?.length) {
        drawText(cr, _('Waiting for the forecast…'), 12, 0, {
            size: 9.5 * scale,
            weight: hourWeight,
            rgba: fg(0.55),
            anchor: 'start',
            vcenter: h / 2,
            fontDescription,
        });
        return;
    }

    const judgedSeries = seriesRgb?.[metric];
    const [sr, sg, sb] = judgedSeries ?? CHART_SERIES[metric]?.rgb ?? CHART_SERIES.temp.rgb;
    const rawVals = seriesValues(slice, metric);
    let vals = rawVals;
    if (morph && Array.isArray(morph.from) && Number.isFinite(morph.t)) {
        const pair = morphPair(morph.from, rawVals);
        if (pair)
            vals = lerpSeries(pair[0], pair[1], ease(morph.t));
    }

    const n = vals.length;
    const g = chartGeometry(w, h, n, { rtl, conditionStrip });
    const bounds = computeYBounds(vals);
    if (!bounds) return;
    if (_meta) _meta.yBounds = bounds;

    const xs = i => g.xOf(i);
    const ys = v => mapPlotY(v, bounds, g);

    const stride = n > 16 ? 3 : 2;
    const hasNow = slice.dayIndex === 0 && Number.isFinite(slice.nowFrac) && slice.nowFrac > 0;
    const nowX = hasNow ? g.plotLeft + (rtl ? 1 - slice.nowFrac : slice.nowFrac) * g.plotW : null;

    cr.save();
    cr.pushGroup();

    // --- spline area + line --------------------------------------------------
    const pts = [];
    for (let i = 0; i < n; i++) {
        if (vals[i] != null)
            pts.push([xs(i), ys(vals[i])]);
    }
    if (pts.length > 1) {
        cr.newPath();
        cr.moveTo(pts[0][0], pts[0][1]);
        spline(cr, pts);
        cr.lineTo(pts[pts.length - 1][0], g.plotBottom);
        cr.lineTo(pts[0][0], g.plotBottom);
        cr.closePath();
        const grad = new Cairo.LinearGradient(0, g.plotTop, 0, g.plotBottom);
        grad.addColorStopRGBA(0, sr, sg, sb, 0.28);
        grad.addColorStopRGBA(1, sr, sg, sb, 0);
        cr.setSource(grad);
        cr.fill();

        cr.newPath();
        cr.moveTo(pts[0][0], pts[0][1]);
        spline(cr, pts);
        cr.setSourceRGBA(sr, sg, sb, 1);
        cr.setLineWidth(3);
        cr.setLineJoin(Cairo.LineJoin.ROUND);
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.stroke();
    } else if (pts.length === 1) {
        cr.setSourceRGBA(sr, sg, sb, 1);
        cr.arc(pts[0][0], pts[0][1], 3.5, 0, 2 * Math.PI);
        cr.fill();
    }

    // --- dots + Pango value labels -------------------------------------------
    const valSizePt = 8.5 * scale;
    const unitStr = valueUnit(metric, units);
    const unitSizePt = 6.8 * scale;
    for (let i = 0; i < n; i++) {
        if (vals[i] == null) continue;
        const labeled = i % stride === 0;
        const px = xs(i);
        const py = ys(vals[i]);
        cr.setSourceRGBA(sr, sg, sb, labeled ? 1 : 0.45);
        cr.arc(px, py, labeled ? 3.0 : 1.6, 0, 2 * Math.PI);
        cr.fill();
        if (labeled) {
            const txt = valueLabel(metric, vals[i], units);
            if (!txt) continue;
            if (_meta)
                _meta.labels.push(unitStr ? `${txt} ${unitStr}` : txt);
            const [tw, th] = textPx(cr, txt, valSizePt, { weight: valWeight, fontDescription });
            const clampedX = clamp(px, tw / 2 + 2, Math.max(tw / 2 + 2, w - tw / 2 - 2));
            const baselineY = Math.max(g.plotTop + th - 14, py - (unitStr ? 15 : 8));
            drawText(cr, txt, clampedX, baselineY, {
                size: valSizePt,
                weight: valWeight,
                rgba: fg(0.92),
                anchor: 'middle',
                fontDescription,
            });
            if (unitStr) {
                drawText(cr, unitStr, clampedX, baselineY + Math.round(unitSizePt * 1.2), {
                    size: unitSizePt,
                    weight: Pango.Weight.NORMAL,
                    rgba: fg(0.72),
                    anchor: 'middle',
                    fontDescription,
                });
            }
        }
    }

    // --- condition strip + hour axis labels ----------------------------------
    if (conditionStrip === 'pills') {
        paintConditionPills(cr, w, g, slice, { dark, backdropStyle, groundLum, rtl });
    }
    const hourSizePt = 8.2 * scale;
    for (let i = 0; i < n; i++) {
        if (i % stride !== 0) continue;
        const x = clamp(xs(i), 10, Math.max(10, w - 10));
        if (conditionStrip === 'icons' && slice.code?.[i] != null) {
            const sc = sceneFor(slice.code[i], Boolean(slice.isDay?.[i]));
            const ground = groundLum?.(x, g.stripCenterY);
            const pale = ground != null && ground < 0.30 && !sc.night;
            const iconSize = 24;
            cr.save();
            cr.translate(x - iconSize / 2, g.stripCenterY - iconSize / 2);
            drawScene(cr, iconSize, {
                scene: sc.scene,
                night: sc.night,
                pale,
                intensity: precipIntensity(slice.code[i]),
                variant: sc.variant ?? null,
                seed: i,
            });
            cr.restore();
        }
        const lbl = shortHourLabel(slice.time[i], h12);
        if (lbl) {
            const [lw] = textPx(cr, lbl, hourSizePt, { weight: hourWeight, fontDescription });
            const lx = clamp(x, lw / 2 + 2, Math.max(lw / 2 + 2, w - lw / 2 - 2));
            drawText(cr, lbl, lx, g.hourBaselineY, {
                size: hourSizePt,
                weight: hourWeight,
                rgba: fg(0.68),
                anchor: 'middle',
                fontDescription,
            });
        }
    }

    cr.popGroupToSource();
    if (hasNow && nowX != null)
        drawTimeFade(cr, w, h, nowX, 0.58, rtl);
    else
        cr.paint();
    cr.restore();

    // --- "now" marker above the time-fade veil -------------------------------
    if (hasNow && nowX != null) {
        cr.save();
        cr.setSourceRGBA(...fg(0.38));
        cr.setDash([4, 4], 0);
        cr.setLineWidth(1);
        cr.moveTo(nowX, g.plotTop - 6);
        cr.lineTo(nowX, g.plotBottom + 4);
        cr.stroke();
        cr.setDash([], 0);
        cr.restore();

        const near = clamp(Math.round(slice.nowFrac * (n - 1)), 0, n - 1);
        if (vals[near] != null) {
            cr.setSourceRGBA(1, 1, 1, 0.96);
            cr.arc(xs(near), ys(vals[near]), 5.2, 0, 2 * Math.PI);
            cr.fill();
            cr.setSourceRGBA(sr, sg, sb, 1);
            cr.arc(xs(near), ys(vals[near]), 3.2, 0, 2 * Math.PI);
            cr.fill();
        }
        drawText(cr, _('now'), clamp(nowX, 16, Math.max(16, w - 16)), g.plotTop - 8, {
            size: 7.5 * scale,
            weight: Pango.Weight.BOLD,
            rgba: fg(0.75),
            anchor: 'middle',
            fontDescription,
        });
    }
}

function readoutSurfacePalette(backdropStyle, dark) {
    if (backdropStyle === 'solid' || backdropStyle === 'accent') {
        const solid = dark ? SOLID_CANVAS.dark : SOLID_CANVAS.light;
        return {
            bg: solid.readoutPill,
            border: solid.pillBorder,
            ink: solid.readoutInk,
            dim: solid.readoutDim,
            glyphPale: dark,
        };
    }
    return {
        bg: READOUT_PILL,
        border: PILL_BORDER,
        ink: READOUT_INK,
        dim: READOUT_DIM,
        glyphPale: true,
    };
}

/** Paint interactive crosshair hairline, active-point halo, and clamped
 *  readout pill directly on the widget context without touching ChartRaster. */
export function paintCrosshair(cr, w, h, overlay = {}) {
    const {
        slice,
        index = -1,
        metric = 'temp',
        units = 'metric',
        h12 = false,
        dark = false,
        backdropStyle = 'animated',
        narrow = false,
        rtl = false,
        conditionStrip = 'icons',
        fgRgb = null,
        seriesRgb = null,
        fontDescription = null,
        textScale = 1,
        textBold = false,
        values = null,
        yBounds = null,
    } = overlay;

    if (!slice || !Array.isArray(slice.time) || !slice.time.length)
        return;
    if (index == null || index < 0 || index >= slice.time.length)
        return;
    if (w < 4 || h < 4)
        return;

    const n = slice.time.length;
    const g = chartGeometry(w, h, n, { rtl, conditionStrip });
    const x = g.xOf(index);
    const vals = Array.isArray(values) && values.length === n ? values : seriesValues(slice, metric);
    const bounds = yBounds ?? computeYBounds(vals);
    const val = vals[index];
    const activeY = bounds && val != null && Number.isFinite(val) ? mapPlotY(val, bounds, g) : null;

    const [sr, sg, sb] = seriesRgb?.[metric] ?? CHART_SERIES[metric]?.rgb ?? CHART_SERIES.temp.rgb;
    const FG = fgRgb ?? (dark ? [1, 1, 1] : [0.063, 0.094, 0.137]);
    const pal = readoutSurfacePalette(backdropStyle, dark);
    const scale = Math.max(0.85, Math.min(1.25, Number(textScale) || 1));

    let model = readoutModel(slice, index, { units, h12, narrow });
    if (!model) return;

    const basePt = (narrow ? 8.4 : 9.2) * scale;
    const tempPt = (narrow ? 9.2 : 10.2) * scale;
    const padX = narrow ? 9 : 11;
    const gap = narrow ? 5 : 7;
    const glyphSize = narrow ? 15 : 17;
    const dropR = 2.6;
    const pillH = Math.round((narrow ? 25 : 28) * Math.max(1, scale * 0.95));
    const windDisplay = model.windDir && model.wind !== EM_DASH
        ? fmt(_('{wind} {dir}'), { wind: model.wind, dir: model.windDir })
        : model.wind;

    const measureItems = includeCond => {
        const items = [];
        const [timeW] = textPx(cr, model.time, basePt, {
            weight: Pango.Weight.BOLD, fontDescription,
        });
        items.push({ kind: 'text', text: model.time, w: timeW, size: basePt, weight: Pango.Weight.BOLD, rgba: pal.ink });
        items.push({ kind: 'glyph', w: glyphSize });
        if (includeCond && model.conditionText) {
            const [condW] = textPx(cr, model.conditionText, basePt, {
                weight: textBold ? Pango.Weight.MEDIUM : Pango.Weight.NORMAL, fontDescription,
            });
            items.push({
                kind: 'text', text: model.conditionText, w: condW, size: basePt,
                weight: textBold ? Pango.Weight.MEDIUM : Pango.Weight.NORMAL, rgba: pal.dim,
            });
        }
        const [tempW] = textPx(cr, model.temp, tempPt, {
            weight: Pango.Weight.BOLD, fontDescription,
        });
        items.push({ kind: 'text', text: model.temp, w: tempW, size: tempPt, weight: Pango.Weight.BOLD, rgba: pal.ink });
        items.push({ kind: 'sep', w: 1 });
        const [precipW] = textPx(cr, model.precipProb, basePt, {
            weight: textBold ? Pango.Weight.BOLD : Pango.Weight.MEDIUM, fontDescription,
        });
        items.push({
            kind: 'precip', text: model.precipProb, w: dropR * 2 + 3 + precipW,
            size: basePt, weight: textBold ? Pango.Weight.BOLD : Pango.Weight.MEDIUM, rgba: pal.ink,
        });
        const [windW] = textPx(cr, windDisplay, basePt, {
            weight: textBold ? Pango.Weight.MEDIUM : Pango.Weight.NORMAL, fontDescription,
        });
        items.push({
            kind: 'text', text: windDisplay, w: windW, size: basePt,
            weight: textBold ? Pango.Weight.MEDIUM : Pango.Weight.NORMAL, rgba: pal.ink,
        });
        const total = padX * 2 + items.reduce((s, it) => s + it.w, 0) + gap * Math.max(0, items.length - 1);
        return { items, total };
    };

    let measured = measureItems(Boolean(model.conditionText));
    if (measured.total > w - 12 && model.conditionText)
        measured = measureItems(false);

    const rect = readoutPillRect(x, measured.total, pillH, w, 6);

    // --- 1. Vertical hairline ------------------------------------------------
    cr.save();
    cr.setSourceRGBA(FG[0], FG[1], FG[2], 0.48);
    cr.setLineWidth(1);
    cr.moveTo(x, rect.bottom + 2);
    cr.lineTo(x, g.plotBottom + 4);
    cr.stroke();
    cr.restore();

    // --- 2. Active-point halo + dot ------------------------------------------
    if (activeY != null) {
        cr.save();
        cr.setSourceRGBA(sr, sg, sb, 0.26);
        cr.arc(x, activeY, 9.5, 0, Math.PI * 2);
        cr.fill();

        cr.setSourceRGBA(1, 1, 1, 0.96);
        cr.arc(x, activeY, 5.4, 0, Math.PI * 2);
        cr.fill();

        cr.setSourceRGBA(sr, sg, sb, 1);
        cr.arc(x, activeY, 3.4, 0, Math.PI * 2);
        cr.fill();
        cr.restore();
    }

    // --- 3. Clamped floating readout pill ------------------------------------
    cr.save();
    const radius = rect.height / 2;
    pillPath(cr, rect.x + 0.5, rect.y + 0.5, rect.right - 0.5, rect.bottom - 0.5, radius);
    cr.setSourceRGBA(...pal.bg);
    cr.fillPreserve();
    cr.setSourceRGBA(...pal.border);
    cr.setLineWidth(1);
    cr.stroke();

    pillPath(cr, rect.x + 1, rect.y + 1, rect.right - 1, rect.bottom - 1, Math.max(1, radius - 1));
    cr.clip();

    const midY = rect.y + rect.height / 2;
    const sc = sceneFor(model.code, model.isDay);
    const drawItems = rtl ? [...measured.items].reverse() : measured.items;
    let cursorX = rect.x + padX;
    for (const item of drawItems) {
        if (item.kind === 'text') {
            drawText(cr, item.text, cursorX, 0, {
                size: item.size,
                weight: item.weight,
                rgba: item.rgba,
                anchor: 'start',
                vcenter: midY,
                fontDescription,
            });
        } else if (item.kind === 'glyph') {
            cr.save();
            cr.translate(cursorX, midY - glyphSize / 2);
            drawScene(cr, glyphSize, {
                scene: sc.scene,
                night: sc.night,
                pale: pal.glyphPale && !sc.night,
                intensity: model.code != null ? precipIntensity(model.code) : 0,
                variant: sc.variant ?? null,
                seed: index + 11,
            });
            cr.restore();
        } else if (item.kind === 'sep') {
            cr.save();
            cr.setSourceRGBA(pal.ink[0], pal.ink[1], pal.ink[2], 0.25);
            cr.setLineWidth(1);
            cr.moveTo(cursorX + 0.5, midY - 6);
            cr.lineTo(cursorX + 0.5, midY + 6);
            cr.stroke();
            cr.restore();
        } else if (item.kind === 'precip') {
            drawDroplet(cr, cursorX + dropR, midY, dropR, pal.ink);
            drawText(cr, item.text, cursorX + dropR * 2 + 3, 0, {
                size: item.size,
                weight: item.weight,
                rgba: item.rgba,
                anchor: 'start',
                vcenter: midY,
                fontDescription,
            });
        }
        cursorX += item.w + gap;
    }
    cr.restore();
}

/**
 * Pre-rasterized chart surface, repainted only on invalidate/resize/scale
 * change and blitted 1:1 into the snapshot context every draw.
 * Crosshair overlay paints directly after the blit so cursor moves never
 * invalidate or re-rasterize this surface.
 */
export class ChartRaster {
    #surf = null;
    #key = '';
    #version = 0;
    rasters = 0;
    lastLabels = [];
    lastYBounds = null;

    invalidate() { this.#version++; }

    /** Blit the chart into `cr` (logical coords), rasterizing at the
     *  device scale factor `sf` first if anything material changed. */
    paint(cr, w, h, sf, opts) {
        if (w < 2 || h < 2) return;
        const scale = Math.max(1, sf || 1);
        const key = `${w}x${h}@${scale}|${this.#version}`;
        if (!this.#surf || this.#key !== key) {
            this.#surf = new Cairo.ImageSurface(Cairo.Format.ARGB32,
                Math.max(1, Math.round(w * scale)),
                Math.max(1, Math.round(h * scale)));
            const cc = new Cairo.Context(this.#surf);
            cc.scale(scale, scale);
            const meta = { labels: [], yBounds: null };
            paintChart(cc, w, h, { ...(opts ?? {}), _meta: meta });
            cc.$dispose();
            this.#surf.flush();
            this.lastLabels = meta.labels;
            this.lastYBounds = meta.yBounds;
            this.#key = key;
            this.rasters++;
        }
        cr.save();
        cr.scale(1 / scale, 1 / scale);
        cr.setSourceSurface(this.#surf, 0, 0);
        cr.paint();
        cr.restore();
    }
}

function rgbEqual(a, b) {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++)
        if (Math.abs(a[i] - b[i]) > 1e-4) return false;
    return true;
}

function seriesRgbEqual(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    const keys = Object.keys(CHART_SERIES);
    for (const k of keys)
        if (!rgbEqual(a[k], b[k])) return false;
    return true;
}

function doubleValue(n) {
    const v = new GObject.Value();
    v.init(GObject.TYPE_DOUBLE);
    v.set_double(Number(n) || 0);
    return v;
}

function arraysShallowEqual(a, b) {
    if (a === b) return true;
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++)
        if (a[i] !== b[i]) return false;
    return true;
}

function slicesEqual(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    return a.dayIndex === b.dayIndex
        && Math.abs((a.nowFrac ?? 0) - (b.nowFrac ?? 0)) < 1e-6
        && arraysShallowEqual(a.time, b.time)
        && arraysShallowEqual(a.temp, b.temp)
        && arraysShallowEqual(a.precipProb, b.precipProb)
        && arraysShallowEqual(a.wind, b.wind)
        && arraysShallowEqual(a.windDeg, b.windDeg)
        && arraysShallowEqual(a.code, b.code)
        && arraysShallowEqual(a.isDay, b.isDay);
}

export const HourlyChart = GObject.registerClass({
    gTypeName: 'WHourlyChart',
    Properties: {
        'cursor-hour': GObject.ParamSpec.int(
            'cursor-hour', 'Cursor Hour', 'Active hourly inspection index',
            GObject.ParamFlags.READWRITE,
            -1, 1024, -1),
    },
}, class HourlyChart extends Gtk.DrawingArea {
    #slice = null;
    #dayIndex = -1;
    #metric = 'temp';
    #units = 'metric';
    #h12 = false;
    #dark = false;
    #backdropStyle = 'animated';
    #conditionStrip = 'icons';
    #textScale = 1;
    #textBold = false;
    #fontDescription = null;
    #fontKey = '';
    #narrow = false;
    #fgRgb = null;
    #seriesRgb = null;
    #groundLum = null;
    #cursorHour = -1;
    #readout = null;
    #a11yText = '';
    #raster = new ChartRaster();
    #motionEnabled = () => false;
    #morph = null; // { from, to, t, startUs, durationMs, ticks }
    #morphSubId = 0;
    #overlayDrawId = 0;
    #dragStartX = 0;

    constructor({ motionEnabled = null } = {}) {
        super({
            accessible_role: Gtk.AccessibleRole.SLIDER,
            focusable: true,
        });
        if (typeof motionEnabled === 'function')
            this.#motionEnabled = motionEnabled;

        this.add_css_class('hourly-chart'); // identifiable scenery: interactive by design
        this.set_content_width(0);
        this.set_content_height(216);
        this.set_hexpand(true);
        this.set_vexpand(false);
        this.update_property([Gtk.AccessibleProperty.LABEL], [_('Hourly forecast chart')]);

        this.set_draw_func((_w, cr, w, h) => {
            const rtl = this.#isRtl();
            const morphState = this.#morph ? { from: this.#morph.from, t: this.#morph.t } : null;
            this.#raster.paint(cr, w, h, this.get_scale_factor(), {
                slice: this.#slice,
                metric: this.#metric,
                units: this.#units,
                h12: this.#h12,
                dark: this.#dark,
                backdropStyle: this.#backdropStyle,
                conditionStrip: this.#conditionStrip,
                textScale: this.#textScale,
                textBold: this.#textBold,
                fontDescription: this.#fontDescription,
                rtl,
                morph: morphState,
                fgRgb: this.#fgRgb,
                seriesRgb: this.#seriesRgb,
                groundLum: this.#groundLum,
            });
            if (this.#slice?.time?.length && this.#cursorHour >= 0) {
                paintCrosshair(cr, w, h, {
                    slice: this.#slice,
                    index: this.#cursorHour,
                    metric: this.#metric,
                    units: this.#units,
                    h12: this.#h12,
                    dark: this.#dark,
                    backdropStyle: this.#backdropStyle,
                    narrow: this.#narrow,
                    rtl,
                    conditionStrip: this.#conditionStrip,
                    fgRgb: this.#fgRgb,
                    seriesRgb: this.#seriesRgb,
                    fontDescription: this.#fontDescription,
                    textScale: this.#textScale,
                    textBold: this.#textBold,
                    values: this.#currentPlottedValues(),
                    yBounds: this.#raster.lastYBounds,
                });
            }
        });

        const motion = new Gtk.EventControllerMotion();
        motion.connect('enter', (_c, x) => this.#scrubAtX(x));
        motion.connect('motion', (_c, x) => this.#scrubAtX(x));
        this.add_controller(motion);

        const drag = new Gtk.GestureDrag();
        drag.connect('drag-begin', (_g, startX) => {
            this.#dragStartX = startX;
            this.grab_focus();
            this.#scrubAtX(startX);
        });
        drag.connect('drag-update', (_g, offsetX) => {
            this.#scrubAtX(this.#dragStartX + offsetX);
        });
        this.add_controller(drag);

        this.connect('direction-changed', () => this.#invalidate());
        this.connect('unmap', () => {
            this.#stopMorph();
            this.#cancelOverlayDraw();
        });
        this.connect('destroy', () => {
            this.#stopMorph();
            this.#cancelOverlayDraw();
        });
    }

    #isRtl() {
        const dir = this.get_direction();
        if (dir === Gtk.TextDirection.RTL) return true;
        if (dir === Gtk.TextDirection.LTR) return false;
        return Gtk.Widget.get_default_direction() === Gtk.TextDirection.RTL;
    }

    #scrubAtX(x) {
        const w = this.get_width();
        if (w <= 0 || !this.#slice?.time?.length) return;
        const idx = hourAtX(x, w, this.#slice, this.#isRtl());
        if (idx >= 0)
            this.cursor_hour = idx;
    }

    #invalidate() {
        this.#cancelOverlayDraw();
        this.#raster.invalidate();
        this.queue_draw();
    }

    #scheduleOverlayDraw() {
        if (this.#overlayDrawId) return;
        this.#overlayDrawId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this.#overlayDrawId = 0;
            if (this.get_mapped())
                this.queue_draw();
            return GLib.SOURCE_REMOVE;
        });
    }

    #cancelOverlayDraw() {
        if (this.#overlayDrawId) {
            GLib.Source.remove(this.#overlayDrawId);
            this.#overlayDrawId = 0;
        }
    }

    #currentPlottedValues() {
        if (this.#morph)
            return lerpSeries(this.#morph.from, this.#morph.to, ease(this.#morph.t));
        return seriesValues(this.#slice, this.#metric);
    }

    #stopMorph() {
        if (this.#morphSubId) {
            removeFrameSubscriber(this.#morphSubId);
            this.#morphSubId = 0;
        }
    }

    #startMorph(prevVals, nextVals) {
        this.#stopMorph();
        const pair = prevVals && this.#motionEnabled() && this.get_mapped()
            ? morphPair(prevVals, nextVals)
            : null;
        if (!pair) {
            this.#morph = null;
            this.#invalidate();
            return;
        }
        const startUs = GLib.get_monotonic_time();
        this.#morph = {
            from: pair[0],
            to: pair[1],
            t: 0,
            startUs,
            durationMs: MORPH_DURATION_MS,
            ticks: 0,
        };
        this.#invalidate();
        this.#morphSubId = addFrameSubscriber(() => {
            if (!this.#morph || !this.get_mapped() || !this.#motionEnabled()) {
                this.#stopMorph();
                this.#morph = null;
                this.#invalidate();
                return;
            }
            this.#morph.ticks++;
            const elapsedMs = Math.max(0, (GLib.get_monotonic_time() - this.#morph.startUs) / 1000);
            const rawT = Math.max(
                elapsedMs / this.#morph.durationMs,
                this.#morph.ticks / MAX_MORPH_TICKS);
            if (rawT >= 1 || this.#morph.ticks >= MAX_MORPH_TICKS) {
                this.#stopMorph();
                this.#morph = null;
                this.#invalidate();
                return;
            }
            this.#morph.t = rawT;
            this.#invalidate();
        });
    }

    #syncReadout() {
        const n = this.#slice?.time?.length ?? 0;
        if (n <= 0 || this.#cursorHour < 0 || this.#cursorHour >= n) {
            this.#readout = null;
            this.#a11yText = '';
            this.update_property([Gtk.AccessibleProperty.VALUE_TEXT], ['']);
            return;
        }
        this.#readout = readoutModel(this.#slice, this.#cursorHour, {
            units: this.#units,
            h12: this.#h12,
            narrow: this.#narrow,
        });
        this.#a11yText = this.#readout?.a11yText ?? '';
        this.update_property([Gtk.AccessibleProperty.VALUE_TEXT], [this.#a11yText]);
        this.update_property(
            [
                Gtk.AccessibleProperty.VALUE_MIN,
                Gtk.AccessibleProperty.VALUE_MAX,
                Gtk.AccessibleProperty.VALUE_NOW,
            ],
            [doubleValue(0), doubleValue(Math.max(0, n - 1)), doubleValue(this.#cursorHour)]);
    }

    setMotionEnabled(fn) {
        this.#motionEnabled = typeof fn === 'function' ? fn : () => false;
        if (!this.#motionEnabled() && this.#morph) {
            this.#stopMorph();
            this.#morph = null;
            this.#invalidate();
        }
    }

    get cursor_hour() {
        return this.#cursorHour;
    }

    set cursor_hour(value) {
        const n = this.#slice?.time?.length ?? 0;
        let next = Math.trunc(Number(value));
        if (!Number.isFinite(next) || next < 0 || n <= 0)
            next = -1;
        else
            next = Math.min(n - 1, next);
        if (next === this.#cursorHour) return;
        this.#cursorHour = next;
        this.#syncReadout();
        this.notify('cursor-hour');
        // Zero-raster crosshair: overlay repaints on cached ChartRaster.
        this.#scheduleOverlayDraw();
    }

    get metric() { return this.#metric; }

    set metric(name) {
        if (!CHART_SERIES[name] || name === this.#metric) return;
        const prevVals = this.#slice?.time?.length ? this.#currentPlottedValues() : null;
        this.#metric = name;
        const nextVals = seriesValues(this.#slice, name);
        if (prevVals && nextVals.length)
            this.#startMorph(prevVals, nextVals);
        else
            this.#invalidate();
    }

    get units() { return this.#units; }

    set units(v) {
        const next = v === 'imperial' ? 'imperial' : 'metric';
        if (next === this.#units) return;
        this.#units = next;
        this.#syncReadout();
        this.#invalidate();
    }

    get h12() { return this.#h12; }

    set h12(v) {
        const next = Boolean(v);
        if (next === this.#h12) return;
        this.#h12 = next;
        this.#syncReadout();
        this.#invalidate();
    }

    get dark() { return this.#dark; }

    set dark(v) {
        const next = Boolean(v);
        if (next === this.#dark) return;
        this.#dark = next;
        this.#invalidate();
    }

    get backdropStyle() { return this.#backdropStyle; }

    set backdropStyle(v) {
        const next = v === 'solid' || v === 'accent' ? v : 'animated';
        if (next === this.#backdropStyle) return;
        this.#backdropStyle = next;
        this.#invalidate();
    }

    get conditionStrip() { return this.#conditionStrip; }

    set conditionStrip(v) {
        const next = v === 'pills' || v === 'off' ? v : 'icons';
        if (next === this.#conditionStrip) return;
        this.#conditionStrip = next;
        this.#invalidate();
    }

    setTextEmphasis({ textScale = 1, textBold = false } = {}) {
        const nextScale = Number(textScale) || 1;
        const nextBold = Boolean(textBold);
        if (nextScale === this.#textScale && nextBold === this.#textBold) return;
        this.#textScale = nextScale;
        this.#textBold = nextBold;
        this.#invalidate();
    }

    setFontDescription(desc) {
        const key = desc?.to_string?.() ?? '';
        if (key === this.#fontKey) return;
        this.#fontKey = key;
        this.#fontDescription = desc ?? null;
        this.#invalidate();
    }

    get narrow() { return this.#narrow; }

    set narrow(v) {
        const next = Boolean(v);
        if (next === this.#narrow) return;
        this.#narrow = next;
        this.#syncReadout();
        // Readout pill is painted in the crosshair overlay: 0 rasterizations.
        this.#scheduleOverlayDraw();
    }

    get readout() { return this.#readout; }

    get a11yText() { return this.#a11yText; }

    get rasterCount() { return this.#raster.rasters; }

    get morphing() { return Boolean(this.#morph); }

    get lastLabels() { return this.#raster.lastLabels; }

    /** Adaptive-ink injection from the sky judges (see ink.js). Passing
     *  null resets to the theme-derived fallback. Skips invalidation when
     *  the verdict did not change (scroll / metric-tab rejudge). */
    setJudgedInk(fgRgb, seriesRgb) {
        if (rgbEqual(this.#fgRgb, fgRgb) && seriesRgbEqual(this.#seriesRgb, seriesRgb))
            return;
        this.#fgRgb = fgRgb ? [...fgRgb] : null;
        this.#seriesRgb = seriesRgb
            ? Object.fromEntries(Object.entries(seriesRgb).map(([k, v]) => [k, v ? [...v] : v]))
            : null;
        this.#invalidate();
    }

    /** (px, py) -> composited ground luminance under the strip glyphs. */
    setGroundSampler(fn) {
        const next = typeof fn === 'function' ? fn : null;
        if (next === this.#groundLum) return;
        this.#groundLum = next;
        this.#invalidate();
    }

    setData(slice, { dayIndex = null } = {}) {
        const nextDayIndex = dayIndex !== null ? dayIndex : (slice?.dayIndex ?? 0);
        const hadSlice = Boolean(this.#slice?.time?.length);
        const dayChanged = hadSlice && nextDayIndex !== this.#dayIndex;
        const sameSlice = !dayChanged && slicesEqual(this.#slice, slice);

        const prevVals = dayChanged ? this.#currentPlottedValues() : null;
        this.#slice = slice ?? null;
        this.#dayIndex = nextDayIndex;

        const n = this.#slice?.time?.length ?? 0;
        let nextCursor = this.#cursorHour;
        if (n <= 0)
            nextCursor = -1;
        else if (!hadSlice || dayChanged || nextCursor < 0 || nextCursor >= n)
            nextCursor = defaultCursorHour(this.#slice);

        const cursorChanged = nextCursor !== this.#cursorHour;
        this.#cursorHour = nextCursor;
        this.#syncReadout();
        if (cursorChanged)
            this.notify('cursor-hour');

        if (dayChanged && prevVals && n > 0) {
            this.#startMorph(prevVals, seriesValues(this.#slice, this.#metric));
        } else if (!sameSlice) {
            this.#stopMorph();
            this.#morph = null;
            this.#invalidate();
        } else if (cursorChanged) {
            this.queue_draw();
        }
    }
});
