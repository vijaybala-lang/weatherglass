// hourlyzone.js — HourlyZone widget (design-doc.md §4.10, AC-5, AC-11).
// Owns metric tabs, day summary, HourlyChart (line chart + crosshair + morph),
// and Rich/Gauge hourly pills with scroll steppers. Reads units, config, layout,
// and desktop env at construction and reacts to live bus updates.

import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import Adw from 'gi://Adw?version=1';
import {
    uiMotionEnabled, addFrameSubscriber, removeFrameSubscriber,
} from './glyph.js';
import { HourlyChart, CHART_SERIES, ease } from './chart.js';
import { paintHourlyPills, hourlyPillsMetrics } from './hourly-pills.js';
import { resolveCanvasFont } from './fontname.js';
import { _, N_ } from './i18n.js';

const METRIC_META = [
    { key: 'temp', label: N_('Temperature') },
    { key: 'precip', label: N_('Precipitation') },
    { key: 'wind', label: N_('Wind') },
];

const VALID_VIEWS = new Set(['chart', 'rich-pills', 'gauge-pills']);
const PILL_SCROLL_DURATION_MS = 220;

function emphasisParams(mode) {
    switch (mode) {
    case 'bold': return { textScale: 1, textBold: true };
    case 'large': return { textScale: 1.15, textBold: false };
    case 'both': return { textScale: 1.15, textBold: true };
    default: return { textScale: 1, textBold: false };
    }
}

export const HourlyZone = GObject.registerClass({
    gTypeName: 'WHourlyZone',
    Properties: {
        'cursor-hour': GObject.ParamSpec.int(
            'cursor-hour', 'Cursor Hour', 'Active hourly inspection index',
            GObject.ParamFlags.READWRITE,
            -1, 1024, -1),
        'metric': GObject.ParamSpec.string(
            'metric', 'Metric', 'Active chart metric key',
            GObject.ParamFlags.READWRITE,
            'temp'),
    },
}, class HourlyZone extends Gtk.Box {
    #bus;
    #segBox;
    #metricBtns = new Map();
    #daySummary;
    #chart;
    #pillsOverlay;
    #pillsArea;
    #prevBtn;
    #nextBtn;
    #slice = null;
    #dayIndex = 0;
    #meta = null;
    #metric = 'temp';
    #dark = false;
    #units = 'metric';
    #h12 = false;
    #backdropStyle = 'animated';
    #conditionStrip = 'icons';
    #textEmphasis = 'normal';
    #fontName = '';
    #fontDescription = null;
    #narrow = false;
    #view = 'chart';
    #fgRgb = null;
    #seriesRgb = null;
    #groundLum = null;
    #scrollPx = 0;
    #pillsWidth = 0;
    #lastPillsLayout = null;
    #dragScrollStart = 0;
    #scrollAnim = null;
    #scrollSubId = 0;
    #unsubs = [];
    #disposed = false;

    constructor(bus) {
        super({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 4,
            margin_top: 14,
            css_classes: ['chart-zone'],
        });
        this.#bus = bus;

        this.#segBox = new Adw.WrapBox({
            css_classes: ['metric-tabs'],
            child_spacing: 8,
            line_spacing: 4,
            align: 0.5,
            halign: Gtk.Align.CENTER,
        });
        let prevBtn = null;
        for (let i = 0; i < METRIC_META.length; i++) {
            const { key, label } = METRIC_META[i];
            const translated = _(label);
            const btn = new Gtk.ToggleButton({
                label: translated,
                tooltip_text: translated,
                css_classes: ['metric-tab'],
            });
            if (i === 0) btn.set_active(true);
            else btn.set_group(prevBtn);
            prevBtn = btn;
            btn.connect('toggled', () => {
                if (!btn.active) return;
                this.metric = key;
            });
            this.#metricBtns.set(key, btn);
            this.#segBox.append(btn);
        }
        this.append(this.#segBox);

        this.#daySummary = new Gtk.Label({
            label: '',
            wrap: true,
            justify: Gtk.Justification.CENTER,
            css_classes: ['day-summary'],
        });
        this.append(this.#daySummary);

        this.#chart = new HourlyChart({
            motionEnabled: () => uiMotionEnabled(this.#bus),
        });
        this.#chart.connect('notify::cursor-hour', () => {
            this.notify('cursor-hour');
        });
        this.append(this.#chart);

        this.#buildPillsView();
        this.append(this.#pillsOverlay);

        // Read config, layout, and desktop environment at construction so
        // imperial-boot, hourlyView, conditionStrip, emphasis, and system font
        // apply on the very first paint.
        this.#applyInitialState();
        this.#installChartActions();

        if (bus?.on) {
            this.#unsubs.push(
                bus.on('units-changed', units => { if (!this.#disposed) this.#setUnits(units); }),
                bus.on('env-changed', env => { if (!this.#disposed) this.#applyEnv(env); }),
                bus.on('locale-props', p => { if (!this.#disposed) this.#setH12(Boolean(p?.h12)); }),
                bus.on('layout-changed', layout => { if (!this.#disposed) this.#applyLayout(layout); }),
                bus.on('config-changed', key => { if (!this.#disposed) this.#onConfigChanged(key); }),
            );
        }

        this.connect('unmap', () => this.#stopScrollAnim());
    }

    dispose() {
        if (this.#disposed) return;
        this.#disposed = true;
        this.#stopScrollAnim();
        for (const off of this.#unsubs.splice(0))
            off();
    }

    #buildPillsView() {
        this.#pillsOverlay = new Gtk.Overlay({
            css_classes: ['hourly-pills'],
            focusable: true,
            hexpand: true,
            visible: false,
        });
        this.#pillsOverlay.update_property(
            [Gtk.AccessibleProperty.LABEL],
            [_('Hourly forecast')]);

        this.#pillsArea = new Gtk.DrawingArea({
            can_target: false,
            hexpand: true,
            vexpand: false,
        });
        this.#pillsArea.set_content_width(0);
        this.#pillsArea.set_content_height(hourlyPillsMetrics(390, 24, 'rich-pills').contentHeight);
        this.#pillsArea.set_draw_func((_area, cr, w, h) => {
            if (!this.#slice?.time?.length) return;
            const { textScale, textBold } = emphasisParams(this.#textEmphasis);
            paintHourlyPills(cr, w, h, {
                slice: this.#slice,
                mode: this.#view === 'rich-pills' ? 'rich-pills' : 'gauge-pills',
                metric: this.#metric,
                units: this.#units,
                h12: this.#h12,
                dark: this.#dark,
                backdropStyle: this.#backdropStyle,
                rtl: this.#isRtl(),
                scrollPx: this.#scrollPx,
                fontDescription: this.#fontDescription,
                textScale,
                textBold,
                fgRgb: this.#fgRgb,
                seriesRgb: this.#seriesRgb,
                narrow: this.#narrow,
                drawNavOverlays: false,
                pillsProbe: info => { this.#lastPillsLayout = info; },
            });
        });
        this.#pillsArea.connect('resize', (_area, width) => {
            if (width > 0 && width !== this.#pillsWidth) {
                this.#pillsWidth = width;
                this.#clampAndSyncPillsNav();
            }
        });
        this.#pillsOverlay.set_child(this.#pillsArea);

        this.#prevBtn = new Gtk.Button({
            icon_name: 'go-previous-symbolic',
            css_classes: ['hour-nav'],
            halign: Gtk.Align.START,
            valign: Gtk.Align.CENTER,
            margin_start: 2,
            tooltip_text: _('Earlier hours'),
            sensitive: false,
        });
        this.#prevBtn.update_property([Gtk.AccessibleProperty.LABEL], [_('Earlier hours')]);
        this.#prevBtn.connect('clicked', () => this.#stepPills(-1));
        this.#pillsOverlay.add_overlay(this.#prevBtn);
        this.#pillsOverlay.set_measure_overlay(this.#prevBtn, false);

        this.#nextBtn = new Gtk.Button({
            icon_name: 'go-next-symbolic',
            css_classes: ['hour-nav'],
            halign: Gtk.Align.END,
            valign: Gtk.Align.CENTER,
            margin_end: 2,
            tooltip_text: _('Later hours'),
            sensitive: false,
        });
        this.#nextBtn.update_property([Gtk.AccessibleProperty.LABEL], [_('Later hours')]);
        this.#nextBtn.connect('clicked', () => this.#stepPills(1));
        this.#pillsOverlay.add_overlay(this.#nextBtn);
        this.#pillsOverlay.set_measure_overlay(this.#nextBtn, false);

        const scrollCtrl = new Gtk.EventControllerScroll({
            flags: Gtk.EventControllerScrollFlags.BOTH_AXES,
        });
        scrollCtrl.connect('scroll', (_c, dx, dy) => {
            if (this.#view === 'chart') return false;
            const raw = Math.abs(dx) > 1e-4 ? dx : dy;
            if (Math.abs(raw) < 1e-4) return false;
            const dir = this.#isRtl() ? -1 : 1;
            const prev = this.#scrollPx;
            this.#setScrollPx(this.#scrollPx + raw * 48 * dir, { animate: false });
            return Math.abs(this.#scrollPx - prev) > 0.5;
        });
        this.#pillsOverlay.add_controller(scrollCtrl);

        const drag = new Gtk.GestureDrag();
        drag.connect('drag-begin', () => {
            this.#stopScrollAnim();
            this.#dragScrollStart = this.#scrollPx;
        });
        drag.connect('drag-update', (_g, offsetX) => {
            if (this.#view === 'chart') return;
            const dir = this.#isRtl() ? 1 : -1;
            this.#setScrollPx(this.#dragScrollStart + offsetX * dir, { animate: false });
        });
        this.#pillsOverlay.add_controller(drag);

        this.#pillsOverlay.connect('direction-changed', () => {
            if (this.#view !== 'chart') this.#pillsArea.queue_draw();
        });
    }

    #applyInitialState() {
        const cfg = this.#bus?.config;
        this.#setUnits(cfg?.units ?? 'metric');
        this.#setBackdropStyle(cfg?.backdropStyle ?? 'animated');
        this.#setConditionStrip(cfg?.conditionStrip ?? 'icons');
        this.#setTextEmphasis(cfg?.textEmphasis ?? 'normal');
        this.#applyEnv(this.#bus?.env ?? {
            h12: Boolean(this.#bus?.locale?.h12),
            fontName: '',
            systemAnimations: true,
        });
        this.#applyLayout(this.#bus?.layout ?? null);
        this.#setView(cfg?.hourlyView ?? 'chart');
    }

    #onConfigChanged(key) {
        const cfg = this.#bus?.config;
        if (!cfg) return;
        switch (key) {
        case 'units':
            this.#setUnits(cfg.units);
            break;
        case 'hourlyView':
            this.#setView(cfg.hourlyView);
            break;
        case 'conditionStrip':
            this.#setConditionStrip(cfg.conditionStrip);
            break;
        case 'textEmphasis':
            this.#setTextEmphasis(cfg.textEmphasis);
            break;
        case 'backdropStyle':
            this.#setBackdropStyle(cfg.backdropStyle);
            break;
        case 'animateIcons':
        case 'animate':
            this.#syncMotion();
            break;
        default:
            break;
        }
    }

    #applyEnv(env) {
        if (!env) return;
        this.#setH12(Boolean(env.h12));
        this.#setFontName(env.fontName ?? '');
        this.#syncMotion();
    }

    #applyLayout(layout) {
        const narrow = layout?.tier === 'narrow' || Boolean(layout?.collapsed);
        if (narrow === this.#narrow) return;
        this.#narrow = narrow;
        this.#chart.narrow = narrow;
        if (this.#view !== 'chart') {
            this.#clampAndSyncPillsNav();
            this.#pillsArea.queue_draw();
        }
    }

    #syncMotion() {
        this.#chart.setMotionEnabled(() => uiMotionEnabled(this.#bus));
        if (!uiMotionEnabled(this.#bus) && this.#scrollAnim) {
            const target = this.#scrollAnim.to;
            this.#stopScrollAnim();
            this.#scrollPx = target;
            this.#clampAndSyncPillsNav();
            this.#pillsArea.queue_draw();
        }
    }

    #setUnits(units) {
        const next = units === 'imperial' ? 'imperial' : 'metric';
        if (next === this.#units && this.#chart.units === next) return;
        this.#units = next;
        this.#chart.units = next;
        if (this.#view !== 'chart') this.#pillsArea.queue_draw();
    }

    #setH12(h12) {
        const next = Boolean(h12);
        if (next === this.#h12 && this.#chart.h12 === next) return;
        this.#h12 = next;
        this.#chart.h12 = next;
        if (this.#view !== 'chart') this.#pillsArea.queue_draw();
    }

    #setFontName(fontName) {
        const next = typeof fontName === 'string' ? fontName : '';
        if (next === this.#fontName && this.#fontDescription) return;
        this.#fontName = next;
        const { description } = resolveCanvasFont(next);
        this.#fontDescription = description;
        this.#chart.setFontDescription(description);
        if (this.#view !== 'chart') this.#pillsArea.queue_draw();
    }

    #setBackdropStyle(style) {
        const next = style === 'solid' || style === 'accent' ? style : 'animated';
        if (next === this.#backdropStyle && this.#chart.backdropStyle === next) return;
        this.#backdropStyle = next;
        this.#chart.backdropStyle = next;
        if (this.#view !== 'chart') this.#pillsArea.queue_draw();
    }

    #setConditionStrip(strip) {
        const next = strip === 'pills' || strip === 'off' ? strip : 'icons';
        if (next === this.#conditionStrip && this.#chart.conditionStrip === next) return;
        this.#conditionStrip = next;
        this.#chart.conditionStrip = next;
    }

    #setTextEmphasis(emphasis) {
        const next = (emphasis === 'bold' || emphasis === 'large' || emphasis === 'both')
            ? emphasis : 'normal';
        if (next === this.#textEmphasis) return;
        this.#textEmphasis = next;
        this.#chart.setTextEmphasis(emphasisParams(next));
        if (this.#view !== 'chart') this.#pillsArea.queue_draw();
    }

    #setView(view) {
        const next = VALID_VIEWS.has(view) ? view : 'chart';
        this.#view = next;
        const isChart = next === 'chart';
        const isRich = next === 'rich-pills';
        this.#segBox.set_visible(!isRich);
        this.#chart.set_visible(isChart);
        this.#pillsOverlay.set_visible(!isChart);
        if (!isChart) {
            const m = this.#pillsMetrics();
            this.#pillsArea.set_content_height(m.contentHeight);
            this.#stopScrollAnim();
            this.#clampAndSyncPillsNav();
            this.#pillsArea.queue_draw();
        }
    }

    #isRtl() {
        const dir = this.get_direction();
        if (dir === Gtk.TextDirection.RTL) return true;
        if (dir === Gtk.TextDirection.LTR) return false;
        return Gtk.Widget.get_default_direction() === Gtk.TextDirection.RTL;
    }

    #pillsMetrics() {
        const count = this.#sliceLen();
        const mode = this.#view === 'rich-pills' ? 'rich-pills' : 'gauge-pills';
        const w = this.#pillsWidth > 0 ? this.#pillsWidth : Math.max(360, this.get_width() || 390);
        return hourlyPillsMetrics(w, count, mode, { narrow: this.#narrow });
    }

    #clampAndSyncPillsNav() {
        const m = this.#pillsMetrics();
        this.#scrollPx = Math.max(0, Math.min(m.maxScroll, this.#scrollPx));
        this.#prevBtn.set_sensitive(this.#scrollPx > 0.5);
        this.#nextBtn.set_sensitive(this.#scrollPx < m.maxScroll - 0.5);
    }

    #stopScrollAnim() {
        if (this.#scrollSubId) {
            removeFrameSubscriber(this.#scrollSubId);
            this.#scrollSubId = 0;
        }
        this.#scrollAnim = null;
    }

    #setScrollPx(targetPx, { animate = true } = {}) {
        const m = this.#pillsMetrics();
        const clamped = Math.max(0, Math.min(m.maxScroll, targetPx));
        if (Math.abs(clamped - this.#scrollPx) < 0.5) {
            this.#stopScrollAnim();
            this.#scrollPx = clamped;
            this.#clampAndSyncPillsNav();
            return;
        }
        if (!animate || !uiMotionEnabled(this.#bus) || !this.#pillsOverlay.get_mapped()) {
            this.#stopScrollAnim();
            this.#scrollPx = clamped;
            this.#clampAndSyncPillsNav();
            this.#pillsArea.queue_draw();
            return;
        }
        this.#stopScrollAnim();
        const from = this.#scrollPx;
        const startUs = GLib.get_monotonic_time();
        this.#scrollAnim = { from, to: clamped, startUs };
        this.#scrollSubId = addFrameSubscriber(() => {
            if (!this.#scrollAnim || !this.#pillsOverlay.get_mapped() || !uiMotionEnabled(this.#bus)) {
                const endPx = this.#scrollAnim ? this.#scrollAnim.to : this.#scrollPx;
                this.#stopScrollAnim();
                this.#scrollPx = endPx;
                this.#clampAndSyncPillsNav();
                this.#pillsArea.queue_draw();
                return;
            }
            const elapsed = Math.max(0, (GLib.get_monotonic_time() - this.#scrollAnim.startUs) / 1000);
            const t = Math.min(1, elapsed / PILL_SCROLL_DURATION_MS);
            this.#scrollPx = this.#scrollAnim.from
                + (this.#scrollAnim.to - this.#scrollAnim.from) * ease(t);
            if (t >= 1) {
                this.#scrollPx = this.#scrollAnim.to;
                this.#stopScrollAnim();
            }
            this.#clampAndSyncPillsNav();
            this.#pillsArea.queue_draw();
        });
    }

    #stepPills(dir) {
        const m = this.#pillsMetrics();
        const base = this.#scrollAnim ? this.#scrollAnim.to : this.#scrollPx;
        this.#setScrollPx(base + dir * m.stepPx, { animate: true });
    }

    #installChartActions() {
        const group = new Gio.SimpleActionGroup();
        const add = (name, fn) => {
            const act = new Gio.SimpleAction({ name });
            act.connect('activate', fn);
            group.add_action(act);
        };
        add('cursor-prev', () => {
            if (this.#view !== 'chart') this.#stepPills(-1);
            this.#stepCursor(-1);
        });
        add('cursor-next', () => {
            if (this.#view !== 'chart') this.#stepPills(1);
            this.#stepCursor(1);
        });
        add('cursor-first', () => {
            if (this.#view !== 'chart') this.#setScrollPx(0, { animate: true });
            if (this.#sliceLen() > 0) this.cursor_hour = 0;
        });
        add('cursor-last', () => {
            if (this.#view !== 'chart')
                this.#setScrollPx(this.#pillsMetrics().maxScroll, { animate: true });
            const n = this.#sliceLen();
            if (n > 0) this.cursor_hour = n - 1;
        });
        this.insert_action_group('chart', group);

        const controller = new Gtk.ShortcutController();
        controller.set_scope(Gtk.ShortcutScope.LOCAL);
        for (const [accel, action] of [
            ['Left', 'chart.cursor-prev'],
            ['Right', 'chart.cursor-next'],
            ['Home', 'chart.cursor-first'],
            ['End', 'chart.cursor-last'],
        ]) {
            controller.add_shortcut(new Gtk.Shortcut({
                trigger: Gtk.ShortcutTrigger.parse_string(accel),
                action: Gtk.NamedAction.new(action),
            }));
        }
        this.add_controller(controller);
    }

    #sliceLen() {
        return this.#slice?.time?.length ?? 0;
    }

    #stepCursor(delta) {
        const n = this.#sliceLen();
        if (n <= 0) return;
        const cur = this.#chart.cursor_hour;
        const base = cur < 0 ? 0 : cur;
        this.cursor_hour = Math.max(0, Math.min(n - 1, base + delta));
    }

    #resolveMeta(explicitMeta, slice) {
        if (explicitMeta !== undefined) return explicitMeta;
        if (slice?.meta !== undefined) return slice.meta;
        const firstTime = slice?.time?.[0];
        if (!firstTime || !this.#bus?.forecasts || !this.#bus?.config) return null;
        const saved = this.#bus.config.cities ?? [];
        const me = this.#bus.location?.city?.() ?? null;
        const cities = me ? [me, ...saved.filter(c => c.id !== me.id)] : saved;
        const activeId = this.#bus.config.activeCityId;
        const ordered = activeId
            ? [...cities.filter(c => c.id === activeId), ...cities.filter(c => c.id !== activeId)]
            : cities;
        for (const c of ordered) {
            const data = this.#bus.forecasts.getState(c.id)?.data;
            if (!data?.hourly?.time?.length) continue;
            const idx = data.hourly.time.indexOf(firstTime);
            if (idx >= 0 && data.hourly.temp?.[idx] === slice.temp?.[0])
                return data.meta ?? null;
        }
        return null;
    }

    #syncPrecipTooltip() {
        const btn = this.#metricBtns.get('precip');
        if (!btn) return;
        const derived = Array.isArray(this.#meta?.derived) ? this.#meta.derived : [];
        btn.set_tooltip_text(derived.includes('hourly.precipProb')
            ? _('Estimated from forecast amounts')
            : _('Precipitation'));
    }

    get cursor_hour() {
        return this.#chart.cursor_hour;
    }

    set cursor_hour(value) {
        this.#chart.cursor_hour = value;
    }

    get metric() {
        return this.#metric;
    }

    set metric(name) {
        if (!CHART_SERIES[name] || name === this.#metric) return;
        this.#metric = name;
        const btn = this.#metricBtns.get(name);
        if (btn && !btn.active) btn.set_active(true);
        this.#chart.metric = name;
        if (this.#view !== 'chart') this.#pillsArea.queue_draw();
        this.notify('metric');
    }

    set dark(value) {
        const next = Boolean(value);
        if (next === this.#dark && this.#chart.dark === next) return;
        this.#dark = next;
        this.#chart.dark = next;
        if (this.#view !== 'chart') this.#pillsArea.queue_draw();
    }

    get dark() {
        return this.#dark;
    }

    get narrow() {
        return this.#narrow;
    }

    set narrow(value) {
        const next = Boolean(value);
        if (next === this.#narrow) return;
        this.#narrow = next;
        this.#chart.narrow = next;
        if (this.#view !== 'chart') {
            this.#clampAndSyncPillsNav();
            this.#pillsArea.queue_draw();
        }
    }

    get rasterCount() {
        return this.#chart.rasterCount;
    }

    get morphing() {
        return this.#chart.morphing;
    }

    get lastLabels() {
        return this.#chart.lastLabels;
    }

    get readout() {
        return this.#chart.readout;
    }

    get a11yText() {
        return this.#chart.a11yText;
    }

    get chartWidget() {
        return this.#chart;
    }

    get pillsPrevButton() {
        return this.#prevBtn;
    }

    get pillsNextButton() {
        return this.#nextBtn;
    }

    get pillsScrollPx() {
        return this.#scrollPx;
    }

    get pillsArea() {
        return this.#pillsArea;
    }

    get pillsLayout() {
        return this.#lastPillsLayout;
    }

    get view() {
        return this.#view;
    }

    setData(slice, { dayIndex = 0, summary = '', meta = undefined } = {}) {
        const dayChanged = this.#slice !== null && dayIndex !== this.#dayIndex;
        this.#slice = slice ?? null;
        this.#dayIndex = dayIndex;
        this.#meta = this.#resolveMeta(meta, this.#slice);
        this.#daySummary.label = summary ?? '';
        this.#syncPrecipTooltip();
        this.#chart.setData(this.#slice, { dayIndex });

        if (dayChanged) {
            this.#stopScrollAnim();
            this.#scrollPx = 0;
        }
        this.#clampAndSyncPillsNav();
        if (this.#view !== 'chart')
            this.#pillsArea.queue_draw();
    }

    applyJudgedInk(verdict = null) {
        const fgRgb = verdict?.fgRgb ?? null;
        const seriesRgb = verdict?.seriesRgb ?? null;
        this.#fgRgb = fgRgb;
        this.#seriesRgb = seriesRgb;
        this.#chart.setJudgedInk(fgRgb, seriesRgb);
        if (this.#view !== 'chart') this.#pillsArea.queue_draw();
    }

    setGroundSampler(fn) {
        this.#groundLum = typeof fn === 'function' ? fn : null;
        this.#chart.setGroundSampler(this.#groundLum);
    }

    inkGroups() {
        return {
            tabs: this.#segBox,
            summary: this.#daySummary,
            chart: this.#view === 'chart' ? this.#chart : this.#pillsOverlay,
        };
    }
});
