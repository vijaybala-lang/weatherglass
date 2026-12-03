// hourly-pills.js — Rich and Gauge hourly pill views (design-doc.md §4.10, AC-5).
// Ported from extension/chart.js at commit f7f1e2f
// (blob 0f28ac039e0d2b96d3e2991c1536bc8c69f84483).
//
// Canvas surface tokens come exclusively from app/src/tokens.js so animated-sky
// dark glass, solid-wash themed surfaces, and system-theme surfaces stay in
// lockstep with the WCAG contrast gate (app/tests/t0-contrast.js).

import Cairo from 'gi://cairo?version=1.0';
import Pango from 'gi://Pango?version=1.0';
import PangoCairo from 'gi://PangoCairo?version=1.0';
import { paintWeather, GLYPH_INK_BAR } from './painter.js';
import { INK_DARK, lumOf, pickInk } from './ink.js';
import {
    HOURLY_PILL, HOURLY_PILL_NOW, HOURLY_PILL_INK, PILL_BORDER, SOLID_CANVAS,
    CHART_SERIES_RGB,
} from './tokens.js';
import { fontDescriptionFor } from './fontname.js';
import { fmtTemp, fmtWind, shortHourLabel } from './format.js';
import { sceneFor, precipIntensity, variantForCode } from './wmo.js';
import { _, fmt } from './i18n.js';

const NOOP_OBSERVER = () => {};
const EM_DASH = '—';

const STRIP_PRECIP_INTENSITY = { rain: 2, snow: 2, sleet: 3, hail: 4, storm: 5 };

function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
}

function tileGlyphPale(bg, { selected = false, solidDark = false } = {}) {
    return selected || solidDark || pickInk(bg) !== INK_DARK || lumOf(bg) < GLYPH_INK_BAR;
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

function textPx(cr, text, size, bold, weight = 0, fontDescription = null) {
    const layout = PangoCairo.create_layout(cr);
    layout.set_font_description(fontDescriptionFor(fontDescription, size, { weight, bold }));
    layout.set_text(String(text ?? ''), -1);
    const [width, height] = layout.get_pixel_size();
    return [width, height, layout];
}

function drawText(cr, text, x, y, {
    size = 10, bold = false, weight = 0,
    rgba = [1, 1, 1, 1],
    anchor = 'middle',
    vcenter = null,
    fontDescription = null,
} = {}) {
    const [pixelWidth, pixelHeight, layout] = textPx(cr, text, size, bold, weight, fontDescription);
    const tx = anchor === 'start' ? x : anchor === 'end' ? x - pixelWidth : x - pixelWidth / 2;
    cr.setSourceRGBA(...rgba);
    cr.moveTo(tx, vcenter === null ? y - pixelHeight : vcenter - pixelHeight / 2);
    (PangoCairo.showLayout ?? PangoCairo.show_layout)(cr, layout);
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

function applyPillEdgeFade(cr, width, padX, fadeW, topY, pillH, fadeLeft, fadeRight) {
    if (fadeW <= 0) return;
    cr.save();
    cr.setOperator(Cairo.Operator.DEST_OUT);
    if (fadeRight) {
        const endX = width - padX;
        const startX = Math.max(padX, endX - fadeW);
        const grad = new Cairo.LinearGradient(startX, 0, endX, 0);
        grad.addColorStopRGBA(0, 0, 0, 0, 0);
        grad.addColorStopRGBA(0.65, 0, 0, 0, 0.55);
        grad.addColorStopRGBA(1, 0, 0, 0, 1);
        cr.setSource(grad);
        cr.rectangle(startX, topY - 2, width - startX + 2, pillH + 4);
        cr.fill();
    }
    if (fadeLeft) {
        const endX = padX;
        const startX = Math.min(width - padX, endX + fadeW);
        const grad = new Cairo.LinearGradient(startX, 0, endX, 0);
        grad.addColorStopRGBA(0, 0, 0, 0, 0);
        grad.addColorStopRGBA(0.65, 0, 0, 0, 0.55);
        grad.addColorStopRGBA(1, 0, 0, 0, 1);
        cr.setSource(grad);
        cr.rectangle(0, topY - 2, startX, pillH + 4);
        cr.fill();
    }
    cr.restore();
}

function drawVerticalOverlayPill(cr, x, cy, w, h, dir, isDark, hovered) {
    const topY = cy - h / 2;
    const r = w / 2;
    cr.save();
    pillPath(cr, x - 1, topY + 1.5, x + w + 1, topY + h + 2.5, r + 1);
    cr.setSourceRGBA(0, 0, 0, isDark ? 0.38 : 0.18);
    cr.fill();

    pillPath(cr, x + 0.5, topY + 0.5, x + w - 0.5, topY + h - 0.5, r);
    if (isDark)
        cr.setSourceRGBA(12 / 255, 16 / 255, 24 / 255, hovered ? 0.88 : 0.78);
    else
        cr.setSourceRGBA(1, 1, 1, hovered ? 0.94 : 0.84);
    cr.fillPreserve();
    if (isDark)
        cr.setSourceRGBA(1, 1, 1, hovered ? 0.48 : 0.34);
    else
        cr.setSourceRGBA(16 / 255, 24 / 255, 35 / 255, hovered ? 0.42 : 0.28);
    cr.setLineWidth(1.2);
    cr.stroke();

    const cx = x + w / 2;
    const s = 4.6;
    if (isDark)
        cr.setSourceRGBA(1, 1, 1, 0.96);
    else
        cr.setSourceRGBA(16 / 255, 24 / 255, 35 / 255, 0.92);
    cr.setLineWidth(1.9);
    cr.setLineCap(Cairo.LineCap.ROUND);
    cr.setLineJoin(Cairo.LineJoin.ROUND);
    cr.newPath();
    if (dir < 0) {
        cr.moveTo(cx + s * 0.45, cy - s);
        cr.lineTo(cx - s * 0.55, cy);
        cr.lineTo(cx + s * 0.45, cy + s);
    } else {
        cr.moveTo(cx - s * 0.45, cy - s);
        cr.lineTo(cx + s * 0.55, cy);
        cr.lineTo(cx - s * 0.45, cy + s);
    }
    cr.stroke();
    cr.restore();
}

/** Pure layout metrics for Rich and Gauge hourly pill strips (ported from
 *  extension/chart.js at f7f1e2f, blob 0f28ac039e0d2b96d3e2991c1536bc8c69f84483,
 *  with responsive stepper gutters so the GTK overlay steppers never cover
 *  pills at rest). */
export function hourlyPillsMetrics(width, count, mode, opts = {}) {
    const isRich = mode === 'rich-pills';
    const safeWidth = Math.max(0, Number(width) || 0);
    const safeCount = Math.max(0, Math.trunc(Number(count) || 0));
    const narrow = opts?.narrow !== undefined
        ? Boolean(opts.narrow)
        : (safeWidth > 0 && safeWidth <= 600);
    // GTK button.hour-nav renders at 24 px wide (22 min-width + 2 px border)
    // and 46 px narrow (44 min-width + 2 px border) inset 3 px from the edge.
    // Leaving a 5 px clear gutter puts Pill 0 at x = 32 (wide) / x = 54 (narrow).
    const navW = narrow ? 44 : 22;
    const padX = narrow ? 54 : 32;
    const availW = Math.max(1, safeWidth - padX * 2);
    const pillW = isRich ? 62 : 50;
    const gap = isRich ? 6.5 : 6;
    const pillH = isRich ? 164 : 142;
    const topY = 4;
    const navH = isRich ? 84 : 74;
    const totalW = safeCount > 0 ? safeCount * pillW + (safeCount - 1) * gap : 0;
    const maxScroll = Math.max(0, totalW - availW);
    const stepPx = 3 * (pillW + gap);
    const visibleCount = safeCount > 0
        ? Math.min(safeCount, Math.max(1, Math.floor((availW + gap) / (pillW + gap))))
        : 0;
    const contentHeight = topY + pillH + 6;
    return {
        padX, availW, pillW, gap, pillH, topY,
        navW, navH, totalW, maxScroll, stepPx,
        visibleCount, contentHeight, narrow,
    };
}

function expandSliceOpts(raw) {
    const slice = raw.slice;
    if (!slice || !Array.isArray(slice.time))
        return raw;

    const metric = raw.metric ?? 'temp';
    const units = raw.units ?? 'metric';
    const h12 = Boolean(raw.h12);
    const n = slice.time.length;
    const values = raw.values ?? (() => {
        if (metric === 'precip')
            return slice.precipProb.map(v => (v != null && Number.isFinite(v) ? v : null));
        if (metric === 'wind')
            return slice.wind.map(v => (v != null && Number.isFinite(v) ? v : null));
        return slice.temp.map(v => (v != null && Number.isFinite(v) ? v : null));
    })();

    const scenes = raw.scenes ?? slice.time.map((_, i) => {
        const code = slice.code?.[i] ?? null;
        return sceneFor(code, Boolean(slice.isDay?.[i])).scene;
    });
    const nights = raw.nights ?? slice.time.map((_, i) => !slice.isDay?.[i]);
    const iconIntensities = raw.iconIntensities ?? slice.time.map((_, i) => {
        const code = slice.code?.[i] ?? null;
        return code != null ? precipIntensity(code) : null;
    });
    const iconVariants = raw.iconVariants ?? slice.time.map((_, i) => {
        const code = slice.code?.[i] ?? null;
        return code != null ? variantForCode(code) : null;
    });

    const pillData = raw.pillData ?? {
        temps: slice.time.map((_, i) => fmtTemp(slice.temp?.[i], units)),
        precips: slice.time.map((_, i) => {
            const p = slice.precipProb?.[i];
            return p != null && Number.isFinite(p) ? Math.round(p) : null;
        }),
        winds: slice.time.map((_, i) => fmtWind(slice.wind?.[i], units)),
    };

    const fmtValue = raw.fmtValue ?? ((_i, v) => {
        if (v == null || !Number.isFinite(v)) return EM_DASH;
        if (metric === 'precip') return fmt(_('{n}%'), { n: Math.round(v) });
        if (metric === 'wind') {
            const spd = units === 'imperial' ? v * 0.621371 : v;
            return `${Math.round(spd)}`;
        }
        return fmtTemp(v, units);
    });
    const fmtValueUnit = raw.fmtValueUnit ?? (metric === 'wind'
        ? (_i, v) => (v == null || !Number.isFinite(v) ? '' : (units === 'imperial' ? _('mph') : _('km/h')))
        : null);
    const fmtHour = raw.fmtHour ?? (i => shortHourLabel(slice.time[i], h12));
    const accent = raw.accent ?? raw.seriesRgb?.[metric] ?? CHART_SERIES_RGB[metric] ?? CHART_SERIES_RGB.temp;
    const isToday = raw.isToday ?? (slice.dayIndex === 0);
    const nowIndex = raw.nowIndex ?? (isToday && n > 0
        ? clamp(Math.round((slice.nowFrac ?? 0) * (n - 1)), 0, n - 1)
        : -1);

    return {
        ...raw,
        metric,
        values,
        scenes,
        nights,
        iconIntensities,
        iconVariants,
        pillData,
        fmtValue,
        fmtValueUnit,
        fmtHour,
        accent,
        isToday,
        nowIndex,
        nowText: raw.nowText ?? _('Now'),
    };
}

function pillSurfacePalette(backdropStyle, isDark, isNow, accent) {
    if (backdropStyle === 'solid') {
        const solid = isDark ? SOLID_CANVAS.dark : SOLID_CANVAS.light;
        return {
            fillRgba: isNow ? solid.hourlyPillNow : solid.hourlyPill,
            borderRgba: solid.pillBorder,
            inkRgb: solid.hourlyPillInk.slice(0, 3),
            subAlpha: 1,
            iconDark: isDark,
            iconPale: isDark,
        };
    }
    if (backdropStyle === 'accent') {
        if (isDark) {
            return {
                fillRgba: isNow
                    ? [accent[0], accent[1], accent[2], 0.22]
                    : [1, 1, 1, 0.07],
                borderRgba: isNow
                    ? [accent[0], accent[1], accent[2], 0.45]
                    : [1, 1, 1, 0.14],
                inkRgb: HOURLY_PILL_INK.slice(0, 3),
                subAlpha: 0.85,
                iconDark: true,
                iconPale: true,
            };
        }
        return {
            fillRgba: isNow
                ? [accent[0], accent[1], accent[2], 0.16]
                : [0, 0, 0, 0.05],
            borderRgba: isNow
                ? [accent[0], accent[1], accent[2], 0.45]
                : [0, 0, 0, 0.12],
            inkRgb: SOLID_CANVAS.light.hourlyPillInk.slice(0, 3),
            subAlpha: 0.85,
            iconDark: false,
            iconPale: false,
        };
    }
    // Animated sky (Law 2): always-dark glass from app/src/tokens.js, full white
    // ink at weight 400 for sub-text so every pill clears WCAG AA 4.5:1 over
    // bright skies without emboss.
    return {
        fillRgba: isNow ? HOURLY_PILL_NOW : HOURLY_PILL,
        borderRgba: PILL_BORDER,
        inkRgb: HOURLY_PILL_INK.slice(0, 3),
        subAlpha: 1,
        iconDark: true,
        iconPale: true,
    };
}

/** Paint Rich or Gauge hourly pills.
 *  Accepts either `(cr, opts)` (extension contract) or `(cr, w, h, state)`. */
export function paintHourlyPills(cr, optsOrW, maybeH, maybeState) {
    const rawOpts = typeof optsOrW === 'number'
        ? { ...(maybeState ?? {}), w: optsOrW, h: maybeH }
        : (optsOrW ?? {});
    const opts = expandSliceOpts(rawOpts);
    const { w: width, values, fmtValue, fmtHour } = opts;
    const accent = opts.accent ?? CHART_SERIES_RGB[opts.metric ?? 'temp'] ?? CHART_SERIES_RGB.temp;
    const mode = opts.mode === 'rich-pills' ? 'rich-pills' : 'gauge-pills';
    const isRich = mode === 'rich-pills';
    const pillData = opts.pillData || null;
    const count = isRich && pillData && Array.isArray(pillData.temps)
        ? pillData.temps.length
        : (Array.isArray(values) ? values.length : 0);
    if (count < 1 || !Number.isFinite(width) || width < 4)
        return;

    const m = hourlyPillsMetrics(width, count, mode, { narrow: opts.narrow });
    const scrollPx = clamp(opts.scrollPx ?? 0, 0, m.maxScroll);
    const canScrollBack = scrollPx > 0.5;
    const canScrollFwd = scrollPx < m.maxScroll - 0.5;
    const isRtl = Boolean(opts.rtl);
    const fadeLeft = isRtl ? canScrollFwd : canScrollBack;
    const fadeRight = isRtl ? canScrollBack : canScrollFwd;
    const fadeW = Math.min(28, Math.max(0, m.availW / 4));
    const clipLeft = m.padX;
    const clipRight = width - m.padX;

    const baseFontSize = opts.fontSize ?? 8.5;
    const textScale = opts.textScale ?? 1;
    const textBold = Boolean(opts.textBold);
    const fontDescription = opts.fontDescription ?? null;
    const isDark = opts.dark !== false;
    const backdropStyle = opts.backdropStyle
        ?? (opts.pillGlass === false ? 'accent' : 'animated');
    const bgFn = opts.bgFn || null;
    const fmtUnit = opts.fmtValueUnit || null;

    const scenes = Array.isArray(opts.scenes) ? opts.scenes : null;
    const nights = Array.isArray(opts.nights) ? opts.nights : null;
    const intensities = Array.isArray(opts.iconIntensities) ? opts.iconIntensities : null;
    const variants = Array.isArray(opts.iconVariants) ? opts.iconVariants : null;

    const nowIndex = opts.nowIndex !== undefined
        ? opts.nowIndex
        : (opts.isToday ? 0 : -1);

    let minVal = 0;
    let maxVal = 100;
    if (!isRich && Array.isArray(values) && values.length) {
        if (opts.metric === 'precip') {
            minVal = 0;
            maxVal = 100;
        } else {
            const finite = values.filter(v => v != null && Number.isFinite(v));
            if (finite.length) {
                minVal = Math.min(...finite);
                maxVal = Math.max(...finite);
                if (maxVal - minVal < 1e-6) {
                    minVal -= 1;
                    maxVal += 1;
                } else {
                    const span = maxVal - minVal;
                    minVal -= span * 0.14;
                    maxVal += span * 0.05;
                }
            }
        }
    }

    const midY = m.topY + m.pillH / 2;
    const radius = 16;
    const pillsProbe = opts.pillsProbe || NOOP_OBSERVER;
    const visiblePills = [];

    cr.save();
    cr.pushGroup();
    pillPath(cr, clipLeft, m.topY, clipRight, m.topY + m.pillH, radius);
    cr.clip();

    for (let i = 0; i < count; i++) {
        const x = isRtl
            ? width - m.padX - m.pillW + scrollPx - i * (m.pillW + m.gap)
            : m.padX - scrollPx + i * (m.pillW + m.gap);
        if (x + m.pillW < clipLeft - 2 || x > clipRight + 2)
            continue;

        const cx = x + m.pillW / 2;
        const isNow = Boolean(opts.isToday) && i === nowIndex;
        const palette = pillSurfacePalette(backdropStyle, isDark, isNow, accent);
        const rawBg = bgFn ? bgFn(midY, cx) : null;
        const slabAlpha = palette.fillRgba[3];
        const compBg = rawBg
            ? rawBg.map((ch, k) => ch * (1 - slabAlpha) + palette.fillRgba[k] * slabAlpha)
            : null;
        const pillInk = palette.inkRgb;

        pillPath(cr, x + 0.5, m.topY + 0.5, x + m.pillW - 0.5, m.topY + m.pillH - 0.5, radius);
        cr.setSourceRGBA(...palette.fillRgba);
        cr.fill();

        const hourText = isNow && opts.nowText
            ? opts.nowText
            : (fmtHour ? fmtHour(i) : '');
        const hourWeight = isNow || textBold ? Pango.Weight.BOLD : Pango.Weight.MEDIUM;

        const scene = scenes && scenes[i] ? scenes[i] : 'cloud';
        const isNight = nights ? Boolean(nights[i]) : false;
        const intensity = intensities && intensities[i] !== null && intensities[i] !== undefined
            ? intensities[i] : (STRIP_PRECIP_INTENSITY[scene] ?? 0);
        const variant = variants ? (variants[i] ?? null) : null;
        const bgLum = compBg ? lumOf(compBg) : -1;
        const pale = backdropStyle === 'animated'
            ? true
            : (compBg
                ? tileGlyphPale(compBg, { selected: isNow, solidDark: Boolean(opts.solidDark) })
                : palette.iconPale);
        const iconDark = backdropStyle === 'animated'
            ? true
            : (compBg ? (pickInk(compBg) !== INK_DARK || pale) : palette.iconDark);

        if (!isRich) {
            // Two-chamber Gauge pill: upper icon chamber + lower proportional gauge
            const chamberTop = m.topY + 62;
            cr.setSourceRGBA(pillInk[0], pillInk[1], pillInk[2], 0.12);
            cr.setLineWidth(1);
            cr.moveTo(x + 6, chamberTop);
            cr.lineTo(x + m.pillW - 6, chamberTop);
            cr.stroke();

            const rawVal = values?.[i];
            const hasVal = rawVal != null && Number.isFinite(rawVal);
            const rawFrac = hasVal
                ? (rawVal - minVal) / Math.max(1e-6, maxVal - minVal)
                : 0;
            const frac = hasVal ? clamp(rawFrac, 0.08, 1) : 0.08;
            const barH = 22 + frac * 44;
            const inset = 3.5;
            const barTop = m.topY + m.pillH - inset - barH;
            const barBottom = m.topY + m.pillH - inset;
            visiblePills.push({ i, x, pillW: m.pillW, chamberTop, barTop, barH });

            if (hasVal) {
                pillPath(cr, x + inset, barTop, x + m.pillW - inset, barBottom, radius - 3);
                const barGrad = new Cairo.LinearGradient(0, barTop, 0, barBottom);
                barGrad.addColorStopRGBA(0, accent[0], accent[1], accent[2], isNow ? 0.56 : 0.42);
                barGrad.addColorStopRGBA(1, accent[0], accent[1], accent[2], isNow ? 0.20 : 0.14);
                cr.setSource(barGrad);
                cr.fillPreserve();
                cr.setSourceRGBA(accent[0], accent[1], accent[2], isNow ? 0.85 : 0.58);
                cr.setLineWidth(1.1);
                cr.stroke();
            }

            pillPath(cr, x + 0.5, m.topY + 0.5, x + m.pillW - 0.5, m.topY + m.pillH - 0.5, radius);
            cr.setSourceRGBA(...palette.borderRgba);
            cr.setLineWidth(isNow ? 1.3 : 1);
            cr.stroke();

            drawText(cr, hourText, cx, 0, {
                size: (baseFontSize + 0.3) * textScale,
                weight: hourWeight,
                rgba: [pillInk[0], pillInk[1], pillInk[2], 1],
                anchor: 'middle',
                vcenter: m.topY + 15,
                fontDescription,
            });

            const iconScale = 23 / 24;
            cr.save();
            cr.translate(cx - 12 * iconScale, m.topY + 41 - 12 * iconScale);
            cr.scale(iconScale, iconScale);
            paintWeather(cr, {
                scene, time: 4.1, phase: opts.phase ?? null,
                night: isNight, dark: iconDark,
                intensity, variant, staticPose: true,
                seed: Math.round((i + 1) * 37),
                groundLum: bgLum, pale,
            });
            cr.restore();

            const valText = fmtValue ? fmtValue(i, rawVal) : '';
            const unitText = fmtUnit ? (fmtUnit(i, rawVal) || '') : '';
            if (unitText) {
                drawText(cr, valText, cx, 0, {
                    size: (baseFontSize + 1.8) * textScale,
                    weight: Pango.Weight.BOLD,
                    rgba: [pillInk[0], pillInk[1], pillInk[2], 1],
                    anchor: 'middle',
                    vcenter: m.topY + m.pillH - 23,
                    fontDescription,
                });
                drawText(cr, unitText, cx, 0, {
                    size: (baseFontSize - 1.4) * textScale,
                    weight: Pango.Weight.NORMAL,
                    rgba: [pillInk[0], pillInk[1], pillInk[2], palette.subAlpha],
                    anchor: 'middle',
                    vcenter: m.topY + m.pillH - 10,
                    fontDescription,
                });
            } else {
                drawText(cr, valText, cx, 0, {
                    size: (baseFontSize + 2.2) * textScale,
                    weight: Pango.Weight.BOLD,
                    rgba: [pillInk[0], pillInk[1], pillInk[2], 1],
                    anchor: 'middle',
                    vcenter: m.topY + m.pillH - 17,
                    fontDescription,
                });
            }
        } else {
            // All-in-One Rich pill: Time + Icon + Temp + Precip% + Wind
            visiblePills.push({ i, x, pillW: m.pillW });
            pillPath(cr, x + 0.5, m.topY + 0.5, x + m.pillW - 0.5, m.topY + m.pillH - 0.5, radius);
            cr.setSourceRGBA(...palette.borderRgba);
            cr.setLineWidth(isNow ? 1.3 : 1);
            cr.stroke();

            drawText(cr, hourText, cx, 0, {
                size: (baseFontSize + 0.4) * textScale,
                weight: hourWeight,
                rgba: [pillInk[0], pillInk[1], pillInk[2], 1],
                anchor: 'middle',
                vcenter: m.topY + 16,
                fontDescription,
            });

            const iconScale = 25 / 24;
            cr.save();
            cr.translate(cx - 12 * iconScale, m.topY + 48 - 12 * iconScale);
            cr.scale(iconScale, iconScale);
            paintWeather(cr, {
                scene, time: 4.1, phase: opts.phase ?? null,
                night: isNight, dark: iconDark,
                intensity, variant, staticPose: true,
                seed: Math.round((i + 1) * 37),
                groundLum: bgLum, pale,
            });
            cr.restore();

            const tempStr = pillData && pillData.temps ? (pillData.temps[i] ?? EM_DASH) : EM_DASH;
            drawText(cr, tempStr, cx, 0, {
                size: (baseFontSize + 3.4) * textScale,
                weight: Pango.Weight.BOLD,
                rgba: [pillInk[0], pillInk[1], pillInk[2], 1],
                anchor: 'middle',
                vcenter: m.topY + 84,
                fontDescription,
            });

            cr.setSourceRGBA(pillInk[0], pillInk[1], pillInk[2], 0.14);
            cr.setLineWidth(1);
            cr.moveTo(x + 9, m.topY + 104);
            cr.lineTo(x + m.pillW - 9, m.topY + 104);
            cr.stroke();

            const precipVal = pillData && pillData.precips ? pillData.precips[i] : null;
            const hasPrecip = precipVal != null && Number.isFinite(precipVal);
            const precipStr = hasPrecip ? fmt(_('{n}%'), { n: Math.round(precipVal) }) : EM_DASH;
            const wet = hasPrecip && precipVal >= 20;
            const pSize = (baseFontSize - 0.6) * textScale;
            const pWeight = wet || textBold ? Pango.Weight.BOLD : Pango.Weight.NORMAL;
            const darkInkMode = pillInk[0] < 0.2 && pillInk[1] < 0.2 && pillInk[2] < 0.3;
            const pColor = wet
                ? (darkInkMode ? [0.08, 0.42, 0.82, 0.98] : [0.58, 0.86, 1.0, 1])
                : [pillInk[0], pillInk[1], pillInk[2], palette.subAlpha];
            const [pW] = textPx(cr, precipStr, pSize, false, pWeight, fontDescription);
            const dropR = 2.8;
            const totalPW = dropR * 2 + 4 + pW;
            const startPX = cx - totalPW / 2;
            drawDroplet(cr, startPX + dropR, m.topY + 121, dropR, pColor);
            drawText(cr, precipStr, startPX + dropR * 2 + 4, 0, {
                size: pSize,
                weight: pWeight,
                rgba: pColor,
                anchor: 'start',
                vcenter: m.topY + 121,
                fontDescription,
            });

            const windStr = pillData && pillData.winds ? (pillData.winds[i] ?? EM_DASH) : EM_DASH;
            drawText(cr, windStr, cx, 0, {
                size: (baseFontSize - 1.1) * textScale,
                weight: textBold ? Pango.Weight.MEDIUM : Pango.Weight.NORMAL,
                rgba: [pillInk[0], pillInk[1], pillInk[2], palette.subAlpha],
                anchor: 'middle',
                vcenter: m.topY + 144,
                fontDescription,
            });
        }
    }

    applyPillEdgeFade(cr, width, m.padX, fadeW, m.topY, m.pillH, fadeLeft, fadeRight);
    cr.popGroupToSource();
    cr.paint();
    cr.restore();

    if (opts.drawNavOverlays !== false) {
        const navDark = backdropStyle === 'animated' ? true : isDark;
        if (canScrollBack) {
            const backX = isRtl ? width - m.navW - 3 : 3;
            const backDir = isRtl ? 1 : -1;
            drawVerticalOverlayPill(cr, backX, midY, m.navW, m.navH, backDir, navDark,
                opts.hoverNav === 'prev');
        }
        if (canScrollFwd) {
            const fwdX = isRtl ? 3 : width - m.navW - 3;
            const fwdDir = isRtl ? -1 : 1;
            drawVerticalOverlayPill(cr, fwdX, midY, m.navW, m.navH, fwdDir, navDark,
                opts.hoverNav === 'next');
        }
    }
    pillsProbe({
        mode, scrollPx, canScrollBack, canScrollFwd, visiblePills,
        padX: m.padX, clipLeft, clipRight, fadeW, fadeLeft, fadeRight,
    });
}
