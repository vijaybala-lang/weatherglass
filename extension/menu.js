/* menu.js -- forecast dropdown panel */

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import { gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';

const N_ = s => s;
import { WeatherIcon, WarningIcon } from './animation.js';
import { paintSky, createSky, sampleSky, bodyOf } from './sky.js';
import { chromeVerdicts, boxSampleFractions, compositeGround } from './ink-policy.js';
import {
    paintChart, paintHourlyPills, hourlyPillsMetrics, ease, lerp, morphPair, contrastSafe,
    lumOf, pickInk, judgeInk, INK_DARK, tileGlyphPale, STRIP_PRECIP_INTENSITY, CODE_PRECIP_INTENSITY
} from './chart.js';
import { sceneFor, variantForCode, fmtTemp, dayName, daySlice, nowFracIn, sunGeometry,
         alertsForDay, alertOverlapsDay, compactAlertSummary, alertUrl } from './weather.js';
import { aqiCollapsedModel, aqiDrawerModel } from './aqi-view.js';

const SKY_FRAME_INTERVAL_MS = 50;         // sky: 20 fps is plenty
const STATIC_TIME = 1.1;                  // frame that makes static mini icons look lively
const CHART_MORPH_DURATION_MS = 420, CHART_MORPH_TICK_MS = 25;

const METRICS = {
    temp: { label: N_('Temperature'), accent: [0.96, 0.65, 0.14] },
    precip: { label: N_('Precipitation'), accent: [0.30, 0.64, 1.00] },
    wind: { label: N_('Wind'), accent: [0.24, 0.81, 0.56] },
};

/* Theme colors and washes. The animated sky carries its own contrast (the
 * ink judge reads the painted pixels), so it always presents the dark
 * treatment regardless of the system theme (see _paintDark); only the
 * solid style needs a per-theme wash. */
const THEME_CONFIG = {
    dark: {
        ink: [0.96, 0.97, 0.98], cls: 'aw-dark',
        scrimSolid: [0.03, 0.045, 0.08, 0.78]
    },
    light: {
        ink: [0.10, 0.13, 0.19], cls: 'aw-light',
        scrimSolid: [0.97, 0.975, 0.995, 0.80]
    },
};

const ACTOR_FILL = Clutter.ActorAlign.FILL;

const glassOver = (backgroundColor, tintRgb, alpha) =>
    backgroundColor.map((channelVal, idx) =>
        channelVal * (1 - alpha) + tintRgb[idx] * alpha);
const SLAB_DARK = [16 / 255, 20 / 255, 28 / 255];
const SLAB_LIGHT = [1, 1, 1];

const compGlass = (backgroundColor, isDark) =>
    glassOver(backgroundColor, isDark ? SLAB_DARK : SLAB_LIGHT, isDark ? 0.45 : 0.68);

/* .aw-day:hover: 28% dark glass in the dark card, 40% white in the
 * light one -- the ink judge must see the ground the cursor brings */
const hoverGlass = (backgroundColor, isDark) =>
    glassOver(backgroundColor, isDark ? SLAB_DARK : SLAB_LIGHT, isDark ? 0.28 : 0.4);

const inkCss = (inkRgb, alpha = 1) => {
    const toChannel255 = channelVal => Math.round(channelVal * 255);
    return alpha < 1
        ? `color: rgba(${toChannel255(inkRgb[0])}, ${toChannel255(inkRgb[1])}, ${toChannel255(inkRgb[2])}, ${alpha});`
        : `color: rgb(${toChannel255(inkRgb[0])}, ${toChannel255(inkRgb[1])}, ${toChannel255(inkRgb[2])});`;
};

const haloCss = inkJudgeResult => !inkJudgeResult.emboss ? ''
    : inkJudgeResult.ink === INK_DARK
        ? ' text-shadow: 0 0 3px rgba(255,255,255,0.9), 0 0 8px rgba(255,255,255,0.55);'
        : ' text-shadow: 0 0 3px rgba(0,0,12,0.9), 0 0 8px rgba(0,0,12,0.6), 0 1px 2px rgba(0,0,12,0.85);';

function label(text, styleClass) {
    return new St.Label({ text, style_class: styleClass, y_align: Clutter.ActorAlign.CENTER });
}

function row(styleClass) {
    return new St.BoxLayout({
        style_class: styleClass, x_expand: true,
        y_align: Clutter.ActorAlign.CENTER
    });
}

function column(styleClass, props = {}) {
    return new St.BoxLayout({
        layout_manager: new Clutter.BoxLayout({ orientation: Clutter.Orientation.VERTICAL }),
        style_class: styleClass, x_expand: true, ...props,
    });
}

/* Clutter.FlowLayout clears its per-line height cache inside
 * get_preferred_width(-1) without invalidating req_width, which causes
 * allocate() to hand direct St.Label children height 0; it also ignores
 * RTL text direction. Re-seeding line heights on the real FlowLayout before
 * super.vfunc_allocate and mirroring RTL keeps FlowLayout accurate across
 * GNOME Shell 45-51. */
const AqiFlowWidget = GObject.registerClass(
    class AqiFlowWidget extends St.Widget {
        _init(styleClass) {
            super._init({
                style_class: styleClass,
                layout_manager: new Clutter.FlowLayout({
                    orientation: Clutter.Orientation.HORIZONTAL,
                    column_spacing: 4,
                    row_spacing: 4,
                    snap_to_grid: false,
                }),
                x_expand: true,
                x_align: ACTOR_FILL,
            });
        }

        vfunc_allocate(box) {
            const content = this.get_theme_node().get_content_box(box);
            const width = content.get_width();
            if (width > 0)
                this.layout_manager.get_preferred_height(this, width);
            super.vfunc_allocate(box);
            if (this.get_text_direction() === Clutter.TextDirection.RTL) {
                const x1 = content.x1;
                const x2 = content.x2;
                for (const child of this.get_children()) {
                    if (!child.visible)
                        continue;
                    const cb = child.get_allocation_box();
                    const cw = cb.x2 - cb.x1;
                    const mx = x1 + (x2 - cb.x2);
                    child.allocate(new Clutter.ActorBox({
                        x1: mx,
                        y1: cb.y1,
                        x2: mx + cw,
                        y2: cb.y2,
                    }));
                }
            }
        }
    });

/** '2026-09-25T15:00' -> '3PM' (or '15') for the chart axis. The next
 *  calendar day gets a one-letter flag (rolling windows run past midnight
 *  after 10 PM); the exact next date only, so stale data never mislabels. */
function hourLabel(isoString, is24Hour, nextDayKey = '') {
    const hour = +isoString.slice(11, 13);
    const dayFlag = nextDayKey && isoString.slice(0, 10) > nextDayKey ? '*' : '';
    if (is24Hour)
        return `${dayFlag}${hour}`;
    return `${dayFlag}${hour % 12 === 0 ? 12 : hour % 12}${hour < 12 ? 'AM' : 'PM'}`;
}

const SkyArea = GObject.registerClass(
    class SkyArea extends St.DrawingArea {
        _init(panel, animate) {
            super._init({ x_align: ACTOR_FILL, y_align: ACTOR_FILL, x_expand: true, y_expand: true });
            this._panel = panel;
            this._animate = animate;
            this._time = animate ? Math.random() * 3 : STATIC_TIME;
            this._animTimerId = 0;
            this.connect('notify::mapped', () => {
                if (this.mapped)
                    this._start();
                else
                    this._stop();
            });
        }

        // EGO-L-004, and a battery win: the animation source is born
        // when Clutter maps the actor (menu actually open) and dies on
        // unmap -- enable()'s construction wires no source at all.
        // belt-and-braces: an actor destroyed while still mapped must
        // not outlive its source. The removal is inlined because the
        // review engine reads disposal literally -- a helper call is
        // invisible to it (proven when _stop() in destroy() stayed a
        // finding while the panel's inline removes passed).
        destroy() {
            if (this._animTimerId) {
                GLib.source_remove(this._animTimerId);
                this._animTimerId = 0;
            }
            super.destroy();
        }

        vfunc_repaint() {
            const [surfaceWidth, surfaceHeight] = this.get_surface_size();
            if (surfaceWidth <= 0 || surfaceHeight <= 0)
                return;
            const cr = this.get_context();
            const skyOptions = this._panel._skyOpts;
            if (this._panel._style !== 'accent') {
                const { glow, solar } = this._panel._sunShade();
                paintSky(cr, {
                    w: surfaceWidth, h: surfaceHeight, time: this._time,
                    scene: skyOptions.scene, night: skyOptions.night, scrim: skyOptions.scrim,
                    sky: skyOptions.sky, radius: skyOptions.radius ?? 0, phase: skyOptions.phase ?? null,
                    code: skyOptions.scene === 'wind' || skyOptions.scene === 'rain'
                        ? skyOptions.code : null,
                    temp: skyOptions.temp, floor: skyOptions.floor !== false,
                    floorScene: skyOptions.floorScene ?? 'beach',
                    glow, solar, fxScale: 1,
                });
            }
            // 'accent' style paints NOTHING: the surface stays transparent and
            // the shell theme's own popup background becomes the menu surface --
            // the theme's specified solid colour, any theme, auto-contrast.
            cr.$dispose();
        }

        setAnimate(enabled) {
            const next = !!enabled;
            if (this._animate === next)
                return;
            this._animate = next;
            if (next) {
                this._start();
            } else {
                this._stop();
                this._time = STATIC_TIME;
            }
            this.queue_repaint();
        }

        _start() {
            if (this._animTimerId || !this._animate || !this.mapped ||
                this._panel._style === 'accent')
                return;
            this._lastTime = GLib.get_monotonic_time();
            this._animTimerId = GLib.timeout_add(GLib.PRIORITY_LOW, SKY_FRAME_INTERVAL_MS, () => {
                const now = GLib.get_monotonic_time();
                if (this.mapped ?? true) {
                    this._time += Math.min((now - this._lastTime) / 1000000, 0.1);
                    this.queue_repaint();
                }
                this._lastTime = now;
                return GLib.SOURCE_CONTINUE;
            });
        }

        _stop() {
            if (this._animTimerId) {
                GLib.source_remove(this._animTimerId);
                this._animTimerId = 0;
            }
        }
    });

const ChartArea = GObject.registerClass(
    class ChartArea extends St.DrawingArea {
        _init(panel) {
            super._init({
                x_align: ACTOR_FILL, y_expand: true, x_expand: true,
                height: panel._hourlyView === 'rich-pills' ? 172 : 150,
            });
            this._panel = panel;
        }

        vfunc_repaint() {
            const [surfaceWidth, surfaceHeight] = this.get_surface_size();
            if (surfaceWidth <= 0 || surfaceHeight <= 0)
                return;
            const panel = this._panel, metricConfig = METRICS[panel._metric];
            // 'accent' style unifies the data in the OS accent colour; sky
            // modes keep the per-metric palette
            const accent = panel._style === 'accent' ? panel._accent : metricConfig.accent;
            // full card width: .aw-content has no horizontal padding (rows pad
            // themselves), so the fill bleeds to the card edges; the narrow
            // chart labels every 3rd hour, ink-dim, 8pt
            const cr = this.get_context();
            const isRtl = this.get_text_direction() === Clutter.TextDirection.RTL;
            // smart text ink: labels sample the composited sky at their OWN
            // y -- hour text over a bright day-sky foot goes dark, night text
            // stays white. accent style's flat card needs none of this.
            const bgFn = panel._style === 'accent' ? null : (yPx, xPx) => {
                const [chartX, top] = this.get_transformed_position();
                const [cardX, cardY] = panel._content.get_transformed_position();
                const [cardW, cardH] = panel._content.get_size();
                const fy = Math.min(1, Math.max(0, (top + yPx - cardY) / (cardH || 1)));
                if (xPx === undefined)
                    return panel._bgAt(fy);
                const fx = Math.min(1, Math.max(0, (chartX + xPx - cardX) / (cardW || 1)));
                return panel._bgAt(fy, { f: fy, x: fx });
            };
            if (panel._hourlyView !== 'chart') {
                const pillStrip = panel._strip;
                paintHourlyPills(cr, {
                    w: surfaceWidth, h: surfaceHeight,
                    mode: panel._hourlyView,
                    metric: panel._metric,
                    values: panel._shown,
                    pillData: panel._pillData,
                    fmtValue: panel._fmtValue ?? (() => ''),
                    fmtValueUnit: panel._fmtValueUnit ?? null,
                    fmtHour: panel._fmtHour ?? (() => ''),
                    nowText: _('Now'),
                    isToday: panel._day === 0,
                    scrollPx: panel._pillScroll,
                    hoverNav: panel._hoverHourNav,
                    accent,
                    ink: panel._theme().ink,
                    scenes: pillStrip ? pillStrip.scenes : null,
                    nights: pillStrip ? pillStrip.nights : null,
                    iconIntensities: pillStrip ? pillStrip.intensities : null,
                    iconVariants: pillStrip ? pillStrip.variants : null,
                    phase: panel._skyOpts.phase ?? null,
                    dark: panel._paintDark(),
                    solidDark: panel._style === 'solid' && panel._dark,
                    rtl: isRtl,
                    pillGlass: panel._style !== 'accent',
                    bgFn,
                    fontSize: surfaceWidth < 480 ? 8 : 8.5,
                    textScale: panel._textScale,
                    textBold: panel._textBold,
                });
                cr.$dispose();
                panel._applyTextInk();
                return;
            }
            const strip = panel._conditions !== 'off' ? panel._strip : null;
            paintChart(cr, {
                w: surfaceWidth, h: surfaceHeight,
                values: panel._shown,
                fmtValue: panel._fmtValue ?? (() => ''),
                fmtValueUnit: panel._fmtValueUnit ?? null,
                fmtHour: panel._fmtHour ?? (() => ''),
                valueSamples: panel._valueSamples.length ? panel._valueSamples : null,
                accent,
                ink: panel._theme().ink,
                nowFrac: panel._day === 0 ? (panel._nowFrac ?? 0) : null,
                scenes: strip ? strip.scenes : null,
                nights: strip ? strip.nights : null,
                iconIntensities: strip ? strip.intensities : null,
                iconVariants: strip ? strip.variants : null,
                pills: panel._conditions === 'pills',
                dark: panel._paintDark(),
                // Arabic/Hebrew sessions: the chart mirrors (earliest hour at
                // the right, now-fade covering the RIGHT half). St widgets
                // around this canvas already flip via the toolkit; the painted
                // surface has to be told explicitly.
                rtl: isRtl,
                stripBottom: panel._condPos === 'bottom',
                // over the sky (animated/solid): pills take the day-tile hover
                // glass; the accent style keeps the accent tint on its calm
                // backdrop
                pillGlass: panel._style !== 'accent',
                // the "now" value label rides the sky, not the ink theme: hand
                // it a contrast-safe variant of the accent (no-op when the
                // accent already clears ~3:1 against the composited backdrop)
                nowLabel: contrastSafe(accent, panel._bgUnderChart()),
                bgFn,
                fontSize: surfaceWidth < 480 ? 8 : 8.5,
                // 'Data text' emphasis: values + hours bigger and/or heavier
                textScale: panel._textScale,
                textBold: panel._textBold,
            });
            cr.$dispose();
            // the card's free-standing labels (header, tabs) sample the same way
            // -- run here so it happens whenever the menu is actually visible
            panel._applyTextInk();
        }
    });

export class ForecastPanel {
    constructor({ animate }) {
        this._animate = animate;
        this._onRefresh = this._onSettings = this._onSky = null;

        this._day = 0;
        this._metric = 'temp';
        this._dark = true;
        this._shellDark = null;     // shell surface variant; null follows _dark
        this._state = null;
        this._shown = [];          // currently displayed chart values (morphs)
        this._morphId = 0;
        this._cityClockTimerId = 0;
        this._cityEpochMs = 0;          // wall time in the city's timezone
        this._cityBaseTime = 0;
        this._desc = '';
        this._fmtValue = null;
        this._fmtValueUnit = null;
        this._fmtHour = null;
        this._valueSamples = [];           // width-stable label samples
        this._shadeCache = { minute: -1, glow: 0, solar: null };
        this._dayButtons = [];             // day-tile rows, rebuilt by
        this._dayLowLabels = [];           // _buildDayTiles in lockstep
        this._tileIcons = [];
        this._ghostIcons = [];
        this._tabButtons = {};
        this._alertRows = [];            // [{actor, head, body, arrow, alert}], rebuilt per render
        this._expandedKey = null;        // single open slot (alert.id | 'aqi' | null)
        this._alertsSeedKey = '';        // id set the default expansion seeded
        this._showAllAlerts = false;     // past the 3-row cap
        this._aqi = null;                // NormalizedAqi | null
        this._aqiPending = null;         // { aqi } parked while menu is open
        this._aqiBadgeFill = '';         // active aw-aqi-f{1..6} class on badge
        this._is24Hour = false;          // chart hours + city clock (setter drives)
        this._textScale = 1;           // 'data-text' emphasis (setter drives)
        this._textBold = false;

        this._sky = createSky();
        // radius 18 matches the shell's polished-popup corner radius
        this._skyOpts = {
            scene: 'loading', night: false, scrim: null, code: null, temp: null,
            floor: false, floorScene: 'beach', sky: this._sky, radius: 18
        };
        this._nowFrac = null;
        this._style = 'animated';                 // animated | solid | accent
        this._hourlyView = 'rich-pills';          // chart | gauge-pills | rich-pills
        this._pillScroll = 0;                     // horizontal scroll offset in px
        this._pillTargetScroll = 0;
        this._pillScrollId = 0;
        this._hoverHourNav = null;                // 'prev' | 'next' | null
        this._pillData = null;                    // {temps[], precips[], winds[]}
        this._conditions = 'icons';               // chart strip: off | icons | pills
        this._condPos = 'top';                    // strip band: top | bottom
        this._strip = null;                       // {scenes[], nights[]} for the chart
        this._accent = [0.21, 0.52, 0.89];        // GNOME blue fallback
        this._emboss = true;                      // CSS text/icon shadows

        // St.Widget with BinLayout = overlay: sky fills, content rides on top
        this.actor = new St.Widget({ layout_manager: new Clutter.BinLayout() });
        this._skyArea = new SkyArea(this, animate);
        this.actor.add_child(this._skyArea);

        this._content = column('aw-content', {
            x_expand: false,
            x_align: ACTOR_FILL, y_align: ACTOR_FILL,
        });
        this.actor.add_child(this._content);

        this._content.add_child(this._buildPlaceholder());
        this._content.add_child(this._buildMain());
        this._showBody(false);

        this.actor.connect('notify::mapped', () => {
            if (this.actor.mapped) {
                this._tickClock();
                this._startCityClock();
            } else {
                this._stopCityClock();
            }
        });
    }

    _startCityClock() {
        if (this._cityClockTimerId || !this.actor.mapped || !this._cityEpochMs)
            return;
        this._cityClockTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 20, () => {
            this._tickClock();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopCityClock() {
        if (this._cityClockTimerId) {
            GLib.source_remove(this._cityClockTimerId);
            this._cityClockTimerId = 0;
        }
    }

    _buildPlaceholder() {
        this._placeholderBox = new St.BoxLayout({
            style_class: 'aw-placeholder',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true, y_expand: true,
        });
        this._placeholderIcon = new WeatherIcon({ size: 34, animate: this._animate });
        this._placeholderIcon.setScene('loading');
        this._placeholderText = label(_('Fetching weather…'), 'aw-placeholder-text');
        this._placeholderBox.add_child(this._placeholderIcon);
        this._placeholderBox.add_child(this._placeholderText);
        return this._placeholderBox;
    }

    _buildMain() {
        const main = column('aw-main');
        this._main = main;

        // BinLayout decouples the bottom condition line from the top-right
        // city label's width so long city names ("Mount Kilimanjaro") never
        // squeeze and truncate _descriptionLabel ("Fri: Heavy snow showers").
        const header = new St.Widget({
            style_class: 'aw-header',
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            x_align: ACTOR_FILL,
        });

        const leftCol = column('aw-temp-col', {
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.START,
        });
        const tempWrap = row('aw-temp-line');
        this._temperatureLabel = label('', 'aw-current-temp');
        tempWrap.add_child(this._temperatureLabel);
        leftCol.add_child(tempWrap);

        this._descriptionLabel = label('', 'aw-desc');
        this._descriptionLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._descriptionLabel.x_align = Clutter.ActorAlign.START;
        leftCol.add_child(this._descriptionLabel);
        header.add_child(leftCol);

        const right = column('aw-city-col', {
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.START,
        });
        this._cityLabel = label(_('Weather'), 'aw-city');
        this._cityLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._cityLabel.x_align = Clutter.ActorAlign.END;
        right.add_child(this._cityLabel);

        const infoRow = row('aw-info-row');
        infoRow.x_align = Clutter.ActorAlign.END;
        this._clockRow = infoRow;
        this._clockLabel = label('', 'aw-clockline');
        infoRow.add_child(this._clockLabel);
        right.add_child(infoRow);
        const btnRow = row('aw-btn-row');
        btnRow.x_align = Clutter.ActorAlign.END;
        this._refreshButton = this._iconButton('view-refresh-symbolic', _('Refresh now'),
            () => {
                if (this._onRefresh)
                    this._onRefresh();
            });
        btnRow.add_child(this._refreshButton);
        btnRow.add_child(this._iconButton('emblem-system-symbolic', _('Preferences'),
            () => {
                if (this._onSettings)
                    this._onSettings();
            }, 18));
        right.add_child(btnRow);
        header.add_child(right);
        main.add_child(header);

        // advisories: empty (zero height) when there are none -- the
        // card is then exactly the card without this feature
        this._alertsBox = column('aw-alerts');
        this._advList = column('aw-adv-list');
        this._alertsBox.add_child(this._advList);
        this._alertsMoreLabel = label('', 'aw-alerts-more-label');
        this._alertsMore = new St.Button({
            style_class: 'aw-alerts-more', can_focus: true,
            child: this._alertsMoreLabel,
        });
        this._alertsMore.connect('clicked', () => {
            this._showAllAlerts = true;
            this._syncAlerts();
            this._skyArea.queue_repaint();
            this._chart.queue_repaint();
            this._applyTileInk();
        });
        this._alertsMore.visible = false;
        this._alertsBox.add_child(this._alertsMore);

        this._aqiBox = column('aw-aqi-slab');
        this._aqiBox.visible = false;
        const aqiHeadRow = row('aw-aqi-head-row');
        aqiHeadRow.x_align = ACTOR_FILL;
        aqiHeadRow.y_align = ACTOR_FILL;
        this._aqiBadge = label('', 'aw-aqi-badge');
        this._aqiBadge.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        aqiHeadRow.add_child(this._aqiBadge);
        this._aqiLabel = new St.Label({
            text: '',
            style_class: 'aw-aqi-label',
            x_align: Clutter.ActorAlign.START,
            y_align: ACTOR_FILL,
        });
        this._aqiLabel.clutter_text.line_wrap = true;
        this._aqiLabel.clutter_text.line_wrap_mode = Pango.WrapMode.WORD;
        this._aqiLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        aqiHeadRow.add_child(this._aqiLabel);
        this._aqiPollutant = label('', 'aw-aqi-pollutant aw-aqi-dim');
        this._aqiPollutant.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        aqiHeadRow.add_child(this._aqiPollutant);
        this._aqiAgeBox = new St.BoxLayout({
            style_class: 'aw-aqi-age aw-aqi-dim',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._aqiAgeBox.add_child(new St.Icon({
            icon_name: 'preferences-system-time-symbolic',
            icon_size: 11,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._aqiAgeLabel = label('', 'aw-aqi-age-label');
        this._aqiAgeLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._aqiAgeBox.add_child(this._aqiAgeLabel);
        aqiHeadRow.add_child(this._aqiAgeBox);
        this._aqiArrow = new St.Icon({
            icon_name: 'pan-down-symbolic',
            icon_size: 16,
            style_class: 'aw-aqi-arrow',
            x_expand: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        });
        aqiHeadRow.add_child(this._aqiArrow);
        this._aqiHead = new St.Button({
            style_class: 'aw-aqi-head',
            can_focus: true,
            x_expand: true,
            x_align: ACTOR_FILL,
            child: aqiHeadRow,
        });
        this._aqiHead.connect('clicked', () => this._toggleExpanded('aqi'));
        this._aqiBody = column('aw-aqi-body');
        this._aqiBody.visible = false;
        this._aqiBox.add_child(this._aqiHead);
        this._aqiBox.add_child(this._aqiBody);
        this._alertsBox.add_child(this._aqiBox);

        main.add_child(this._alertsBox);

        const tabs = row('aw-tabs');
        tabs.x_align = Clutter.ActorAlign.CENTER;
        tabs.visible = this._hourlyView !== 'rich-pills';
        this._tabs = tabs;
        this._tabButtons = {};
        for (const [key, metricConfig] of Object.entries(METRICS)) {
            const btn = new St.Button({
                style_class: 'aw-tab',
                can_focus: true,
                child: label(_(metricConfig.label), 'aw-tab-label'),
            });
            btn.set_accessible_name(`${_('Show')} ${_(metricConfig.label.toLowerCase())} ${_('chart')}`);
            btn.connect('clicked', () => this._selectMetric(key));
            tabs.add_child(btn);
            this._tabButtons[key] = btn;
        }
        this._tabButtons[this._metric].add_style_class_name('aw-tab-active');
        main.add_child(tabs);

        // chart + hourly pills overlay stack (.aw-content has no horizontal
        // padding; the padded rows above/below make their own 14px insets)
        this._hourlyStack = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            x_align: ACTOR_FILL,
            reactive: true,
        });
        this._chart = new ChartArea(this);
        this._hourlyStack.add_child(this._chart);
        this._prevHourBtn = this._hourNavButton(-1, _('Previous hours'));
        this._nextHourBtn = this._hourNavButton(1, _('Next hours'));
        this._hourlyStack.add_child(this._prevHourBtn);
        this._hourlyStack.add_child(this._nextHourBtn);
        this._hourlyStack.connect('scroll-event', (actor, event) => {
            if (this._hourlyView === 'chart')
                return Clutter.EVENT_PROPAGATE;
            const dir = event.get_scroll_direction();
            if (dir === Clutter.ScrollDirection.SMOOTH) {
                const [dx, dy] = event.get_scroll_deltas();
                const delta = Math.abs(dx) >= Math.abs(dy) ? dx : dy;
                if (delta !== 0)
                    this._setPillScroll(this._pillScroll + delta * 28);
            } else if (dir === Clutter.ScrollDirection.RIGHT || dir === Clutter.ScrollDirection.DOWN) {
                this._stepHours(1);
            } else if (dir === Clutter.ScrollDirection.LEFT || dir === Clutter.ScrollDirection.UP) {
                this._stepHours(-1);
            }
            return Clutter.EVENT_STOP;
        });
        main.add_child(this._hourlyStack);

        // day tiles: narrow grid = 2 rows x 4 (rebuilt on render)
        this._daysGrid = column('aw-days-grid');
        main.add_child(this._daysGrid);
        this._dayButtons = [];

        return main;
    }

    /* -- advisories: AdwExpanderRow anatomy in St (prefix icon,
     * title + subtitle, rotating pan-down suffix). gnome-shell has
     * no libadwaita widgets, so the anatomy is imitated, not used. */

    _levelWord(alert) {
        return { 1: _('Yellow'), 2: _('Orange'), 3: _('Red') }[alert.level] ?? '';
    }

    _alertTime(iso) {
        const h = Number(iso.slice(11, 13)), m = iso.slice(14, 16);
        if (this._is24Hour)
            return `${String(h).padStart(2, '0')}:${m}`;
        return `${h % 12 || 12}:${m} ${h < 12 ? 'AM' : 'PM'}`;
    }

    /** "now until Tue 03:00" / "starts Tue 09:00–18:00", city-local. */
    _alertWhen(alert) {
        const nowIso = this._state ? (this._state.currentIso ?? '') : '';
        const startDay = _(dayName(alert.startsAt.slice(0, 10)));
        if (!alert.endsAt)
            return alert.startsAt <= nowIso
                ? _('in effect now')
                : `${_('starts')} ${startDay} ${this._alertTime(alert.startsAt)}`;
        const endDay = _(dayName(alert.endsAt.slice(0, 10)));
        if (alert.startsAt <= nowIso)
            return `${_('now until')} ${endDay} ${this._alertTime(alert.endsAt)}`;
        if (alert.startsAt.slice(0, 10) === alert.endsAt.slice(0, 10))
            return `${_('starts')} ${startDay} ` +
                `${this._alertTime(alert.startsAt)}–${this._alertTime(alert.endsAt)}`;
        return `${_('starts')} ${startDay} ${this._alertTime(alert.startsAt)}, ` +
            `${_('until')} ${endDay} ${this._alertTime(alert.endsAt)}`;
    }

    _buildAlerts() {
        this._advList.destroy_all_children();
        this._alertRows = [];
        const alerts = this._state ? (this._state.alerts ?? []) : [];
        const seedKey = alerts.map(a => a.id).join('|');
        if (seedKey !== this._alertsSeedKey) {
            this._alertsSeedKey = seedKey;
            this._showAllAlerts = false;
            if (this._expandedKey !== 'aqi')
                this._expandedKey = null;
        }
        for (const alert of alerts) {
            const levelClass = `aw-adv-s${alert.level ?? 0}`;
            const box = column(`aw-adv ${levelClass}`);
            const expanded = this._expandedKey === alert.id;

            const headRow = row('aw-adv-head-row');
            headRow.x_align = ACTOR_FILL;
            const icon = new WarningIcon({
                size: 16,
                level: alert.level ?? 0,
                palette: 'dense',
                style_class: 'aw-adv-icon',
                y_align: Clutter.ActorAlign.CENTER,
            });
            headRow.add_child(icon);
            const titleCol = column(null, { x_align: ACTOR_FILL });
            const title = label(alert.event, 'aw-adv-title');
            title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            titleCol.add_child(title);
            const word = this._levelWord(alert);
            const sub = label(word ? `${word} · ${this._alertWhen(alert)}`
                                   : this._alertWhen(alert), 'aw-adv-when');
            sub.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            titleCol.add_child(sub);
            headRow.add_child(titleCol);
            const arrow = new St.Icon({
                icon_name: expanded ? 'pan-up-symbolic' : 'pan-down-symbolic',
                icon_size: 16,
                style_class: 'aw-adv-arrow',
                y_align: Clutter.ActorAlign.CENTER,
            });
            headRow.add_child(arrow);

            const body = column('aw-adv-body');
            body.visible = expanded;
            const summaryText = compactAlertSummary(alert.description, 175);
            if (summaryText) {
                const desc = label(summaryText, 'aw-adv-text');
                desc.clutter_text.line_wrap = true;
                desc.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
                body.add_child(desc);
            }
            const instrText = compactAlertSummary(alert.instruction, 110);
            if (instrText) {
                const instr = label(instrText, 'aw-adv-instr');
                instr.clutter_text.line_wrap = true;
                instr.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
                body.add_child(instr);
            }
            const issuedBy = alert.sender && alert.sender !== alert.source
                ? `${alert.sender} · ${alert.source}` : alert.source;
            const footRow = row('aw-adv-foot');
            footRow.x_align = ACTOR_FILL;
            const meta = label(
                `${_('Issued by')} ${issuedBy}` +
                (alert.areas.length ? ` · ${alert.areas.join('; ')}` : ''),
                'aw-adv-meta');
            meta.x_expand = true;
            meta.y_align = Clutter.ActorAlign.CENTER;
            meta.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            footRow.add_child(meta);
            const linkBox = row('aw-adv-link-box');
            linkBox.add_child(label(_('Full advisory'), 'aw-adv-link-label'));
            linkBox.add_child(new St.Icon({
                icon_name: 'go-next-symbolic', icon_size: 10,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            const linkBtn = new St.Button({
                style_class: 'aw-adv-link', can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
                child: linkBox,
            });
            linkBtn.connect('clicked', () => {
                const url = alertUrl(alert, this._state);
                try {
                    Gio.AppInfo.launch_default_for_uri(url, null);
                } catch (err) {
                    console.warn(`Weatherglass: failed to open ${url}: ${err}`);
                }
            });
            footRow.add_child(linkBtn);
            body.add_child(footRow);

            const head = new St.Button({
                style_class: 'aw-adv-head', can_focus: true,
                x_expand: true, x_align: ACTOR_FILL,
                child: headRow,
            });
            head.set_accessible_name(
                `${word ? word + ' ' : ''}${alert.event}, ${this._alertWhen(alert)}`);
            head.connect('clicked', () => this._toggleExpanded(alert.id));
            box.add_child(head);
            box.add_child(body);
            this._advList.add_child(box);
            this._alertRows.push({ actor: box, head, body, arrow, alert });
        }
    }

    _toggleExpanded(key) {
        this._expandedKey = this._expandedKey === key ? null : key;
        this._applyExpanded();
        this._skyArea.queue_repaint();
        this._chart.queue_repaint();
        this._applyTileInk();
    }

    _applyExpanded() {
        for (const { body, arrow, alert } of this._alertRows) {
            const open = this._expandedKey === alert.id;
            body.visible = open;
            arrow.icon_name = open ? 'pan-up-symbolic' : 'pan-down-symbolic';
        }
        const aqiOpen = this._expandedKey === 'aqi';
        this._aqiBody.visible = aqiOpen;
        this._aqiArrow.icon_name = aqiOpen ? 'pan-up-symbolic' : 'pan-down-symbolic';
        if (this._aqi) {
            const model = aqiCollapsedModel(this._aqi, {
                nowMs: Date.now(),
                expanded: aqiOpen,
                timeText: this._alertTime(this._aqi.observedAtIso),
            }, _);
            this._aqiHead.set_accessible_name(model.accessibleName);
        }
    }

    /** Day filter + 3-row cap + Today-only AQI gate. No visible items ->
     * the stack container takes no space at all (0 px rule). */
    _syncAlerts() {
        if (!this._state)
            return;
        const forDay = new Set(alertsForDay(this._state.alerts ?? [],
                                            this._state.daily, this._day)
            .map(a => a.id));
        let shown = 0, hidden = 0;
        for (const { actor, alert } of this._alertRows) {
            const inDay = forDay.has(alert.id);
            const underCap = this._showAllAlerts || shown < 3;
            actor.visible = inDay && underCap;
            if (inDay && underCap)
                shown++;
            else if (inDay)
                hidden++;
        }
        this._advList.visible = shown > 0;
        this._alertsMore.visible = hidden > 0;
        if (hidden > 0)
            this._alertsMoreLabel.set_text(`+${hidden} ${_('more advisories')}`);
        const aqiVisible = this._aqi !== null && this._day === 0;
        this._aqiBox.visible = aqiVisible;
        this._alertsBox.visible = shown > 0 || aqiVisible;
    }

    _syncAqi() {
        this._aqiBody.destroy_all_children();
        const aqi = this._aqi;
        if (!aqi) {
            this._aqiBody.visible = false;
            this._aqiArrow.icon_name = 'pan-down-symbolic';
            this._syncAlerts();
            return;
        }
        const nowMs = Date.now();
        const timeText = this._alertTime(aqi.observedAtIso);
        const units = this._state ? this._state.units : 'metric';
        const expanded = this._expandedKey === 'aqi';
        const collapsed = aqiCollapsedModel(aqi, { nowMs, expanded, timeText }, _);
        const drawer = aqiDrawerModel(aqi, { units, nowMs, timeText }, _);

        this._aqiBadge.set_text(collapsed.badgeText);
        if (this._aqiBadgeFill && this._aqiBadgeFill !== collapsed.fillClass)
            this._aqiBadge.remove_style_class_name(this._aqiBadgeFill);
        this._aqiBadge.add_style_class_name(collapsed.fillClass);
        this._aqiBadgeFill = collapsed.fillClass;

        this._aqiLabel.set_text(collapsed.categoryText);
        this._aqiPollutant.set_text(collapsed.pollutantText);
        if (collapsed.ageText !== null) {
            this._aqiAgeLabel.set_text(collapsed.ageText);
            this._aqiAgeBox.visible = true;
        } else {
            this._aqiAgeLabel.set_text('');
            this._aqiAgeBox.visible = false;
        }
        this._aqiHead.set_accessible_name(collapsed.accessibleName);
        this._aqiArrow.icon_name = expanded ? 'pan-up-symbolic' : 'pan-down-symbolic';
        this._aqiBody.visible = expanded;

        const advice = label(drawer.healthText, 'aw-aqi-advice');
        advice.clutter_text.line_wrap = true;
        advice.clutter_text.line_wrap_mode = Pango.WrapMode.WORD;
        advice.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._aqiBody.add_child(advice);

        const scaleCol = column('aw-aqi-scale');
        const scaleTrack = new St.Widget({
            style_class: 'aw-aqi-scale-bar',
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            x_align: ACTOR_FILL,
            height: 14,
        });
        const segsRow = new St.BoxLayout({
            style_class: 'aw-aqi-scale-segs',
            x_expand: true,
            x_align: ACTOR_FILL,
            y_align: Clutter.ActorAlign.CENTER,
            height: 6,
        });
        for (let i = 1; i <= 6; i++) {
            segsRow.add_child(new St.Widget({
                style_class: `aw-aqi-seg aw-aqi-f${i}`,
                x_expand: true,
                y_align: ACTOR_FILL,
                height: 6,
            }));
        }
        scaleTrack.add_child(segsRow);
        const marker = new St.Widget({
            style_class: 'aw-aqi-marker',
            width: 4,
            height: 14,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER,
        });
        scaleTrack.add_child(marker);
        const positionMarker = () => {
            const trackWidth = scaleTrack.width;
            const markerWidth = marker.width || 4;
            if (trackWidth <= 0)
                return;
            const offset = Math.round(
                drawer.scaleFraction * Math.max(0, trackWidth - markerWidth));
            const rtl = scaleTrack.get_text_direction() === Clutter.TextDirection.RTL;
            marker.translation_x = rtl ? -offset : offset;
        };
        scaleTrack.connect('notify::allocation', positionMarker);
        scaleTrack.connect('notify::text-direction', positionMarker);
        scaleCol.add_child(scaleTrack);

        const ticksRow = new St.BoxLayout({
            style_class: 'aw-aqi-scale-ticks aw-aqi-dim',
            x_expand: true,
            x_align: ACTOR_FILL,
        });
        for (let i = 0; i < drawer.ticks.length; i++) {
            if (i > 0)
                ticksRow.add_child(new St.Widget({ x_expand: true }));
            const tickLbl = label(drawer.ticks[i], 'aw-aqi-tick');
            tickLbl.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            ticksRow.add_child(tickLbl);
        }
        scaleCol.add_child(ticksRow);
        this._aqiBody.add_child(scaleCol);

        const chipsFlow = new AqiFlowWidget('aw-aqi-chips');
        for (const item of drawer.chips) {
            const chip = new St.BoxLayout({
                style_class: 'aw-aqi-chip',
                can_focus: false,
            });
            chip.set_accessible_name(item.accessibleName);
            const codeLbl = label(item.code, 'aw-aqi-pcode');
            codeLbl.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            chip.add_child(codeLbl);
            if (item.valueText !== null) {
                const valLbl = label(item.valueText, 'aw-aqi-val aw-aqi-dim');
                valLbl.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
                chip.add_child(valLbl);
            }
            if (item.mainText !== null) {
                const mainLbl = label(item.mainText, 'aw-aqi-main aw-aqi-dim');
                mainLbl.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
                chip.add_child(mainLbl);
            }
            const pillLbl = label(item.pillText, `aw-aqi-pill ${item.fillClass}`);
            pillLbl.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            chip.add_child(pillLbl);
            chipsFlow.add_child(chip);
        }
        this._aqiBody.add_child(chipsFlow);

        const metaCol = column('aw-aqi-meta aw-aqi-dim');
        const placeLbl = label(drawer.placeText, 'aw-aqi-place');
        placeLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const placeA11y = placeLbl.get_accessible();
        if (placeA11y)
            placeA11y.set_description(drawer.placeFull);
        metaCol.add_child(placeLbl);

        const metaFlow = new AqiFlowWidget('aw-aqi-meta-flow');
        const observedLbl = new St.Label({
            text: drawer.observedText,
            style_class: 'aw-aqi-observed',
        });
        observedLbl.clutter_text.line_wrap = true;
        observedLbl.clutter_text.line_wrap_mode = Pango.WrapMode.WORD;
        observedLbl.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        metaFlow.add_child(observedLbl);
        if (drawer.staleText !== null) {
            const staleLbl = new St.Label({
                text: drawer.staleText,
                style_class: 'aw-aqi-stale',
            });
            staleLbl.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            metaFlow.add_child(staleLbl);
        }
        const sepLbl = new St.Label({
            text: '·',
            style_class: 'aw-aqi-sep',
        });
        sepLbl.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        metaFlow.add_child(sepLbl);
        const noteLbl = new St.Label({
            text: drawer.noteText,
            style_class: 'aw-aqi-note',
        });
        noteLbl.clutter_text.line_wrap = true;
        noteLbl.clutter_text.line_wrap_mode = Pango.WrapMode.WORD;
        noteLbl.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        metaFlow.add_child(noteLbl);
        metaCol.add_child(metaFlow);
        this._aqiBody.add_child(metaCol);

        const footRow = row('aw-aqi-foot');
        footRow.x_align = ACTOR_FILL;
        footRow.y_align = ACTOR_FILL;
        const attribLbl = new St.Label({
            text: drawer.attributionText,
            style_class: 'aw-aqi-attrib aw-aqi-dim',
            x_expand: true,
            y_align: ACTOR_FILL,
        });
        attribLbl.clutter_text.line_wrap = true;
        attribLbl.clutter_text.line_wrap_mode = Pango.WrapMode.WORD;
        attribLbl.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        footRow.add_child(attribLbl);

        const linkBox = row('aw-adv-link-box');
        const linkLbl = label(drawer.linkLabel, 'aw-adv-link-label');
        linkLbl.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        linkBox.add_child(linkLbl);
        linkBox.add_child(new St.Icon({
            icon_name: 'go-next-symbolic',
            icon_size: 10,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const linkUrl = drawer.linkUrl;
        const linkBtn = new St.Button({
            style_class: 'aw-adv-link',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            child: linkBox,
        });
        linkBtn.set_accessible_name(drawer.linkName);
        linkBtn.connect('clicked', () => {
            try {
                Gio.AppInfo.launch_default_for_uri(linkUrl, null);
            } catch (err) {
                console.warn(`Weatherglass: failed to open ${linkUrl}: ${err}`);
            }
        });
        footRow.add_child(linkBtn);
        this._aqiBody.add_child(footRow);

        this._syncAlerts();
    }

    setAqi(aqi, { defer = false } = {}) {
        const next = aqi ?? null;
        if (defer && (this._aqi === null) !== (next === null)) {
            this._aqiPending = { aqi: next };
            return;
        }
        this._aqiPending = null;
        const appearingOrRemoving = (this._aqi === null) !== (next === null);
        this._aqi = next;
        if (appearingOrRemoving && this._expandedKey === 'aqi')
            this._expandedKey = null;
        this._syncAqi();
        if (this._state) {
            this._skyArea.queue_repaint();
            this._chart.queue_repaint();
            this._applyTileInk();
        }
    }

    flushAqi() {
        if (this._aqiPending !== null) {
            const next = this._aqiPending.aqi;
            this._aqiPending = null;
            const appearingOrRemoving = (this._aqi === null) !== (next === null);
            this._aqi = next;
            if (appearingOrRemoving && this._expandedKey === 'aqi')
                this._expandedKey = null;
        }
        this._syncAqi();
        if (this._state) {
            this._skyArea.queue_repaint();
            this._chart.queue_repaint();
            this._applyTileInk();
        }
    }

    clearAqi() {
        this._aqiPending = null;
        this._aqi = null;
        if (this._expandedKey === 'aqi')
            this._expandedKey = null;
        this._syncAqi();
        if (this._state) {
            this._skyArea.queue_repaint();
            this._chart.queue_repaint();
            this._applyTileInk();
        }
    }

    _iconButton(iconName, name, callback, size = 16) {
        const icon = new St.Icon({
            icon_name: iconName, icon_size: size,
            y_align: Clutter.ActorAlign.CENTER
        });
        const btn = new St.Button({
            style_class: 'aw-icon-btn',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            child: icon,
        });
        this._ghostIcons.push(icon);   // _applyTextInk samples these
        btn.set_accessible_name(name);   // no tooltips in GNOME 50; name for AT
        btn.connect('clicked', () => callback());
        return btn;
    }

    onRefresh(callback) { this._onRefresh = callback; }
    onSettings(callback) { this._onSettings = callback; }
    /** reports the sky the menu just started painting: (scene, night) */
    onSky(callback) { this._onSky = callback; }

    setPlaceName(name) {
        this._cityLabel.set_text(name || _('Weather'));
    }

    setError(message) {
        this._cityLabel.set_text(_('Weather'));
        this.showPlaceholder(message || _('Could not load the forecast'));
    }

    showPlaceholder(text) {
        this._placeholderText.set_text(text);
        this._showBody(false);
    }

    setDark(enabled) {
        this._dark = enabled;
        this._applyTheme();
    }

    /** Whether the SHELL's own popup surface is dark. Only the accent
     * style borrows that surface, so only it re-judges on a flip. */
    setShellDark(enabled) {
        if (this._shellDark === enabled)
            return;
        this._shellDark = enabled;
        if (this._style === 'accent')
            this._applyTheme();
    }

    /** Menu animations: sky backdrop loop, chart morphs, and smooth pill scroll. */
    setAnimate(enabled) {
        const next = !!enabled;
        if (this._animate === next)
            return;
        this._animate = next;
        this._skyArea.setAnimate(next);
        this._placeholderIcon.setAnimate(next);
        if (!next) {
            if (this._morphId) {
                GLib.source_remove(this._morphId);
                this._morphId = 0;
                if (this._state)
                    this._shown = this._chartValues();
                this._chart.queue_repaint();
            }
            if (this._pillScrollId) {
                GLib.source_remove(this._pillScrollId);
                this._pillScrollId = 0;
                this._pillScroll = this._pillTargetScroll;
                this._syncHourNav();
                this._chart.queue_repaint();
            }
        }
    }

    /** Menu background treatment: 'animated' | 'solid' | 'accent'. */
    setStyle(style) {
        this._style = style;
        // 'accent' (theme-background) style hands interaction/selection
        // painting to stylesheet.css (the .aw-theme gate): no sky there
        // means no painted glass pills, so the CSS accent washes must
        if (style === 'accent')
            this._content.add_style_class_name('aw-theme');
        else
            this._content.remove_style_class_name('aw-theme');
        // crossing into/out of animated swaps the whole presentation theme
        this._applyTheme();
        if (style === 'accent')
            this._skyArea._stop();     // no sky to tick: park the clock
        else
            this._skyArea._start();
        this._skyArea.queue_repaint();
        this._chart.queue_repaint();   // pill tint follows the style
        this._chart.queue_repaint();   // chart accent follows the style
        this._applyTileInk();          // accent style hands the tiles back
    }                                       // to plain theme ink

    /** [r, g, b] in 0..1 -- OS accent colour: charts in the 'accent' style. */
    setAccent(rgb) {
        this._accent = rgb;
        this._skyArea.queue_repaint();
        this._chart.queue_repaint();
    }

    /** bottom floor scenes & animations (hills, beach, winter snow, koi/storm pond) */
    setFloor(enabled) {
        const showFloor = enabled !== false;
        if (this._skyOpts.floor === showFloor)
            return;
        this._skyOpts.floor = showFloor;
        this._skyArea.queue_repaint();
    }

    /** selected ground scene: 'auto' | 'hills' | 'beach' | 'chalet' | 'koi' | 'frogs' */
    setFloorScene(floorScene) {
        const nextScene = floorScene || 'beach';
        if (this._skyOpts.floorScene === nextScene)
            return;
        this._skyOpts.floorScene = nextScene;
        this._skyArea.queue_repaint();
    }

    /** hourly forecast view: 'chart' | 'gauge-pills' | 'rich-pills' */
    setHourlyView(view) {
        const nextView = ['chart', 'gauge-pills', 'rich-pills'].includes(view) ? view : 'rich-pills';
        if (this._hourlyView === nextView)
            return;
        this._hourlyView = nextView;
        this._tabs.visible = nextView !== 'rich-pills';
        this._chart.height = nextView === 'rich-pills' ? 172 : 150;
        if (this._pillScrollId) {
            GLib.source_remove(this._pillScrollId);
            this._pillScrollId = 0;
        }
        this._pillScroll = 0;
        this._pillTargetScroll = 0;
        if (this._state)
            this._applySelection();
        else
            this._syncHourNav();
    }

    _hourNavButton(dir, name) {
        const key = dir < 0 ? 'prev' : 'next';
        const btn = new St.Button({
            style_class: dir < 0 ? 'aw-hour-nav aw-hour-nav-prev' : 'aw-hour-nav aw-hour-nav-next',
            can_focus: true,
            x_expand: true,
            y_expand: true,
            x_align: dir < 0 ? Clutter.ActorAlign.START : Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        btn.set_accessible_name(name);
        btn.connect('clicked', () => this._stepHours(dir));
        btn.connect('event', (actor, event) => {
            const type = event.type();
            if (type === Clutter.EventType.ENTER)
                this._hoverHourNav = key;
            else if (type === Clutter.EventType.LEAVE && this._hoverHourNav === key)
                this._hoverHourNav = null;
            else
                return Clutter.EVENT_PROPAGATE;
            this._chart.queue_repaint();
            return Clutter.EVENT_PROPAGATE;
        });
        return btn;
    }

    _hourCount() {
        if (this._hourlyView === 'rich-pills' && this._pillData && Array.isArray(this._pillData.temps))
            return this._pillData.temps.length;
        return this._shown ? this._shown.length : 0;
    }

    _syncHourNav() {
        if (this._hourlyView === 'chart') {
            this._prevHourBtn.visible = false;
            this._nextHourBtn.visible = false;
            return;
        }
        const [cardWidth] = this._content.get_size();
        const m = hourlyPillsMetrics(cardWidth || 330, this._hourCount(), this._hourlyView);
        this._pillScroll = Math.max(0, Math.min(m.maxScroll, this._pillScroll));
        this._pillTargetScroll = Math.max(0, Math.min(m.maxScroll, this._pillTargetScroll));
        const canBack = this._pillScroll > 0.5;
        const canFwd = this._pillScroll < m.maxScroll - 0.5;
        this._prevHourBtn.visible = canBack;
        this._nextHourBtn.visible = canFwd;
        if (!canBack && this._hoverHourNav === 'prev')
            this._hoverHourNav = null;
        if (!canFwd && this._hoverHourNav === 'next')
            this._hoverHourNav = null;
    }

    _setPillScroll(px) {
        if (this._pillScrollId) {
            GLib.source_remove(this._pillScrollId);
            this._pillScrollId = 0;
        }
        const [cardWidth] = this._content.get_size();
        const m = hourlyPillsMetrics(cardWidth || 330, this._hourCount(), this._hourlyView);
        const clamped = Math.max(0, Math.min(m.maxScroll, px));
        if (Math.abs(clamped - this._pillScroll) < 0.2)
            return;
        this._pillScroll = clamped;
        this._pillTargetScroll = clamped;
        this._syncHourNav();
        this._chart.queue_repaint();
    }

    _stepHours(dir) {
        const [cardWidth] = this._content.get_size();
        const m = hourlyPillsMetrics(cardWidth || 330, this._hourCount(), this._hourlyView);
        const target = Math.max(0, Math.min(m.maxScroll, this._pillTargetScroll + dir * m.stepPx));
        if (Math.abs(target - this._pillScroll) < 0.5)
            return;
        this._pillTargetScroll = target;
        if (this._pillScrollId) {
            GLib.source_remove(this._pillScrollId);
            this._pillScrollId = 0;
        }
        if (!this._animate) {
            this._pillScroll = target;
            this._syncHourNav();
            this._chart.queue_repaint();
            return;
        }
        const from = this._pillScroll;
        const startTime = GLib.get_monotonic_time();
        this._pillScrollId = GLib.timeout_add(GLib.PRIORITY_LOW, CHART_MORPH_TICK_MS, () => {
            const progress = Math.min(1, (GLib.get_monotonic_time() - startTime) / 220000);
            this._pillScroll = from + (target - from) * ease(progress);
            this._syncHourNav();
            this._chart.queue_repaint();
            if (progress >= 1) {
                this._pillScrollId = 0;
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    /** chart condition strip: 'off' | 'icons' | 'pills' */
    setConditions(mode) {
        this._conditions = ['off', 'icons', 'pills'].includes(mode) ? mode : 'icons';
        this._chart.queue_repaint();
    }

    /** where the strip rides: 'top' of chart | 'bottom' above the hours */
    setCondPos(pos) {
        this._condPos = pos === 'bottom' ? 'bottom' : 'top';
        this._chart.queue_repaint();
    }

    /** 12-hour AM/PM or 24-hour labels on the chart axis + city clock */
    setHourFormat(is24Hour) {
        if (this._is24Hour === !!is24Hour)
            return;
        this._is24Hour = !!is24Hour;
        this._chart.queue_repaint();
        this._tickClock();
        this._syncAqi();
    }

    /** 'Data text' emphasis: normal | bold | large | both -- the metric
     *  values, hour labels and the now label on the chart all at once */
    setTextEmph(mode) {
        const scale = mode === 'large' || mode === 'both' ? 1.18 : 1;
        const bold = mode === 'bold' || mode === 'both';
        if (this._textScale === scale && this._textBold === bold)
            return;
        this._textScale = scale;
        this._textBold = bold;
        this._chart.queue_repaint();
    }

    /** flat ink: drops the CSS emboss shadows (text + ghost buttons) */
    setEmboss(enabled) {
        this._emboss = enabled !== false;
        if (this._emboss)
            this._content.remove_style_class_name('aw-flat');
        else
            this._content.add_style_class_name('aw-flat');
    }

    /** Live sun shading for the current instant: altitude from the almanac
     *  (minute-accurate, every provider) -> glow peaks at the horizon
     *  crossing, solar is the 0..1 climb from sunrise through noon.
     *  Computed at PAINT time, not at fetch time: a menu opened a half-hour
     *  after the last refresh must still show where the sun actually is.
     *  Cached per minute -- the almanac's trig is cheap but per-frame
     *  re-solving is pointless when the sun moves 0.25 degrees a minute. */
    _sunShade() {
        if (this._day !== 0 || !this._sunCoords)
            return { glow: 0, solar: null };
        const minute = Math.floor(Date.now() / 60000);
        if (this._shadeCache.minute !== minute) {
            const [lat, lon] = this._sunCoords;
            const sun = sunGeometry(lat, lon, minute * 60000);
            let glow = 0;
            let solar = null;
            if (sun.altitude > -12 && sun.altitude < 12) {
                const near = 1 - Math.abs(sun.altitude) / 12;   // ±12 deg: nautical-ish band,
                glow = near * near * (3 - 2 * near);            // golden hues ~1 h each side
            }
            if (sun.sunrise !== null && sun.altitude > 0) {
                const f = (minute * 60000 - sun.sunrise) / (sun.sunset - sun.sunrise);
                solar = Math.sin(Math.PI * Math.min(1, Math.max(0, f)));
            }
            this._shadeCache = { minute, glow, solar };
        }
        return { glow: this._shadeCache.glow, solar: this._shadeCache.solar };
    }

    _bgAt(heightFraction, samplePoint) {
        if (this._style === 'accent')
            return this._paintDark() ? [0.185, 0.185, 0.19] : [0.96, 0.96, 0.97];
        const { glow, solar } = this._sunShade();
        const skyRgb = sampleSky(this._skyOpts.scene, this._skyOpts.night, heightFraction,
            glow, solar);
        let celestialBody = null;
        let distance = 0;
        if (samplePoint) {
            const [cardWidth, cardHeight] = this._content.get_size();
            celestialBody = bodyOf(this._skyOpts.scene, this._skyOpts.night,
                cardWidth || 330, cardHeight || 430, glow, solar);
            if (celestialBody)
                distance = Math.hypot(samplePoint.x * (cardWidth || 330) - celestialBody.x,
                    samplePoint.f * (cardHeight || 430) - celestialBody.y);
        }
        // disc over sky, scrim over both -- the paint order (ink-policy)
        return compositeGround(skyRgb, this._skyOpts.scrim, celestialBody, distance);
    }

    _bgUnderChart() {
        return this._bgAt(0.62);
    }

    /** state = {current, daily, hourly, currentIso, units, windy, effective,
     *           windKmh, updated, dark, shellDark, latitude, longitude} */
    render(state) {
        this._state = state;
        if (state.dark !== undefined)
            this._dark = state.dark;
        if (state.shellDark !== undefined)
            this._shellDark = state.shellDark;
        this._applyTheme();
        this._showBody(true);

        const { current, daily } = state;
        const { desc } = state.effective ?? sceneFor(current.code, current.isDay);
        // the big temp + condition line are (re)written by _syncHeader at the
        // end of render, so a selected future day survives refreshes
        this._desc = _(desc);

        // city clock ticks from the API timestamp (city timezone, not ours)
        this._cityEpochMs = state.currentIso ? Date.parse(state.currentIso) : 0;
        this._cityBaseTime = GLib.get_monotonic_time();
        this._tickClock();
        this._startCityClock();

        // no visible "updated" row -- keep it as the refresh button's
        // accessible name instead of visible clutter
        if (state.updated)
            this._refreshButton.set_accessible_name(
                `${_('Refresh forecast — updated')} ${state.updated.format('%H:%M')}`);

        this._buildAlerts();
        this._buildDayTiles();
        if (this._day >= daily.length)
            this._day = 0;
        this._syncAqi();
        this._applySelection();
        this._markTiles();
    }

    destroy() {
        if (this._morphId) {
            GLib.source_remove(this._morphId);
            this._morphId = 0;
        }
        if (this._pillScrollId) {
            GLib.source_remove(this._pillScrollId);
            this._pillScrollId = 0;
        }
        if (this._cityClockTimerId) {
            GLib.source_remove(this._cityClockTimerId);
            this._cityClockTimerId = 0;
        }
        this._skyArea.destroy();
        this.actor.destroy();
    }

    _selectDay(dayIndex) {
        if (dayIndex === this._day)
            return;
        this._day = dayIndex;
        if (this._pillScrollId) {
            GLib.source_remove(this._pillScrollId);
            this._pillScrollId = 0;
        }
        this._pillScroll = 0;
        this._pillTargetScroll = 0;
        this._markTiles();
        this._applySelection();
    }

    _selectMetric(key) {
        if (key === this._metric)
            return;
        this._metric = key;
        for (const [k, btn] of Object.entries(this._tabButtons)) {
            if (k === key)
                btn.add_style_class_name('aw-tab-active');
            else
                btn.remove_style_class_name('aw-tab-active');
        }
        this._applySelection();
    }

    /** Recompute chart series + sky for the current day/metric. */
    _applySelection() {
        const state = this._state;
        if (!state)
            return;
        this._syncHeader();
        this._syncAlerts();
        this._morphTo(this._chartValues());
        this._syncHourNav();
        this._updateSky();
        this._applyTileInk();          // day switch moves the glass tile and
        this._chart.queue_repaint();   // can swap the sampled sky
    }

    /** Big temp + condition text follow the selected day tile: Today shows
     *  the live observation ("Now: Sunny"), a future day shows that day's
     *  high and its general condition phrase ("Sun: Cloudy"). */
    _syncHeader() {
        const state = this._state;
        if (!state)
            return;
        if (this._day === 0) {
            this._temperatureLabel.set_text(fmtTemp(state.current.temp, state.units));
            this._descriptionLabel.set_text(`${_('Now')}: ${this._desc}`);
        } else {
            const dayData = state.daily[Math.min(this._day, state.daily.length - 1)];
            this._temperatureLabel.set_text(fmtTemp(dayData.tmax, state.units));
            this._descriptionLabel.set_text(
                `${_(dayName(dayData.date))}: ${_(sceneFor(dayData.code, true).desc)}`);
        }
        this._clockRow.visible = this._day === 0;
    }

    _chartValues() {
        const state = this._state;
        const field = { temp: 'temp', precip: 'precipProb', wind: 'wind' }[this._metric];
        const backfill = this._hourlyView === 'chart' ? undefined : 0;
        const hourlyIndices = state.hourly
            ? daySlice(state.hourly, state.daily, this._day, state.currentIso, backfill)
            : [];
        const units = state.units;
        this._pillData = state.hourly ? {
            temps: hourlyIndices.map(i => fmtTemp(state.hourly.temp[i] ?? 0, units)),
            precips: hourlyIndices.map(i => Math.round(state.hourly.precipProb[i] ?? 0)),
            winds: hourlyIndices.map(i => {
                const w = state.hourly.wind[i] ?? 0;
                const val = Math.round(units === 'imperial' ? w * 0.621371 : w);
                return `${val} ${units === 'imperial' ? 'mph' : 'km/h'}`;
            }),
        } : null;
        this._fmtValue = this._metric === 'temp'
            ? (i, v) => fmtTemp(v, units)
            : this._metric === 'precip'
                ? (i, v) => `${Math.round(v)}%`
                : (i, v) => `${Math.round(units === 'imperial' ? v * 0.621371 : v)}`;
        // wind stacks its unit under the digit (see chart.js two-line
        // values); temp/precip keep inline units -- '°'/'%' barely widen
        // a label and would only add vertical noise stacked
        this._fmtValueUnit = this._metric === 'wind'
            ? () => (units === 'imperial' ? 'mph' : 'km/h')
            : null;
        // day-stable label stride: every day's window spans all 24 hours,
        // so only the VALUE widths drift between days (a calm day of
        // single-digit mph vs a gusty double-digit one). Handing the chart
        // the whole forecast's formatted values keeps one rhythm per
        // metric -- the columns stop re-flowing as the user tabs days.
        const metricSeries = state.hourly ? state.hourly[field] : null;
        this._valueSamples = metricSeries
            ? [...new Set(metricSeries.filter(Number.isFinite)
                .map(v => this._fmtValue(0, v)))]
            : [];
        const times = state.hourly ? hourlyIndices.map(i => state.hourly.time[i]) : [];
        // rolling windows run past midnight after 10 PM: flag tomorrow's
        // labels with '*' so '5' can never be misread as 5 this morning
        const nextDayKey = times.length &&
            times[0].slice(0, 10) !== times[times.length - 1].slice(0, 10)
            ? times[times.length - 1].slice(0, 10) : '';
        this._fmtHour = i => hourLabel(times[i] ?? 'T00', this._is24Hour, nextDayKey);
        this._strip = null;
        if (state.hourly && hourlyIndices.length) {
            // isDay arrives with every real provider but may be absent
            // outright (fixtures, bare series): the sun-window fallback
            // answers a MISSING flag, never a hole in a present series
            const isDayFlags = state.hourly.isDay;
            const days = times.map((t, k) => {
                const flag = isDayFlags ? isDayFlags[hourlyIndices[k]] : undefined;
                if (flag !== undefined)
                    return flag;
                const h = Number(t.slice(11, 13)) || 0;
                return h >= 6 && h < 21;
            });
            this._strip = {
                scenes: hourlyIndices.map((i, k) => sceneFor(state.hourly.code[i], days[k]).scene),
                nights: days.map(d => !d),
                intensities: hourlyIndices.map(i => CODE_PRECIP_INTENSITY[state.hourly.code[i]] ?? null),
                variants: hourlyIndices.map(i => variantForCode(state.hourly.code[i])),
            };
        }
        // today's window starts 2 h early: the now marker sits that far in
        this._nowFrac = this._day === 0
            ? nowFracIn(state.hourly, hourlyIndices, state.currentIso) : null;
        // Tiles deliberately do NOT follow this window: a tile quotes
        // its calendar day (the provider's daily row, set at build
        // time), while only the chart rolls 24 h. Recomputing the
        // Today tile from these rolling hours once quoted tomorrow
        // afternoon's peak as today's high (issue #94).
        return hourlyIndices.map(i => state.hourly[field][i] ?? 0);
    }

    _updateSky() {
        const state = this._state;
        if (!state)
            return;
        let scene, night, code, temp;
        if (this._day === 0) {
            scene = (state.effective ?? sceneFor(state.current.code, state.current.isDay)).scene;
            night = !state.current.isDay;
            code = state.current.code;
            temp = state.current.temp;
        } else {
            const dayData = state.daily[this._day];
            scene = sceneFor(dayData.code, true).scene;
            night = false;
            code = dayData.code;
            temp = dayData.tmax;
        }
        this._skyOpts.scene = scene;
        this._skyOpts.night = night;
        this._skyOpts.code = code;
        this._skyOpts.temp = Number.isFinite(temp) ? temp : null;
        this._skyOpts.phase = Number.isFinite(state.phase) ? state.phase : null;
        this._sunCoords = Number.isFinite(state.latitude) && Number.isFinite(state.longitude)
            ? [state.latitude, state.longitude] : null;
        if (this._onSky)
            this._onSky(scene, night, this._skyOpts.temp);
        this._skyArea.queue_repaint();
    }

    _morphTo(targetValues) {
        if (this._morphId) {
            GLib.source_remove(this._morphId);
            this._morphId = 0;
        }
        // today's chart is the rolling 24 h window (2 h backfill, so up to
        // 26 points); every other day is the exact calendar slice (24).
        // morphPair resamples the old series onto the new grid so Today
        // morphs like its neighbours instead of snapping (the old
        // equal-length guard was the whole difference the users saw).
        const pair = (this._animate && this.actor.mapped)
            ? morphPair(this._shown, targetValues) : null;
        if (!pair) {
            this._shown = targetValues.slice();
            return;
        }
        const [from, to] = pair;
        // start on the resampled grid RIGHT NOW: a repaint landing
        // before the first morph tick would otherwise draw the old
        // series' length against the new strip (26-pt Today vs 24)
        this._shown = from.slice();
        const startTime = GLib.get_monotonic_time();
        this._morphId = GLib.timeout_add(GLib.PRIORITY_LOW, CHART_MORPH_TICK_MS, () => {
            const progress = Math.min(1, (GLib.get_monotonic_time() - startTime) / (CHART_MORPH_DURATION_MS * 1000));
            this._shown = lerp(from, to, ease(progress));
            this._chart.queue_repaint();
            if (progress >= 1) {
                this._morphId = 0;
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _buildDayTiles() {
        const { daily, units } = this._state;
        this._daysGrid.destroy_all_children();
        this._dayButtons = [];
        this._hoverDay = -1;                       // old crossings are stale
        this._dayLowLabels = [];
        this._tileIcons = [];
        const count = Math.min(daily.length, 8);
        for (let r = 0; r < count; r += 4) {
            const rowTiles = row('aw-days');
            for (let i = r; i < Math.min(r + 4, count); i++) {
                const dayItem = daily[i];
                const { scene } = sceneFor(dayItem.code, true);
                const btn = new St.Button({
                    style_class: 'aw-day',
                    can_focus: true,
                    x_expand: true,
                });
                const col = column('aw-day-col', {
                    x_expand: false, x_align: ACTOR_FILL,
                });
                const dayNameRow = new St.BoxLayout({
                    style_class: 'aw-day-namerow',
                    x_align: Clutter.ActorAlign.CENTER
                });
                dayNameRow.add_child(new St.Label({
                    text: i === 0 ? _('Today') : _(dayName(dayItem.date)),
                    style_class: 'aw-day-name',
                    x_align: Clutter.ActorAlign.CENTER
                }));
                col.add_child(dayNameRow);
                const icon = new WeatherIcon({
                    size: 26, animate: false,
                    time: STATIC_TIME,
                    dark: this._iconDark(), seed: i * 13 + 5,
                    groundLum: lumOf(this._bgAt(0.8))
                });
                this._tileIcons.push(icon);
                // canonical pose (shared with the chart strip): the WMO code
                // sets the severity tier, never the day's live precip/wind --
                // same code always paints the identical glyph
                icon.setScene(scene, {
                    intensity: CODE_PRECIP_INTENSITY[dayItem.code] ?? STRIP_PRECIP_INTENSITY[scene] ?? 0,
                    variant: variantForCode(dayItem.code),
                });
                col.add_child(icon);
                const hl = new St.BoxLayout({
                    style_class: 'aw-day-hl',
                    x_align: Clutter.ActorAlign.CENTER
                });
                const hiLabel = new St.Label({
                    text: fmtTemp(dayItem.tmax, units),
                    style_class: 'aw-day-hi'
                });
                hl.add_child(hiLabel);
                const lowLabel = new St.Label({
                    text: fmtTemp(dayItem.tmin, units),
                    style_class: 'aw-day-lo'
                });
                this._dayLowLabels.push(lowLabel);   // smart ink dims it slightly
                hl.add_child(lowLabel);
                col.add_child(hl);
                // severity dot: highest alert level overlapping this
                // calendar day (not the day-0 "everything" list rule),
                // overlaid in the top-right corner of the tile so the
                // day label stays dead-centre
                const dayLevel = Math.max(0, ...(this._state.alerts ?? [])
                    .filter(a => alertOverlapsDay(a, dayItem.date))
                    .map(a => a.level ?? 0));
                if (dayLevel > 0) {
                    const tileWrap = new St.Widget({
                        layout_manager: new Clutter.BinLayout(),
                        x_expand: true,
                        x_align: ACTOR_FILL,
                    });
                    col.x_expand = true;
                    tileWrap.add_child(col);
                    const dot = new St.Widget({
                        style_class: 'aw-day-dot',
                        x_expand: true,
                        y_expand: true,
                        x_align: Clutter.ActorAlign.END,
                        y_align: Clutter.ActorAlign.START,
                        translation_y: -8,
                    });
                    dot.set_style(`background-color: ${['', '#f5c542', '#f07f2e', '#e5484d'][dayLevel]};`);
                    tileWrap.add_child(dot);
                    const dayWord = { 1: _('Yellow'), 2: _('Orange'), 3: _('Red') }[dayLevel];
                    btn.set_accessible_name(
                        `${i === 0 ? _('Today') : _(dayName(dayItem.date))}, ${dayWord} ${_('advisory')}`);
                    btn.set_child(tileWrap);
                } else {
                    btn.set_child(col);
                }
                btn.connect('clicked', () => this._selectDay(i));
                // St.Button has no 'hovered' property -- hover is a
                // Clutter state flag CSS sees but JS notify never fires
                // for. Track the crossing events directly and re-run the
                // ink pass so a hovered glyph glows with its labels.
                btn.connect('event', (actor, event) => {
                    const type = event.type();
                    if (type === Clutter.EventType.ENTER)
                        this._hoverDay = i;
                    else if (type === Clutter.EventType.LEAVE && this._hoverDay === i)
                        this._hoverDay = -1;
                    else
                        return Clutter.EVENT_PROPAGATE;
                    this._applyTileInk();
                    return Clutter.EVENT_PROPAGATE;
                });
                rowTiles.add_child(btn);
                this._dayButtons.push(btn);
            }
            this._daysGrid.add_child(rowTiles);
        }
    }

    _markTiles() {
        this._dayButtons.forEach((btn, i) => {
            if (i === this._day)
                btn.add_style_class_name('aw-day-sel');
            else
                btn.remove_style_class_name('aw-day-sel');
        });
        this._applyTileInk();
    }

    _applyTileInk() {
        const solidDark = this._style === 'solid' && this._dark;
        for (const icon of this._tileIcons)
            icon.setDark(this._iconDark());
        this._placeholderIcon.setDark(this._iconDark());
        for (const [i, btn] of this._dayButtons.entries()) {
            const lowLabel = this._dayLowLabels[i];
            const icon = this._tileIcons[i];
            if (this._style === 'accent' || !this._state) {
                btn.set_style('');
                lowLabel.set_style('');
                icon.setPale(i === this._day || solidDark);
                // plain/accent card: no sampled sky, hand the referee back
                // its unsampled fallback (the light/dark chain setDark drives)
                icon.setGroundLum(-1);
                continue;
            }
            let bg = this._bgAt(0.9);              // tiles live at card foot
            const selected = i === this._day;      // selected: + tile glass
            const hovered = i === this._hoverDay;  // hovered: + hover glass
            if (selected)
                bg = compGlass(bg, this._paintDark());
            else if (hovered)
                bg = hoverGlass(bg, this._paintDark());
            const ink = pickInk(bg);
            btn.set_style(inkCss(ink));
            lowLabel.set_style(inkCss(ink, 0.82));
            // the glyph mirrors its label: wherever the tile's text
            // went light because the composited ground under this tile
            // is dark (night, rain paint, glass), the whole glyph joins
            // the glow family -- one verdict, drawn twice, never apart.
            // One glyph-only bar on top, hover or not: a soft glyph needs
            // more room than a hairline -- the glow body (WCAG ~0.62) and
            // the deep ink body (WCAG ~0.20) cross over around the
            // geometric middle of the grounds measured live: approved
            // pale scenes (hover slabs, dusk cards) sit at 0.18-0.23,
            // daytime overcast grounds at 0.39+. The bar is their
            // geometric mean, 0.30 -- NOTE lumOf is WCAG (gamma-corrected)
            // luminance, NOT a plain channel mean: an overcast foot at
            // rgb(155,170,186) reads 0.66 plain but only 0.39 here, and
            // a 0.62 threshold in this space silently kept every day
            // tile on the pale family (shipped v6 regression). Labels
            // keep their own verdict via pickInk. At or above the bar
            // the painter deepens clouds/water a tier (CLOUD_DEEP).
            icon.setPale(tileGlyphPale(bg, { selected, solidDark }));
            icon.setGroundLum(lumOf(bg));
        }
    }

    _applyTextInk() {
        const plain = this._style === 'accent' || !this._state;
        const setActorStyle = (actor, css) => {
            if (actor && actor._awInk !== css) {
                actor._awInk = css;
                actor.set_style(css);
            }
        };
        if (plain) {
            for (const actor of [this._temperatureLabel, this._descriptionLabel, this._cityLabel,
            this._clockLabel])
                setActorStyle(actor, '');
            for (const icon of this._ghostIcons)
                setActorStyle(icon, '');
            for (const btn of Object.values(this._tabButtons))
                setActorStyle(btn, '');
            return;
        }
        const halo = inkJudgeResult => this._emboss ? haloCss(inkJudgeResult) : '';
        const actorBox = actor => {
            try {
                const [cardX, cardY] = this._content.get_transformed_position();
                const [cardWidth, cardHeight] = this._content.get_size();
                const [actorX, actorY] = actor.get_transformed_position();
                const [actorWidth, actorHeight] = actor.get_size();
                if (!cardWidth || !cardHeight || !actorWidth || !actorHeight ||
                    !Number.isFinite(actorX + actorY + cardX + cardY))
                    return null;
                return [actorX - cardX, actorY - cardY, actorWidth, actorHeight];
            } catch {
                return null;   // stale allocation between relayouts
            }
        };
        const [cardWidth, cardHeight] = this._content.get_size();
        const idleTabs = Object.entries(this._tabButtons)
            .filter(([key]) => key !== this._metric);
        /* the grouping lives in ink-policy -- card-demo renders the SAME
         * verdicts into the goldens */
        const verdicts = chromeVerdicts({
            headerLeft: [this._temperatureLabel, this._descriptionLabel].map(actorBox),
            headerRight: [this._cityLabel, this._clockLabel].map(actorBox),
            tabActive: actorBox(this._tabButtons[this._metric]),
            tabsIdle: idleTabs.map(([, btn]) => actorBox(btn)),
        }, cardWidth, cardHeight,
            (fx, fy) => this._bgAt(fy, { f: fy, x: fx }),
            bg => compGlass(bg, this._paintDark()));
        const applyGroup = (result, actors) => {
            if (!result)
                return;
            const css = inkCss(result.ink) + halo(result);
            for (const actor of actors)
                setActorStyle(actor, css);
        };
        applyGroup(verdicts.headerLeft,
            [this._temperatureLabel, this._descriptionLabel]);
        applyGroup(verdicts.headerRight, [this._cityLabel, this._clockLabel]);
        const ghostJudgeResult = judgeInk(
            [].concat(...this._ghostIcons.map(icon => this._bgsOf(icon))));
        const glow = !this._emboss ? ''
            : ghostJudgeResult.ink === INK_DARK
                ? ' icon-shadow: 0 1px 3px rgba(255,255,255,0.7);'
                : ' icon-shadow: 0 1px 4px rgba(0,0,10,0.7);';
        for (const icon of this._ghostIcons)
            setActorStyle(icon, inkCss(ghostJudgeResult.ink) + glow);
        if (this._tabButtons)
            applyGroup(verdicts.tabActive, [this._tabButtons[this._metric]]);
        applyGroup(verdicts.tabsIdle, idleTabs.map(([, btn]) => btn));
    }

    _groupInk(bgs) {
        if (!bgs.length)
            return { ink: pickInk(this._bgUnderChart()), emboss: false };
        return judgeInk(bgs);
    }

    _bgsOf(actor) {
        const out = [];
        try {
            const [cardX, cardY] = this._content.get_transformed_position();
            const [cardWidth, cardHeight] = this._content.get_size();
            const [actorX, actorY] = actor.get_transformed_position();
            const [actorWidth, actorHeight] = actor.get_size();
            if (!cardWidth || !cardHeight || !actorWidth || !actorHeight ||
                !Number.isFinite(actorX + actorY + cardX + cardY))
                return out;   // unmapped/NaN allocation: nothing to judge
            for (const [fx, fy] of boxSampleFractions(
                [actorX - cardX, actorY - cardY, actorWidth, actorHeight],
                cardWidth, cardHeight))
                out.push(this._bgAt(fy, { f: fy, x: fx }));
        } catch {
            // stale allocation between relayouts: judge with what we have
        }
        return out;
    }

    /* what the CARD shows is not always what the system is: animated sky
     * is a self-contrasting painting, so it keeps the dark presentation in
     * light sessions too (no wash, white-biased ink, dark pills). The ink
     * judge still flips individual labels over bright sun/clouds. The
     * accent style paints no ground of its own -- it borrows the shell
     * popup surface, whose variant the session mode referees (a plain
     * light desktop keeps a dark shell), so it judges by _shellDark;
     * null (probe/demo drive, pre-variant shells) follows _dark. */
    _paintDark() {
        if (this._style === 'accent')
            return this._shellDark === null ? this._dark : this._shellDark;
        return this._style === 'animated' || this._dark;
    }

    /* day-tile + placeholder icons paint over the live sky but have no
     * backdrop sampler of their own -- _paintDark() is the THEME's mood,
     * which in animated style always says 'dark' and parks pale water
     * on a noon sky. Judge their palette from the composited ground
     * where they actually sit (sky + scrim + tile glass), with the very
     * verdict the labels get: lumOf is WCAG, and a plain-mean threshold
     * like 0.55 can never be reached by ordinary daylight, so every day
     * card counted as night and the glyphs stayed pale all afternoon.
     * Bright ground earns the dark-twin glyphs */
    _iconDark() {
        if (this._style === 'accent')
            return this._paintDark();
        return pickInk(this._bgAt(0.8)) !== INK_DARK;
    }

    _theme() {
        return this._paintDark() ? THEME_CONFIG.dark : THEME_CONFIG.light;
    }

    _applyTheme() {
        this._content.remove_style_class_name(THEME_CONFIG.dark.cls);
        this._content.remove_style_class_name(THEME_CONFIG.light.cls);
        this._content.add_style_class_name(this._theme().cls);
        this._syncScrim();
        // day-tile + placeholder icons paint their own weather scenes; tell
        // them the new background so pale glyphs (moon/snow/fog) stay visible
        for (const icon of this._tileIcons)
            icon.setDark(this._iconDark());
        this._placeholderIcon.setDark(this._iconDark());
        this._applyTileInk();          // selected-tile glass differs per theme
        this._skyArea.queue_repaint();
        this._chart.queue_repaint();
    }

    /* which wash rides over the background for the current menu style */
    _syncScrim() {
        this._skyOpts.scrim = this._style === 'solid' ? this._theme().scrimSolid : null;
    }

    _showBody(haveData) {
        this._main.visible = haveData;
        this._placeholderBox.visible = !haveData;
    }

    _tickClock() {
        if (!this._cityEpochMs) {
            this._clockLabel.set_text('');
            return;
        }
        const currentMs = this._cityEpochMs +
            Math.round((GLib.get_monotonic_time() - this._cityBaseTime) / 1000);
        const cityDate = new Date(currentMs);   // parsed+rendered in machine TZ: cancels out
        const minutesStr = String(cityDate.getMinutes()).padStart(2, '0');
        this._clockLabel.set_text(this._is24Hour
            ? `${cityDate.getHours()}:${minutesStr}`
            : `${cityDate.getHours() % 12 || 12}:${minutesStr} ${cityDate.getHours() < 12 ? 'AM' : 'PM'}`);
    }
}
