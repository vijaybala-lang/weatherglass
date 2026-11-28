// hourlyzone.js — HourlyZone widget extracted from citypage.js
// (design-doc.md §4.10). Owns metric tabs, day summary, and the hourly view
// widget; reads units and env at construction (fixing the imperial-boot bug).

import Gio from 'gi://Gio?version=2.0';
import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import Adw from 'gi://Adw?version=1';
import { HourlyChart, CHART_SERIES } from './chart.js';
import { _, N_ } from './i18n.js';

const METRIC_META = [
    { key: 'temp', label: N_('Temperature') },
    { key: 'precip', label: N_('Precipitation') },
    { key: 'wind', label: N_('Wind') },
];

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
    #slice = null;
    #dayIndex = 0;
    #metric = 'temp';
    #cursorHour = -1;
    #dark = false;
    #view = 'chart';
    #unsubs = [];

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

        this.#chart = new HourlyChart();
        // Read config and environment at construction so imperial-boot renders
        // imperial labels on the very first paint.
        this.#chart.units = bus?.config?.units ?? 'metric';
        this.#chart.h12 = Boolean(bus?.env?.h12 ?? bus?.locale?.h12 ?? false);
        this.#view = bus?.config?.hourlyView ?? 'chart';
        this.append(this.#chart);

        this.#installChartActions();

        if (bus?.on) {
            this.#unsubs.push(
                bus.on('units-changed', units => {
                    this.#chart.units = units;
                }),
                bus.on('env-changed', env => {
                    this.#chart.h12 = Boolean(env?.h12);
                }),
                bus.on('locale-props', p => {
                    this.#chart.h12 = Boolean(p?.h12);
                }),
                bus.on('config-changed', key => {
                    if (key === 'units')
                        this.#chart.units = bus.config.units;
                    else if (key === 'hourlyView')
                        this.#view = bus.config.hourlyView;
                }),
            );
        }

        this.connect('destroy', () => {
            for (const off of this.#unsubs.splice(0))
                off();
        });
    }

    #installChartActions() {
        const group = new Gio.SimpleActionGroup();
        const add = (name, fn) => {
            const act = new Gio.SimpleAction({ name });
            act.connect('activate', fn);
            group.add_action(act);
        };
        add('cursor-prev', () => this.#stepCursor(-1));
        add('cursor-next', () => this.#stepCursor(1));
        add('cursor-first', () => {
            if (this.#sliceLen() > 0) this.cursor_hour = 0;
        });
        add('cursor-last', () => {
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
        const base = this.#cursorHour < 0 ? 0 : this.#cursorHour;
        this.cursor_hour = Math.max(0, Math.min(n - 1, base + delta));
    }

    get cursor_hour() {
        return this.#cursorHour;
    }

    set cursor_hour(value) {
        const n = this.#sliceLen();
        let next = Math.trunc(Number(value));
        if (!Number.isFinite(next) || next < 0 || n <= 0)
            next = -1;
        else
            next = Math.min(n - 1, next);
        if (next === this.#cursorHour) return;
        this.#cursorHour = next;
        this.notify('cursor-hour');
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
        this.notify('metric');
    }

    set dark(value) {
        this.#dark = Boolean(value);
        this.#chart.dark = this.#dark;
    }

    get dark() {
        return this.#dark;
    }

    get rasterCount() {
        return this.#chart.rasterCount ?? 0;
    }

    get view() {
        return this.#view;
    }

    setData(slice, { dayIndex = 0, summary = '' } = {}) {
        this.#slice = slice;
        this.#dayIndex = dayIndex;
        void this.#dayIndex;
        this.#daySummary.label = summary ?? '';
        this.#chart.setData(slice);
        if (this.#cursorHour >= this.#sliceLen())
            this.cursor_hour = -1;
    }

    applyJudgedInk(verdict = null) {
        const fgRgb = verdict?.fgRgb ?? null;
        const seriesRgb = verdict?.seriesRgb ?? null;
        this.#chart.setJudgedInk(fgRgb, seriesRgb);
    }

    setGroundSampler(fn) {
        this.#chart.setGroundSampler(fn);
    }

    inkGroups() {
        return {
            tabs: this.#segBox,
            summary: this.#daySummary,
            chart: this.#chart,
        };
    }
});
