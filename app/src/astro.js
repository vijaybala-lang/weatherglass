// astro.js — Daylight solar arc and phase-accurate Moon detail tiles
// (design-doc.md §§4.5, 4.10; proposed-components.json solar-arc-tile &
// moon-phase-tile). Colours come from tokens.js; Moon painting reuses the
// byte-synced moon.js clone without forking.

import Gtk from 'gi://Gtk?version=4.0';
import Cairo from 'gi://cairo?version=1.0';
import PangoCairo from 'gi://PangoCairo?version=1.0';
import { paintMoon } from './moon.js';
import {
    ARC_DONE, ARC_REST, ARC_HORIZON, READOUT_DIM, SOLID_CANVAS,
} from './tokens.js';
import { fontDescriptionFor } from './fontname.js';
import { naiveMs } from './timezone.js';
import { fmtDuration, fmtLocalIso } from './format.js';
import { _, fmt } from './i18n.js';

const EM_DASH = '—';
const MOON_SIZE = 32;
const ARC_SEGMENTS = 48;

/**
 * Pure model for the Daylight detail tile and solar progress arc (design-doc.md §4.5).
 * Always yields one of the four defined Daylight value strings — can never produce "· –".
 *
 * @param {object|null} day Canonical daily row ({ sunrise, sunset, sunSource, daylightSec })
 * @param {string|null} cityNowIso City-local naive ISO 'YYYY-MM-DDTHH:mm'
 * @param {boolean} isToday Whether the selected day is today
 * @param {{ h12?: boolean }} [opts]
 * @returns {{
 *   state: 'today'|'future'|'polar-day'|'polar-night'|'missing',
 *   sunSource: 'provider'|'almanac'|'polar-day'|'polar-night',
 *   progress: number|null,
 *   showSunDot: boolean,
 *   sunriseLabel: string,
 *   sunsetLabel: string,
 *   valueText: string,
 *   a11yText: string,
 * }}
 */
export function solarArcModel(day, cityNowIso, isToday, { h12 = false } = {}) {
    const src = day?.sunSource;

    if (src === 'polar-day') {
        const text = _('Sun stays up all day');
        return {
            state: 'polar-day',
            sunSource: 'polar-day',
            progress: 1,
            showSunDot: false,
            sunriseLabel: '',
            sunsetLabel: '',
            valueText: text,
            a11yText: text,
        };
    }

    if (src === 'polar-night') {
        const text = _('Sun stays below the horizon');
        return {
            state: 'polar-night',
            sunSource: 'polar-night',
            progress: 0,
            showSunDot: false,
            sunriseLabel: '',
            sunsetLabel: '',
            valueText: text,
            a11yText: text,
        };
    }

    const riseMs = day?.sunrise ? naiveMs(day.sunrise) : NaN;
    const setMs = day?.sunset ? naiveMs(day.sunset) : NaN;
    const sunriseLabel = day?.sunrise ? fmtLocalIso(day.sunrise, h12) : EM_DASH;
    const sunsetLabel = day?.sunset ? fmtLocalIso(day.sunset, h12) : EM_DASH;

    const validTimes = Number.isFinite(riseMs)
        && Number.isFinite(setMs)
        && setMs > riseMs
        && sunriseLabel !== EM_DASH
        && sunsetLabel !== EM_DASH;

    if (!validTimes) {
        return {
            state: 'missing',
            sunSource: src === 'provider' ? 'provider' : 'almanac',
            progress: null,
            showSunDot: false,
            sunriseLabel: '',
            sunsetLabel: '',
            valueText: EM_DASH,
            a11yText: _('Daylight times unavailable'),
        };
    }

    const durSec = typeof day.daylightSec === 'number' && Number.isFinite(day.daylightSec)
        && day.daylightSec >= 0
        ? day.daylightSec
        : Math.round((setMs - riseMs) / 1000);
    const duration = fmtDuration(durSec);
    const valueText = fmt(_('{duration} · {sunrise}–{sunset}'), {
        duration,
        sunrise: sunriseLabel,
        sunset: sunsetLabel,
    });
    const sunSource = src === 'provider' ? 'provider' : 'almanac';

    if (!isToday) {
        return {
            state: 'future',
            sunSource,
            progress: null,
            showSunDot: false,
            sunriseLabel,
            sunsetLabel,
            valueText,
            a11yText: fmt(_('Daylight from {sunrise} to {sunset}'), {
                sunrise: sunriseLabel,
                sunset: sunsetLabel,
            }),
        };
    }

    const nowMs = cityNowIso ? naiveMs(cityNowIso) : NaN;
    const hasNow = Number.isFinite(nowMs);
    const progress = hasNow
        ? Math.max(0, Math.min(1, (nowMs - riseMs) / (setMs - riseMs)))
        : null;
    const showSunDot = Boolean(hasNow && nowMs >= riseMs && nowMs <= setMs);

    let a11yText;
    if (!hasNow) {
        a11yText = fmt(_('Daylight from {sunrise} to {sunset}'), {
            sunrise: sunriseLabel,
            sunset: sunsetLabel,
        });
    } else if (nowMs < riseMs) {
        a11yText = fmt(_('Before sunrise at {sunrise}'), { sunrise: sunriseLabel });
    } else if (nowMs > setMs) {
        a11yText = fmt(_('After sunset at {sunset}'), { sunset: sunsetLabel });
    } else {
        a11yText = fmt(_("Sun is {pct} percent through today's daylight"), {
            pct: Math.round(progress * 100),
        });
    }

    return {
        state: 'today',
        sunSource,
        progress,
        showSunDot,
        sunriseLabel,
        sunsetLabel,
        valueText,
        a11yText,
    };
}

/** Pure Cairo renderer for the solar daylight arc (headless-testable in T0). */
export function paintSolarArc(cr, w, h, model, {
    mode = 'animated', dark = true, fontDescription = null,
} = {}) {
    if (w <= 4 || h <= 4) return;

    const lightCard = (mode === 'solid' || mode === 'accent') && !dark;
    const restCol = lightCard ? SOLID_CANVAS.light.arcRest : ARC_REST;
    const horizonCol = lightCard ? SOLID_CANVAS.light.arcHorizon : ARC_HORIZON;
    const labelCol = lightCard ? SOLID_CANVAS.light.readoutDim : READOUT_DIM;
    const doneCol = ARC_DONE;

    const hasLabels = Boolean(model?.sunriseLabel || model?.sunsetLabel);
    const bottomPad = hasLabels ? 15 : 6;
    const topPad = 9;
    const yH = Math.max(topPad + 8, h - bottomPad);
    const padX = Math.min(14, Math.max(8, w * 0.06));
    const cx = w / 2;
    const rx = Math.max(8, cx - padX);
    const ry = Math.max(8, yH - topPad);

    const pt = t => [
        cx - rx * Math.cos(t * Math.PI),
        yH - ry * Math.sin(t * Math.PI),
    ];

    const traceArc = (t0, t1) => {
        const steps = Math.max(2, Math.ceil((t1 - t0) * ARC_SEGMENTS));
        const [sx, sy] = pt(t0);
        cr.newPath();
        cr.moveTo(sx, sy);
        for (let i = 1; i <= steps; i++) {
            const t = t0 + ((t1 - t0) * i) / steps;
            const [px, py] = pt(t);
            cr.lineTo(px, py);
        }
    };

    // Horizon line
    cr.save();
    cr.setSourceRGBA(...horizonCol);
    cr.setLineWidth(1);
    cr.moveTo(2, yH + 0.5);
    cr.lineTo(w - 2, yH + 0.5);
    cr.stroke();
    cr.restore();

    const state = model?.state ?? 'missing';

    // Base dashed arc (skipped for polar-day which paints a full solid arc)
    if (state !== 'polar-day') {
        cr.save();
        cr.setSourceRGBA(...restCol);
        cr.setLineWidth(1.5);
        cr.setDash([3, 4], 0);
        traceArc(0, 1);
        cr.stroke();
        cr.restore();
    }

    // Solid progress arc
    if (state === 'polar-day') {
        cr.save();
        cr.setSourceRGBA(...doneCol);
        cr.setLineWidth(2.5);
        cr.setLineCap(Cairo.LineCap.ROUND);
        traceArc(0, 1);
        cr.stroke();
        cr.restore();
    } else if (state === 'today' && typeof model.progress === 'number' && model.progress > 0) {
        cr.save();
        cr.setSourceRGBA(...doneCol);
        cr.setLineWidth(2.5);
        cr.setLineCap(Cairo.LineCap.ROUND);
        traceArc(0, Math.min(1, model.progress));
        cr.stroke();
        cr.restore();
    }

    // Live sun dot (Today while above horizon)
    if (model?.showSunDot && typeof model.progress === 'number') {
        const [sx, sy] = pt(Math.max(0, Math.min(1, model.progress)));
        cr.save();
        cr.setSourceRGBA(doneCol[0], doneCol[1], doneCol[2], 0.28);
        cr.arc(sx, sy, 7.5, 0, Math.PI * 2);
        cr.fill();
        cr.setSourceRGBA(...doneCol);
        cr.arc(sx, sy, 4, 0, Math.PI * 2);
        cr.fill();
        cr.restore();
    }

    // Sunrise / sunset end labels (omitted on polar & missing states)
    if (hasLabels) {
        cr.save();
        cr.setSourceRGBA(...labelCol);
        const desc = fontDescriptionFor(fontDescription, 7.5);
        const showLabel = (text, alignEnd) => {
            const layout = PangoCairo.create_layout(cr);
            layout.set_font_description(desc);
            layout.set_text(String(text), -1);
            const [pixelWidth, pixelHeight] = layout.get_pixel_size();
            const x = alignEnd ? Math.max(2, w - 2 - pixelWidth) : 2;
            const y = Math.max(yH + 1, h - pixelHeight);
            cr.moveTo(x, y);
            (PangoCairo.showLayout ?? PangoCairo.show_layout)(cr, layout);
        };
        if (model.sunriseLabel)
            showLabel(model.sunriseLabel, false);
        if (model.sunsetLabel)
            showLabel(model.sunsetLabel, true);
        cr.restore();
    }
}

/** Pure Cairo renderer for the 32 px Moon phase glyph via the cloned moon.js. */
export function paintMoonGraphic(cr, w, h, phase, { mode = 'animated', dark = true } = {}) {
    if (w <= 2 || h <= 2) return;
    const side = Math.min(w, h);
    const radius = Math.max(4, side / 2 - 2);
    const p = Number.isFinite(phase) ? phase : 0.5;
    const lightCard = (mode === 'solid' || mode === 'accent') && !dark;

    if (lightCard) {
        paintMoon(cr, w / 2, h / 2, radius, p, 'icon', {
            ghost: [16 / 255, 24 / 255, 35 / 255, 0.16],
            face: [0.22, 0.27, 0.36],
            outline: [16 / 255, 24 / 255, 35 / 255, 0.35],
        });
    } else {
        paintMoon(cr, w / 2, h / 2, radius, p, 'sky', {
            ghost: [0.72, 0.74, 0.86, 0.22],
        });
    }
}

/** Build the Daylight detail stat-tile containing the Cairo solar progress arc. */
export function makeSolarArcTile() {
    let currentModel = solarArcModel(null, null, false);
    let currentTheme = { mode: 'animated', dark: true };

    const titleLbl = new Gtk.Label({
        label: _('Daylight · sun'),
        xalign: 0,
        css_classes: ['stat-title'],
    });
    const valueLbl = new Gtk.Label({
        label: EM_DASH,
        xalign: 0,
        wrap: true,
        css_classes: ['stat-value'],
    });
    const area = new Gtk.DrawingArea({
        hexpand: true,
        margin_top: 4,
        css_classes: ['solar-arc'],
        accessible_role: Gtk.AccessibleRole.IMG,
    });
    area.set_can_target(false);
    area.set_content_width(96);
    area.set_content_height(52);
    area.set_draw_func((_w, cr, w, h) => {
        paintSolarArc(cr, w, h, currentModel, currentTheme);
    });

    const box = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 2,
        css_classes: ['card', 'stat-tile', 'astro-row'],
    });
    box.append(titleLbl);
    box.append(valueLbl);
    box.append(area);

    const update = (model, themeOpts = null) => {
        if (model) currentModel = model;
        if (themeOpts) currentTheme = { ...currentTheme, ...themeOpts };
        valueLbl.label = currentModel.valueText;
        area.update_property([Gtk.AccessibleProperty.LABEL], [currentModel.a11yText]);
        area.queue_draw();
    };

    return {
        box,
        titleLbl,
        valueLbl,
        area,
        update,
        getModel: () => currentModel,
    };
}

/** Build the Moon detail stat-tile with a 32 px phase-accurate glyph via moon.js. */
export function makeMoonTile() {
    let currentPhase = 0.5;
    let currentTheme = { mode: 'animated', dark: true };
    let currentA11y = _('Moon phase');

    const titleLbl = new Gtk.Label({
        label: _('Moon'),
        xalign: 0,
        css_classes: ['stat-title'],
    });
    const valueLbl = new Gtk.Label({
        label: EM_DASH,
        xalign: 0,
        wrap: true,
        css_classes: ['stat-value'],
    });
    const subLbl = new Gtk.Label({
        label: '',
        xalign: 0,
        wrap: true,
        css_classes: ['stat-sub'],
    });

    const textCol = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 2,
        hexpand: true,
        valign: Gtk.Align.CENTER,
    });
    textCol.append(titleLbl);
    textCol.append(valueLbl);
    textCol.append(subLbl);

    const area = new Gtk.DrawingArea({
        halign: Gtk.Align.END,
        valign: Gtk.Align.CENTER,
        css_classes: ['moon-glyph'],
        accessible_role: Gtk.AccessibleRole.IMG,
    });
    area.set_can_target(false);
    area.set_size_request(MOON_SIZE, MOON_SIZE);
    area.set_content_width(MOON_SIZE);
    area.set_content_height(MOON_SIZE);
    area.set_draw_func((_w, cr, w, h) => {
        paintMoonGraphic(cr, w, h, currentPhase, currentTheme);
    });

    const box = new Gtk.Box({
        orientation: Gtk.Orientation.HORIZONTAL,
        spacing: 10,
        css_classes: ['card', 'stat-tile', 'moon-tile'],
    });
    box.append(textCol);
    box.append(area);

    const update = (mp, themeOpts = null) => {
        if (themeOpts) currentTheme = { ...currentTheme, ...themeOpts };
        if (mp) {
            currentPhase = Number.isFinite(mp.phase) ? mp.phase : 0.5;
            const pct = Number.isFinite(mp.illum) ? Math.round(mp.illum * 100) : null;
            valueLbl.label = mp.name || EM_DASH;
            subLbl.label = pct !== null ? fmt(_('{pct}% illuminated'), { pct }) : EM_DASH;
            currentA11y = mp.name && pct !== null
                ? fmt(_('{phase}, {pct} percent illuminated'), { phase: mp.name, pct })
                : _('Moon phase');
            area.update_property([Gtk.AccessibleProperty.LABEL], [currentA11y]);
        }
        area.queue_draw();
    };

    return {
        box,
        titleLbl,
        valueLbl,
        subLbl,
        area,
        update,
        getA11yLabel: () => currentA11y,
    };
}
