// citypage.js — per-city Sky-first panel over the window-wide animated
// sky: temperature hero, stale banner, advisories, 8-day selector,
// HourlyZone, selected-day details (with solar arc and live 32 px moon),
// live conditions, and provider attribution — all wearing adaptive ink
// judged worst-of-five-samples against the composited sky ground.

import Gtk from 'gi://Gtk?version=4.0';
import GObject from 'gi://GObject?version=2.0';
import Pango from 'gi://Pango?version=1.0';
import Adw from 'gi://Adw?version=1';
import { clock } from './clock.js';
import { _, N_, ngettext, fmt } from './i18n.js';
import { makeWeatherIcon } from './glyph.js';
import { sampleSky, bodyOf } from './sky.js';
import { CHART_SERIES } from './chart.js';
import { SOLID_SCRIM_DARK, SOLID_SCRIM_LIGHT } from './tokens.js';
import { resolveCanvasFont } from './fontname.js';
import { HourlyZone } from './hourlyzone.js';
import { judgeBoxes, judgeInk, lineInk, applyInk, lumOf } from './ink.js';
import { solarArcModel, makeSolarArcTile, makeMoonTile } from './astro.js';
import { cityWallMs, cityNowIso, cityNaiveToInstant, daySlice } from './timezone.js';
import { sunShade, moonPhase } from './almanac.js';
import { effectiveScene, precipIntensity, sceneFor, WINDY_THRESHOLD_KMH } from './wmo.js';
import {
    dayName, fmtTemp, fmtWind, fmtPressure, fmtVisibility, fmtPrecipRate,
    fmtPrecipTotal, fmtClock, fmtDayStamp, fmtLocalIso, compass,
    uvBand, relTime,
} from './format.js';
import { activeAlerts, alertsForDay, alertOverlapsDay, alertUrl } from './alerts.js';
import { ATTRIBUTION, formatAttribution } from './providers/contract.js';
import { locationLabel } from './geocode.js';
import { MY_LOCATION_ID } from './location.js';

// ANIMATED-SKY FURNITURE DOCTRINE (extension menu.js THEME_CONFIG): "the
// animated sky carries its own contrast — the ink judge reads the painted
// pixels — so it ALWAYS presents the dark treatment regardless of the
// system theme; only the solid style needs a per-theme wash." Fixed dark
// card/tile/tab tokens live ONLY in app/data/style.css; canvas tokens live
// in app/src/tokens.js. scripts/check-design-parity.py enforces this boundary.

const EM_DASH = '—';

const MONTHS = [
    N_('Jan'), N_('Feb'), N_('Mar'), N_('Apr'), N_('May'), N_('Jun'),
    N_('Jul'), N_('Aug'), N_('Sep'), N_('Oct'), N_('Nov'), N_('Dec'),
];

const SEVERITY_WORDS = {
    1: N_('Yellow'),
    2: N_('Orange'),
    3: N_('Red'),
};

const OM_MODEL_LABELS = {
    best_match: N_('Best match'),
    ecmwf_ifs: N_('ECMWF IFS'),
    ecmwf_ifs025: N_('ECMWF IFS 0.25°'),
    icon_seamless: N_('DWD ICON'),
    gfs_seamless: N_('NOAA GFS'),
    gem_global: N_('GEM global'),
    jma_seamless: N_('JMA'),
    ukmo_global_deterministic_10km: N_('UK Met Office'),
};

function statTile(title) {
    const titleLbl = new Gtk.Label({ label: title, xalign: 0, css_classes: ['stat-title'] });
    const valueLbl = new Gtk.Label({ label: EM_DASH, css_classes: ['stat-value'] });
    valueLbl.set_wrap(true);
    valueLbl.set_xalign(0);
    const box = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 2,
        css_classes: ['card', 'stat-tile'],
    });
    box.append(titleLbl);
    box.append(valueLbl);
    return { box, titleLbl, valueLbl };
}

function sectionHeading(title, note) {
    const box = new Gtk.Box({
        orientation: Gtk.Orientation.HORIZONTAL,
        spacing: 8,
        css_classes: ['section-heading'],
    });
    const titleLbl = new Gtk.Label({ label: title, xalign: 0, css_classes: ['section-title'] });
    box.append(titleLbl);
    let noteLbl = null;
    if (note) {
        noteLbl = new Gtk.Label({
            label: note,
            xalign: 0,
            hexpand: true,
            wrap: true,
            wrap_mode: Pango.WrapMode.WORD_CHAR,
            css_classes: ['section-note'],
        });
        box.append(noteLbl);
    }
    return { box, titleLbl, noteLbl };
}

function dateParts(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? '');
    return m ? { month: Number(m[2]), day: Number(m[3]) } : null;
}

function forecastRangeLabel(daily) {
    const first = dateParts(daily?.[0]?.date);
    const last = dateParts(daily?.at(-1)?.date);
    if (!first || !last) return '';
    return first.month === last.month
        ? `${first.day}–${last.day} ${_(MONTHS[first.month - 1])}`
        : `${first.day} ${_(MONTHS[first.month - 1])}–${last.day} ${_(MONTHS[last.month - 1])}`;
}

function preciseLocationLabel(city) {
    const region = locationLabel(city);
    const lat = `${Math.abs(city.latitude).toFixed(2)}°${city.latitude >= 0 ? 'N' : 'S'}`;
    const lon = `${Math.abs(city.longitude).toFixed(2)}°${city.longitude >= 0 ? 'E' : 'W'}`;
    return [region, `${lat}, ${lon}`].filter(Boolean).join(' · ');
}

function isFiniteNum(v) {
    return typeof v === 'number' && Number.isFinite(v);
}

// GJS freezes vfuncs at registration — the registerClass wrapper is mandatory.
// Subclass Gtk.Widget directly (no GtkLayoutManager) so GTK4 invokes our
// vfunc_size_allocate on every allocation/resize (Gtk.Box/Adw.Bin bypass
// vfunc_size_allocate in favor of their layout managers).
export const CityPage = GObject.registerClass({ gTypeName: 'WCityPage' },
class CityPage extends Gtk.Widget {
    city;

    #bus;
    #data = null;
    #lastError = null;
    #dayIndex = 0;
    #h12 = false;
    #dark = false;
    #layoutTier = 'wide';
    #ticker = 0;
    #rejudgeDebounce = 0;
    #rejudgeDelayMs = Infinity;
    #rejudgeCount = 0;
    #lastAllocW = 0;
    #lastAllocH = 0;
    #activeAlertsKey = '';
    #unsubs = [];
    #disposed = false;

    #glyphState = { scene: 'partly', night: false, phase: 0.62 };
    #skyScene = 'loading';
    #skyNight = false;
    #skyCode = null;
    #skyTemp = null;
    #moonPhase = 0.62;
    #fontName = '';
    #fontDescription = null;

    #stack; #overlay; #vadj; #topBand; #bottomBand;
    #busyBox; #busySpinner; #busyCaption;
    #coldErrorCopy; #coldErrorLabel; #coldErrorRetry;
    #errorBanner; #errorBannerLabel; #errorRetryBtn;
    #alertsSection; #alertsHead; #alertsTitle; #alertsList; #alertsMore;
    #alertRowWidgets = []; #expandedAlerts = new Set();
    #alertsSeedKey = ''; #showAllAlerts = false;
    #tempLabel; #cityLabel; #locLabel; #condLabel; #nowBadge;
    #clockLabel; #dateLabel; #updatedLabel; #heroSpinner;
    #hourlyZone;
    #forecastHead; #forecastHeadRow; #forecastTitle; #forecastNote; #forecastRange; #tilesFlow; #dayTiles = [];
    #detailsHead; #detailsHeading; #detailsFlow; #detailsTiles = {};
    #detailsToggle; #detailsExpanded = false; #detailsOrder = [];
    #currentHead; #currentStrip; #currentStripLabel;
    #tiles = {};
    #heroLeft; #heroRight; #statFlow;
    #footerLink;

    constructor(bus, city) {
        super({ hexpand: true, vexpand: true });
        this.city = city;
        this.#bus = bus;
        this.#h12 = Boolean(bus.env?.h12 ?? bus.locale?.h12 ?? false);
        this.#setFontName(bus.env?.fontName ?? '');
        try {
            this.#dark = Boolean(Adw.StyleManager.get_default()?.dark);
        } catch {
            this.#dark = false;
        }

        this.#stack = new Gtk.Stack({ vexpand: true, hexpand: true });
        const scroll = new Gtk.ScrolledWindow();
        scroll.set_policy(Gtk.PolicyType.NEVER, Gtk.PolicyType.AUTOMATIC);
        this.#vadj = scroll.get_vadjustment();
        scroll.set_child(this.#buildReady());
        this.#stack.add_named(scroll, 'ready');
        this.#stack.add_named(this.#buildBusy(), 'loading');
        this.#stack.add_named(this.#buildColdError(), 'error');

        // The animated sky is window-owned (MainWindow) so the sidebar and
        // panel share one continuous ground; this page is transparent
        // content over it and reports its scene + floor + scrim via skyView().
        this.#overlay = new Gtk.Overlay();
        this.#overlay.set_child(this.#stack);
        this.#overlay.set_parent(this);

        // ---- subscriptions ----------------------------------------------------
        this.#unsubs.push(
            bus.on('forecast-updated', (id, data) => {
                if (!this.#disposed && id === city.id) this.apply(data);
            }),
            bus.on('forecast-failed', (id, err) => {
                if (!this.#disposed && id === city.id) this.#showFailure(err);
            }),
            bus.on('forecast-status', (id, fetching) => {
                if (this.#disposed || id !== city.id) return;
                const busy = Boolean(fetching);
                this.#heroSpinner.visible = busy;
                if (busy && !this.#data)
                    this.#goLoading();
                else if (!busy && !this.#data)
                    this.#busySpinner.visible = false;
            }),
            bus.on('forecasts-invalidated', () => {
                if (this.#disposed) return;
                this.#heroSpinner.visible = false;
                this.#goLoading();
            }),
            bus.on('location-changed', () => {
                if (this.#disposed || this.city.id !== MY_LOCATION_ID) return;
                const updated = bus.location?.city?.();
                if (!updated) return;
                const moved = updated.latitude !== this.city.latitude
                    || updated.longitude !== this.city.longitude;
                this.city = updated;
                const label = this.#displayName();
                this.#cityLabel.label = label;
                this.#locLabel.label = preciseLocationLabel(this.city);
                this.#busyCaption.label = fmt(
                    _('{city} · first load, nothing cached yet'), { city: label });
                if (moved && !bus.forecasts?.getState?.(MY_LOCATION_ID)?.data)
                    this.#goLoading();
                else
                    this.#refreshCurrentStrip();
            }),
            bus.on('units-changed', () => { if (!this.#disposed && this.#data) this.apply(this.#data, true); }),
            bus.on('env-changed', env => {
                if (this.#disposed) return;
                this.setLocale({ h12: env?.h12 });
                if (this.#setFontName(env?.fontName ?? ''))
                    this.#refreshAstroTheme();
            }),
            bus.on('locale-props', p => { if (!this.#disposed) this.setLocale(p); }),
            bus.on('layout-changed', layout => { if (!this.#disposed) this.#applyLayout(layout); }),
            bus.on('config-changed', kind => {
                if (this.#disposed) return;
                if (kind === 'backdropStyle' || kind === 'animateSky' || kind === 'animateIcons'
                    || kind === 'skyFloor' || kind === 'skyFloorScene'
                    || kind === 'sky' || kind === 'animate') {
                    this.#applySkyMode();
                    this.#refreshAstroTheme();
                    this.#invalidateSky();
                } else if (kind === 'windyThresholdKmh') {
                    if (this.#data) this.apply(this.#data, true);
                } else if (kind === 'provider' || kind === 'omModel') {
                    this.#goLoading();
                }
            }),
        );

        // Re-judge ink on scroll (debounced 80 ms, one pass) and metric switch
        this.#vadj.connect('value-changed', () => this.#scheduleRejudge());
        this.#hourlyZone.connect('notify::metric', () => this.#scheduleRejudge(0));

        this.connect('map', () => {
            if (!this.#ticker) {
                this.#ticker = clock.setInterval(20_000, () => {
                    this.#tickClock();
                    this.#invalidateSky();
                });
                this.#tickClock();
            }
            this.#scheduleRejudge(0);
        });
        this.connect('unmap', () => {
            this.#stopTimers();
        });

        this.#applyLayout(bus.layout ?? { tier: 'wide', collapsed: false });
        this.#applySkyMode();

        const cached = bus.forecasts?.getState(city.id);
        this.#heroSpinner.visible = Boolean(cached?.fetching);
        if (cached?.data)
            this.apply(cached.data);
        else if (cached?.fetching)
            this.#goLoading();
        else if (cached?.error)
            this.#showFailure(cached.error);
        else
            this.#goLoading();
    }

    vfunc_get_request_mode() {
        return this.#overlay
            ? this.#overlay.get_request_mode()
            : Gtk.SizeRequestMode.CONSTANT_SIZE;
    }

    vfunc_measure(orientation, forSize) {
        if (this.#overlay && this.#overlay.should_layout())
            return this.#overlay.measure(orientation, forSize);
        return [0, 0, -1, -1];
    }

    /** Re-judge adaptive ink whenever the allocated width or height changes
     *  (replaces the dead notify::default-width hook on Gtk.Overlay). */
    vfunc_size_allocate(width, height, baseline) {
        if (this.#overlay && this.#overlay.should_layout())
            this.#overlay.allocate(width, height, baseline, null);
        if (width !== this.#lastAllocW || height !== this.#lastAllocH) {
            this.#lastAllocW = width;
            this.#lastAllocH = height;
            if (width > 0 && height > 0 && this.#skyOn && this.get_mapped())
                this.#scheduleRejudge(0);
        }
    }

    vfunc_dispose() {
        this.dispose();
        if (this.#overlay) {
            this.#overlay.unparent();
            this.#overlay = null;
        }
        super.vfunc_dispose();
    }

    get hasData() {
        return this.#data !== null;
    }

    get rejudgeCount() {
        return this.#rejudgeCount;
    }

    dispose() {
        this.#disposed = true;
        this.#stopTimers();
        this.#hourlyZone?.dispose?.();
        for (const off of this.#unsubs.splice(0))
            off();
    }

    #displayName() {
        const name = typeof this.city?.name === 'string' ? this.city.name.trim() : '';
        if (name) return name;
        return (this.city?.id === MY_LOCATION_ID || this.city?.pinned)
            ? _('My location')
            : '';
    }

    #stopTimers() {
        if (this.#ticker) {
            clock.clearInterval(this.#ticker);
            this.#ticker = 0;
        }
        if (this.#rejudgeDebounce) {
            clock.clearTimeout(this.#rejudgeDebounce);
            this.#rejudgeDebounce = 0;
            this.#rejudgeDelayMs = Infinity;
        }
    }

    // ---- sky state ---------------------------------------------------------------

    get #skyOn() { return this.#bus.config.backdropStyle === 'animated'; }
    get #skySolid() { return this.#bus.config.backdropStyle === 'solid'; }

    #windyThreshold() {
        const v = this.#bus.config?.windyThresholdKmh;
        return typeof v === 'number' && Number.isFinite(v) ? v : WINDY_THRESHOLD_KMH;
    }

    #setFontName(fontName) {
        const next = typeof fontName === 'string' ? fontName : '';
        if (next === this.#fontName && this.#fontDescription) return false;
        this.#fontName = next;
        this.#fontDescription = resolveCanvasFont(next).description;
        return true;
    }

    #astroThemeOpts() {
        return {
            mode: this.#bus.config?.backdropStyle ?? 'animated',
            dark: this.#dark,
            fontDescription: this.#fontDescription,
        };
    }

    #refreshAstroTheme() {
        const theme = this.#astroThemeOpts();
        this.#detailsTiles.daylight?.update(null, theme);
        this.#detailsTiles.moon?.update(null, theme);
    }

    #skyView() {
        // Almanac contract (design-doc.md §4.5): sunShade always takes UTC ms.
        const { glow, solar } = sunShade(this.city.id, this.city.latitude,
            this.city.longitude, clock.now());
        const cfg = this.#bus.config;
        const scrim = cfg.backdropStyle === 'solid'
            ? (this.#dark ? SOLID_SCRIM_DARK : SOLID_SCRIM_LIGHT)
            : null;
        return {
            scene: this.#skyScene,
            night: this.#skyNight,
            code: this.#skyCode,
            temp: this.#skyTemp,
            phase: this.#moonPhase,
            glow, solar,
            floor: Boolean(cfg.skyFloor),
            floorScene: cfg.skyFloorScene ?? 'auto',
            scrim,
        };
    }

    /** Scene for MainWindow's shared whole-window sky backdrop. */
    skyView() {
        return this.#skyView();
    }

    #invalidateSky() {
        if (this.#bus.config.backdropStyle !== 'accent')
            this.#bus.emit('sky-invalidated', this.city.id);
    }

    /** Composited ground rgb at page-space px (sky + celestial disc). */
    #groundAtPx(x, y, W, H) {
        const v = this.#skyView();
        let rgb = sampleSky(v.scene, v.night, y / Math.max(1, H), v.glow, v.solar);
        const body = bodyOf(v.scene, v.night, W, H, v.glow, v.solar, v.phase);
        if (body) {
            const d = Math.hypot(x - body.x, y - body.y);
            if (d < body.r + body.soft) {
                const fall = 1 - Math.max(0, d - body.r) / body.soft;
                rgb = rgb.map((c, i) => c + (body.col[i] - c) * fall * body.max);
            }
        }
        return rgb;
    }

    /** Window-space box [x,y,w,h] of a mapped widget relative to the root window,
     *  so samples line up with MainWindow's whole-window sky even when scrolled. */
    #boxOf(widget) {
        const root = this.get_root();
        if (!root || !widget || !widget.get_mapped()) return null;
        const a = widget.get_allocation();
        if (a.width <= 1 || a.height <= 1) return null;
        const [ok, x, y] = widget.translate_coordinates(root, 0, 0);
        if (!ok || !Number.isFinite(x) || !Number.isFinite(y)) return null;
        return [x, y, a.width, a.height];
    }

    #scheduleRejudge(debounceMs = 80) {
        if (this.#rejudgeDebounce) {
            if (debounceMs >= this.#rejudgeDelayMs) return;
            clock.clearTimeout(this.#rejudgeDebounce);
            this.#rejudgeDebounce = 0;
        }
        this.#rejudgeDelayMs = debounceMs;
        this.#rejudgeDebounce = clock.setTimeout(debounceMs, () => {
            this.#rejudgeDebounce = 0;
            this.#rejudgeDelayMs = Infinity;
            this.#rejudge();
        });
    }

    #rejudge() {
        if (!this.#skyOn || !this.get_mapped()) return;
        const frame = this.get_root() ?? this.#overlay;
        const W = frame.get_width(), H = frame.get_height();
        if (W < 50 || H < 50) return;

        const bgPoint = (fx, fy) => this.#groundAtPx(fx * W, fy * H, W, H);
        const judge = (widgets, comp) => {
            const boxes = widgets.map(w => this.#boxOf(w)).filter(Boolean);
            if (!boxes.length) return null;
            return judgeBoxes(boxes, W, H, bgPoint, comp);
        };
        const raw = rgb => rgb;
        const on = true;
        const activePage = this.#stack.visible_child_name;

        if (activePage === 'loading') {
            applyInk(this.#busyBox, judge([this.#busyBox], raw), on);
            this.#rejudgeCount++;
            return;
        }
        if (activePage === 'error') {
            applyInk(this.#coldErrorCopy, judge([this.#coldErrorCopy], raw), on);
            this.#rejudgeCount++;
            return;
        }

        applyInk(this.#heroLeft, judge([this.#heroLeft], raw), on);
        applyInk(this.#heroRight, judge([this.#heroRight], raw), on);
        if (this.#alertsSection.visible)
            applyInk(this.#alertsHead, judge([this.#alertsHead], raw), on);
        applyInk(this.#forecastHead, judge([this.#forecastHead], raw), on);
        applyInk(this.#detailsHead, judge([this.#detailsHead], raw), on);
        applyInk(this.#currentHead, judge([this.#currentHead], raw), on);
        applyInk(this.#footerLink, judge([this.#footerLink], raw), on);

        // Stat cards: fixed dark-glass furniture — strip verdict classes.
        applyInk(this.#statFlow, null, false);
        applyInk(this.#detailsFlow, null, false);
        applyInk(this.#currentStrip, null, false);

        const { tabs, summary, chart } = this.#hourlyZone.inkGroups();
        applyInk(summary, judge([summary], raw), on);
        applyInk(tabs, judge([tabs], raw), on);

        const chartBox = this.#boxOf(chart);
        if (chartBox) {
            const [bx, by, bw, bh] = chartBox;
            const bgs = [];
            for (let fy = 0.08; fy <= 0.95; fy += 0.145)
                for (let fx = 0.08; fx <= 0.95; fx += 0.145)
                    bgs.push(raw(this.#groundAtPx(bx + fx * bw, by + fy * bh, W, H)));
            const series = {};
            for (const k of Object.keys(CHART_SERIES))
                series[k] = lineInk(CHART_SERIES[k].rgb, bgs);
            this.#hourlyZone.applyJudgedInk({ fgRgb: judgeInk(bgs).ink, seriesRgb: series });
        }

        this.#rejudgeCount++;
    }

    /** (chart-local px,py) -> composited sky luminance, for the strip's
     * per-glyph pale verdict. Null when the sky is off (fallback palettes). */
    #chartGroundLum(px, py) {
        if (!this.#skyOn) return null;
        const { chart } = this.#hourlyZone.inkGroups();
        const box = this.#boxOf(chart);
        const frame = this.get_root() ?? this.#overlay;
        const W = frame.get_width(), H = frame.get_height();
        if (!box || W < 50 || H < 50) return null;
        return lumOf(this.#groundAtPx(box[0] + px, box[1] + py, W, H));
    }

    // ---- layout responsiveness ----------------------------------------------------

    #applyLayout(layout) {
        const tier = layout?.tier === 'medium' || layout?.tier === 'narrow'
            ? layout.tier : 'wide';
        this.#layoutTier = tier;
        const wide = tier === 'wide';
        const narrow = tier === 'narrow';

        if (this.#tilesFlow) {
            this.#tilesFlow.set_max_children_per_line(wide ? 8 : 4);
            this.#tilesFlow.set_min_children_per_line(1);
        }
        if (this.#statFlow) {
            this.#statFlow.set_max_children_per_line(wide ? 4 : 2);
            this.#statFlow.set_min_children_per_line(1);
        }
        if (this.#topBand) {
            this.#topBand.margin_top = narrow ? 56 : 30;
            this.#topBand.margin_start = narrow ? 16 : 22;
            this.#topBand.margin_end = narrow ? 16 : 58;
        }
        if (this.#bottomBand) {
            this.#bottomBand.margin_start = narrow ? 16 : 22;
            this.#bottomBand.margin_end = narrow ? 16 : 22;
        }
        if (this.#forecastHead && this.#forecastHeadRow && this.#forecastNote && this.#forecastTitle) {
            const parent = this.#forecastNote.get_parent();
            if (narrow) {
                if (parent !== this.#forecastHead) {
                    parent?.remove(this.#forecastNote);
                    this.#forecastHead.append(this.#forecastNote);
                }
                this.#forecastTitle.hexpand = true;
            } else {
                if (parent !== this.#forecastHeadRow) {
                    parent?.remove(this.#forecastNote);
                    this.#forecastHeadRow.insert_child_after(this.#forecastNote, this.#forecastTitle);
                }
                this.#forecastTitle.hexpand = false;
            }
        }
        if (this.#locLabel) {
            if (narrow) {
                this.#locLabel.set_wrap(true);
                this.#locLabel.set_wrap_mode(Pango.WrapMode.WORD_CHAR);
                this.#locLabel.set_ellipsize(Pango.EllipsizeMode.NONE);
                this.#locLabel.set_lines(2);
            } else {
                this.#locLabel.set_wrap(false);
                this.#locLabel.set_ellipsize(Pango.EllipsizeMode.END);
                this.#locLabel.set_lines(-1);
            }
        }
        if (this.get_mapped())
            this.#scheduleRejudge(0);
    }

    // ---- construction -------------------------------------------------------------

    #buildReady() {
        const clamp = new Adw.Clamp({ maximum_size: 780, tightening_threshold: 620 });
        // THREE bands: a padded top column, the FULL-BLEED HourlyZone,
        // and a padded bottom column.
        const outer = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 0 });
        const top = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 0,
            margin_top: 30, margin_start: 22, margin_end: 58,
        });
        const bottom = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 0,
            margin_top: 30, margin_bottom: 14,
            margin_start: 22, margin_end: 22,
        });
        this.#topBand = top;
        this.#bottomBand = bottom;
        outer.append(top);
        clamp.set_child(outer);

        // hero --------------------------------------------------------------------
        const hero = new Gtk.Box({ orientation: Gtk.Orientation.HORIZONTAL, spacing: 10 });
        this.#heroLeft = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            valign: Gtk.Align.START,
            hexpand: true,
        });
        this.#tempLabel = new Gtk.Label({ label: EM_DASH, xalign: 0, css_classes: ['hero-temp'] });
        this.#cityLabel = new Gtk.Label({
            label: this.#displayName(), xalign: 0, css_classes: ['hero-city'],
        });
        this.#cityLabel.set_ellipsize(3);
        this.#locLabel = new Gtk.Label({
            label: preciseLocationLabel(this.city),
            xalign: 0, css_classes: ['hero-loc'],
        });
        this.#locLabel.set_ellipsize(Pango.EllipsizeMode.END);
        const condRow = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 6,
            margin_top: 6,
        });
        this.#nowBadge = new Gtk.Label({
            label: _('NOW'),
            css_classes: ['now-badge'],
            visible: false,
            valign: Gtk.Align.CENTER,
            tooltip_text: _('Hero shows current conditions while a future day is previewed'),
        });
        this.#condLabel = new Gtk.Label({
            xalign: 0, css_classes: ['hero-cond'],
        });
        this.#condLabel.set_ellipsize(3);
        condRow.append(this.#nowBadge);
        condRow.append(this.#condLabel);
        this.#heroLeft.append(this.#tempLabel);
        this.#heroLeft.append(this.#cityLabel);
        this.#heroLeft.append(this.#locLabel);
        this.#heroLeft.append(condRow);
        hero.append(this.#heroLeft);

        this.#heroRight = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            valign: Gtk.Align.START,
            halign: Gtk.Align.END,
            spacing: 2,
        });
        this.#clockLabel = new Gtk.Label({ label: '--:--', xalign: 1, css_classes: ['hero-clock'] });
        this.#dateLabel = new Gtk.Label({ label: '', xalign: 1, css_classes: ['hero-date'] });
        const updatedRow = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 6,
            halign: Gtk.Align.END,
            margin_top: 6,
        });
        this.#heroSpinner = new Adw.Spinner({ visible: false });
        this.#updatedLabel = new Gtk.Label({ label: '', css_classes: ['hero-updated'] });
        updatedRow.append(this.#heroSpinner);
        updatedRow.append(this.#updatedLabel);
        this.#heroRight.append(this.#clockLabel);
        this.#heroRight.append(this.#dateLabel);
        this.#heroRight.append(updatedRow);
        hero.append(this.#heroRight);
        top.append(hero);

        // stale-data banner (refresh failed, cached data stays interactive) ---------
        this.#errorBanner = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 10,
            margin_top: 14,
            css_classes: ['card', 'warning-banner'],
            visible: false,
        });
        this.#errorBanner.append(new Gtk.Image({
            icon_name: 'dialog-warning-symbolic',
            valign: Gtk.Align.CENTER,
        }));
        this.#errorBannerLabel = new Gtk.Label({
            label: '', xalign: 0, hexpand: true, wrap: true, valign: Gtk.Align.CENTER,
        });
        this.#errorBanner.append(this.#errorBannerLabel);
        this.#errorRetryBtn = new Gtk.Button({
            label: _('Retry'),
            valign: Gtk.Align.CENTER,
            css_classes: ['stale-retry'],
            tooltip_text: _('Retry refreshing this forecast'),
        });
        this.#errorRetryBtn.connect('clicked',
            () => this.#bus.emit('request-refresh', this.city.id));
        this.#errorBanner.append(this.#errorRetryBtn);
        top.append(this.#errorBanner);

        // advisories ----------------------------------------------------------------
        this.#alertsSection = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 8,
            margin_top: 24,
            visible: false,
        });
        const alertsHeading = sectionHeading(_('Advisories'),
            _('active and starting within 48 h'));
        this.#alertsHead = alertsHeading.box;
        this.#alertsTitle = alertsHeading.titleLbl;
        this.#alertsSection.append(this.#alertsHead);
        this.#alertsList = new Gtk.ListBox({ css_classes: ['boxed-list', 'alerts-list'] });
        this.#alertsList.set_selection_mode(Gtk.SelectionMode.NONE);
        this.#alertsSection.append(this.#alertsList);
        this.#alertsMore = new Gtk.Button({
            label: '', halign: Gtk.Align.START,
            css_classes: ['flat', 'alerts-more'], visible: false,
        });
        this.#alertsMore.connect('clicked', () => {
            this.#showAllAlerts = true;
            this.#syncAlerts();
            this.#scheduleRejudge(0);
        });
        this.#alertsSection.append(this.#alertsMore);
        top.append(this.#alertsSection);

        // 8-day selector ------------------------------------------------------------
        const forecastSection = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 8,
            margin_top: 32,
            css_classes: ['forecast-section'],
        });
        const forecastHeading = sectionHeading(_('8-day forecast'),
            _('Select a day to preview its sky and hours'));
        this.#forecastHeadRow = forecastHeading.box;
        this.#forecastTitle = forecastHeading.titleLbl;
        this.#forecastNote = forecastHeading.noteLbl;
        this.#forecastRange = new Gtk.Label({
            label: '', xalign: 1, css_classes: ['section-note', 'forecast-range'],
        });
        this.#forecastHeadRow.append(this.#forecastRange);
        this.#forecastHead = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 2,
        });
        this.#forecastHead.append(this.#forecastHeadRow);
        forecastSection.append(this.#forecastHead);
        this.#tilesFlow = new Gtk.FlowBox();
        this.#tilesFlow.set_selection_mode(Gtk.SelectionMode.NONE);
        this.#tilesFlow.set_homogeneous(true);
        this.#tilesFlow.set_min_children_per_line(1);
        this.#tilesFlow.set_max_children_per_line(8);
        this.#tilesFlow.set_row_spacing(4);
        this.#tilesFlow.set_column_spacing(5);
        forecastSection.append(this.#tilesFlow);
        top.append(forecastSection);

        // FULL-BLEED hourly zone (unchanged interface) ------------------------------
        this.#hourlyZone = new HourlyZone(this.#bus);
        outer.append(this.#hourlyZone);
        outer.append(bottom);

        // selected-day details ------------------------------------------------------
        const detailsHeading = sectionHeading(_("Today's details"), _('Daily forecast'));
        this.#detailsHead = detailsHeading.box;
        this.#detailsHeading = detailsHeading.titleLbl;
        bottom.append(this.#detailsHead);
        this.#detailsFlow = new Gtk.FlowBox({ margin_top: 8 });
        this.#detailsFlow.set_selection_mode(Gtk.SelectionMode.NONE);
        this.#detailsFlow.set_homogeneous(true);
        this.#detailsFlow.set_min_children_per_line(1);
        this.#detailsFlow.set_max_children_per_line(2);
        this.#detailsFlow.set_row_spacing(10);
        this.#detailsFlow.set_column_spacing(10);
        this.#detailsFlow.set_sort_func((a, b) =>
            this.#detailRank(a) - this.#detailRank(b));
        for (const [key, title] of [
            ['feels', _('Feels-like high / low')],
            ['precipTotal', _('Precipitation total')],
            ['windMax', _('Wind max · gusts')],
            ['uvMax', _('UV max')],
        ]) {
            const t = statTile(title);
            this.#detailsTiles[key] = t;
            this.#detailsFlow.insert(t.box, -1);
        }
        const daylightTile = makeSolarArcTile();
        this.#detailsTiles.daylight = daylightTile;
        this.#detailsFlow.insert(daylightTile.box, -1);

        const moonTile = makeMoonTile();
        this.#detailsTiles.moon = moonTile;
        this.#detailsFlow.insert(moonTile.box, -1);

        bottom.append(this.#detailsFlow);
        this.#detailsToggle = new Gtk.Button({
            label: _('More details'),
            halign: Gtk.Align.START,
            margin_top: 10,
            css_classes: ['details-toggle'],
        });
        this.#detailsToggle.connect('clicked', () => {
            this.#detailsExpanded = !this.#detailsExpanded;
            this.#detailsToggle.label = this.#detailsExpanded
                ? _('Fewer details') : _('More details');
            this.#updateDetailsVisibility();
            this.#scheduleRejudge(0);
        });
        bottom.append(this.#detailsToggle);

        // current conditions --------------------------------------------------------
        const currentHeading = sectionHeading(_('Current conditions'), _('Live conditions'));
        this.#currentHead = currentHeading.box;
        this.#currentHead.set_margin_top(24);
        bottom.append(this.#currentHead);
        this.#currentStripLabel = new Gtk.Label({
            label: '', xalign: 0, wrap: true, css_classes: ['current-strip-label'],
        });
        this.#currentStrip = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            margin_top: 8,
            css_classes: ['card', 'current-strip'],
            visible: false,
        });
        this.#currentStrip.append(this.#currentStripLabel);
        bottom.append(this.#currentStrip);
        this.#statFlow = new Gtk.FlowBox({ margin_top: 8, css_classes: ['current-grid'] });
        this.#statFlow.set_selection_mode(Gtk.SelectionMode.NONE);
        this.#statFlow.set_homogeneous(true);
        this.#statFlow.set_min_children_per_line(1);
        this.#statFlow.set_max_children_per_line(4);
        this.#statFlow.set_row_spacing(10);
        this.#statFlow.set_column_spacing(10);
        for (const [key, title] of [
            ['wind', _('Wind · gusts')], ['humidity', _('Humidity')],
            ['pressure', _('Pressure')], ['uv', _('UV index')],
            ['visibility', _('Visibility')], ['precip', _('Precipitation')],
            ['dew', _('Dew point')], ['cloud', _('Cloud cover')],
        ]) {
            const t = statTile(title);
            this.#statFlow.insert(t.box, -1);
            this.#tiles[key] = t.valueLbl;
        }
        bottom.append(this.#statFlow);

        // attribution footer (text & link from meta.attributionId) ------------------
        this.#footerLink = new Gtk.LinkButton({
            uri: ATTRIBUTION['open-meteo'].url,
            label: formatAttribution('open-meteo'),
            css_classes: ['flat', 'caption', 'attribution-footer'],
            halign: Gtk.Align.CENTER,
            margin_top: 24,
        });
        this.#configureFooterWrap();
        bottom.append(this.#footerLink);
        return clamp;
    }

    #configureFooterWrap() {
        const child = this.#footerLink?.get_child?.();
        if (child instanceof Gtk.Label) {
            child.set_wrap(true);
            child.set_justify(Gtk.Justification.CENTER);
        }
    }

    #buildBusy() {
        const box = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 10,
            valign: Gtk.Align.CENTER,
            halign: Gtk.Align.CENTER,
            margin_start: 24,
            margin_end: 24,
        });
        box.set_name('busy-page');
        this.#busyBox = box;
        this.#busySpinner = new Adw.Spinner({
            width_request: 32,
            height_request: 32,
            halign: Gtk.Align.CENTER,
            visible: false,
        });
        box.append(this.#busySpinner);
        box.append(new Gtk.Label({
            label: _('Fetching the forecast…'),
            css_classes: ['title-4'],
            justify: Gtk.Justification.CENTER,
            wrap: true,
        }));
        this.#busyCaption = new Gtk.Label({
            label: fmt(_('{city} · first load, nothing cached yet'), { city: this.#displayName() }),
            css_classes: ['hero-cond'],
            justify: Gtk.Justification.CENTER,
            wrap: true,
        });
        box.append(this.#busyCaption);
        return box;
    }

    #buildColdError() {
        const box = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 12,
            valign: Gtk.Align.CENTER,
            halign: Gtk.Align.CENTER,
            margin_start: 24,
            margin_end: 24,
        });
        box.set_name('cold-error-page');
        box.append(makeWeatherIcon(64, () => ({ scene: 'error' }), () => false));

        // Keep copy separate from the suggested-action button so judged dark ink
        // never overrides the button's white-on-accent label.
        this.#coldErrorCopy = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 6,
            halign: Gtk.Align.CENTER,
        });
        this.#coldErrorCopy.append(new Gtk.Label({
            label: _('Could not reach the weather service.'),
            css_classes: ['title-3'],
            justify: Gtk.Justification.CENTER,
            wrap: true,
        }));
        this.#coldErrorLabel = new Gtk.Label({
            label: _('Check your connection, then try again.'),
            css_classes: ['hero-cond'],
            justify: Gtk.Justification.CENTER,
            wrap: true,
        });
        this.#coldErrorCopy.append(this.#coldErrorLabel);
        box.append(this.#coldErrorCopy);

        this.#coldErrorRetry = new Gtk.Button({
            label: _('Try Again'),
            halign: Gtk.Align.CENTER,
            css_classes: ['suggested-action'],
        });
        this.#coldErrorRetry.connect('clicked', () => {
            if (!this.#data)
                this.#goLoading();
            this.#bus.emit('request-refresh', this.city.id);
        });
        box.append(this.#coldErrorRetry);

        box.append(new Gtk.Label({
            label: _('Ctrl+R also retries'),
            css_classes: ['hero-updated'],
            justify: Gtk.Justification.CENTER,
        }));
        return box;
    }

    // ---- sky mode on/off -----------------------------------------------------------

    #applySkyMode() {
        const animated = this.#skyOn;
        const solid = this.#skySolid;
        const { tabs, summary } = this.#hourlyZone.inkGroups();

        if (animated) {
            this.add_css_class('sky-on');
            this.remove_css_class('sky-solid');
            this.#hourlyZone.setGroundSampler((x, y) => this.#chartGroundLum(x, y));
            this.#scheduleRejudge(0);
        } else {
            this.remove_css_class('sky-on');
            if (solid) this.add_css_class('sky-solid');
            else this.remove_css_class('sky-solid');

            for (const w of [
                this.#heroLeft, this.#heroRight,
                this.#alertsHead, this.#forecastHead,
                this.#detailsHead, this.#currentHead,
                this.#statFlow, this.#detailsFlow, this.#currentStrip,
                this.#footerLink, this.#busyBox, this.#coldErrorCopy,
                summary, tabs,
            ])
                applyInk(w, null, false);
            for (const t of this.#dayTiles) {
                applyInk(t.btn, null, false);
                if (t.glyphState.pale) {
                    t.glyphState.pale = false;
                    t.icon.queue_draw();
                }
            }
            this.#hourlyZone.applyJudgedInk({ fgRgb: null, seriesRgb: null });
            this.#hourlyZone.setGroundSampler(null);
        }
    }

    // ---- state updates ------------------------------------------------------------

    setLocale({ h12 }) {
        this.#h12 = !!h12;
        this.#tickClock();
        if (this.#data) {
            const day = this.#data.daily[Math.min(this.#dayIndex, this.#data.daily.length - 1)];
            if (day) this.#updateDayDetails(day, this.#bus.config.units);
            this.#buildAlerts();
        }
    }

    set dark(v) {
        this.#dark = Boolean(v);
        this.#hourlyZone.dark = this.#dark;
        this.#refreshAstroTheme();
        this.#scheduleRejudge(0);
    }

    #syncSkyScene() {
        if (!this.#data) return;
        if (this.#dayIndex > 0 && this.#data.daily[this.#dayIndex]) {
            const day = this.#data.daily[this.#dayIndex];
            const code = day.code;
            const info = sceneFor(code, true);
            this.#skyScene = info.scene;
            this.#skyNight = false;
            this.#skyCode = code;
            this.#skyTemp = isFiniteNum(day.tmax) ? day.tmax : null;
        } else {
            const eff = effectiveScene(this.#data.current, this.#windyThreshold());
            this.#skyScene = eff.scene;
            this.#skyNight = eff.night;
            this.#skyCode = this.#data.current.code;
            this.#skyTemp = isFiniteNum(this.#data.current.temp)
                ? this.#data.current.temp : null;
        }
    }

    #goLoading() {
        const alreadyLoading = this.#data === null
            && this.#lastError === null
            && this.#dayIndex === 0
            && !this.#errorBanner.visible
            && this.#skyScene === 'loading'
            && !this.#skyNight
            && this.#skyCode === null
            && this.#skyTemp === null
            && this.#busySpinner.visible
            && this.#stack.visible_child_name === 'loading';
        this.#data = null;
        this.#lastError = null;
        this.#dayIndex = 0;
        this.#errorBanner.visible = false;
        this.#skyScene = 'loading';
        this.#skyNight = false;
        this.#skyCode = null;
        this.#skyTemp = null;
        this.#busySpinner.visible = true;
        this.#stack.visible_child_name = 'loading';
        if (alreadyLoading) return;
        this.#invalidateSky();
        this.#scheduleRejudge(0);
    }

    #updateAttribution(meta) {
        const attrId = meta?.attributionId ?? 'open-meteo';
        const entry = ATTRIBUTION[attrId] ?? ATTRIBUTION['open-meteo'];
        const reqModel = meta?.requestedOmModel;
        const modelLabel = reqModel && OM_MODEL_LABELS[reqModel]
            ? _(OM_MODEL_LABELS[reqModel])
            : (reqModel || _('Selected model'));
        this.#footerLink.label = formatAttribution(attrId, { model: modelLabel });
        this.#footerLink.uri = entry.url;
        this.#configureFooterWrap();
    }

    apply(data, silent = false) {
        this.#data = data;
        this.#lastError = null;
        this.#busySpinner.visible = false;
        const c = data.current;
        const units = this.#bus.config.units;
        const scene = effectiveScene(c, this.#windyThreshold());
        const mp = moonPhase(clock.now());
        this.#moonPhase = mp.phase;
        this.#glyphState = {
            scene: scene.scene,
            night: scene.night,
            intensity: precipIntensity(c.code),
            variant: scene.variant ?? null,
            phase: mp.phase,
        };
        this.#syncSkyScene();

        this.#tempLabel.label = fmtTemp(c.temp, units);
        this.#cityLabel.label = this.#displayName();
        this.#locLabel.label = preciseLocationLabel(this.city);
        this.#condLabel.label = isFiniteNum(c.feels)
            ? fmt(_('{desc} · Feels like {temp}'), {
                desc: scene.desc,
                temp: fmtTemp(c.feels, units),
            })
            : scene.desc;
        this.#forecastRange.label = forecastRangeLabel(data.daily);

        const windText = isFiniteNum(c.wind)
            ? `${fmtWind(c.wind, units)} ${compass(c.windDeg)}`.trim()
            : EM_DASH;
        this.#tiles.wind.label = isFiniteNum(c.gust)
            ? fmt(_('{wind}\ngusts {gust}'), { wind: windText, gust: fmtWind(c.gust, units) })
            : windText;
        this.#tiles.humidity.label = isFiniteNum(c.humidity) ? `${Math.round(c.humidity)}%` : EM_DASH;
        this.#tiles.pressure.label = fmtPressure(c.pressure, units);
        this.#tiles.visibility.label = fmtVisibility(c.visibility, units);
        this.#tiles.precip.label = fmtPrecipRate(c.precip, units);
        this.#tiles.dew.label = fmtTemp(c.dew, units);
        this.#tiles.cloud.label = isFiniteNum(c.cloud) ? `${Math.round(c.cloud)}%` : EM_DASH;
        this.#tiles.uv.label = isFiniteNum(c.uv)
            ? `${Math.round(c.uv)} · ${uvBand(c.uv).label}`
            : EM_DASH;

        this.#updateAttribution(data.meta);
        this.#refreshCurrentStrip();

        this.#errorBanner.visible = false;
        this.#buildAlerts();
        this.#buildDayTiles();
        this.#stack.visible_child_name = 'ready';
        this.#updatedLabel.label = isFiniteNum(data.fetchedAtWallMs)
            ? fmt(_('Updated {age}'), { age: relTime(data.fetchedAtWallMs) })
            : '';
        if (!silent) this.#tickClock();
        this.#invalidateSky();
        this.#scheduleRejudge(0);
    }

    #levelWord(alert) {
        const key = SEVERITY_WORDS[alert?.level];
        return key ? _(key) : '';
    }

    #alertWhen(alert) {
        const nowIso = this.#data?.tz ? cityNowIso(this.#data.tz) : '';
        const startDay = dayName(alert.startsAt.slice(0, 10));
        if (!alert.endsAt) {
            return alert.startsAt <= nowIso
                ? _('in effect now')
                : fmt(_('starts {day} {time}'), {
                    day: startDay,
                    time: fmtLocalIso(alert.startsAt, this.#h12),
                });
        }
        const endDay = dayName(alert.endsAt.slice(0, 10));
        if (alert.startsAt <= nowIso) {
            return fmt(_('now until {day} {time}'), {
                day: endDay,
                time: fmtLocalIso(alert.endsAt, this.#h12),
            });
        }
        if (alert.startsAt.slice(0, 10) === alert.endsAt.slice(0, 10)) {
            return fmt(_('starts {day} {start}–{end}'), {
                day: startDay,
                start: fmtLocalIso(alert.startsAt, this.#h12),
                end: fmtLocalIso(alert.endsAt, this.#h12),
            });
        }
        return fmt(_('starts {startDay} {startTime}, until {endDay} {endTime}'), {
            startDay,
            startTime: fmtLocalIso(alert.startsAt, this.#h12),
            endDay,
            endTime: fmtLocalIso(alert.endsAt, this.#h12),
        });
    }

    #activeCityAlerts() {
        const all = this.#data?.alerts ?? [];
        if (!all.length) return [];
        const nowIso = this.#data?.tz ? cityNowIso(this.#data.tz) : '';
        return activeAlerts(all, nowIso);
    }

    #buildAlerts() {
        this.#alertsList.remove_all();
        this.#alertRowWidgets = [];
        const rawAlerts = this.#data?.alerts ?? [];
        // Keep severe-first ordering defensively even for synthetic fixtures.
        const alerts = [...rawAlerts].sort((a, b) =>
            ((b.level ?? 0) - (a.level ?? 0))
            || (a.startsAt < b.startsAt ? -1 : a.startsAt > b.startsAt ? 1 : 0));
        const seedKey = alerts.map(a => a.id).join('|');
        if (seedKey !== this.#alertsSeedKey) {
            this.#alertsSeedKey = seedKey;
            this.#showAllAlerts = false;
            this.#expandedAlerts.clear();
        }
        for (const alert of alerts) {
            const lvl = alert.level ?? 0;
            const word = this.#levelWord(alert);
            const whenText = this.#alertWhen(alert);
            const row = new Adw.ExpanderRow({
                title: alert.event || _('Weather advisory'),
                subtitle: word ? `${word} · ${whenText}` : whenText,
                use_markup: false,
                css_classes: [`adv-s${lvl}`],
                expanded: this.#expandedAlerts.has(alert.id),
            });
            row.add_prefix(new Gtk.Image({
                icon_name: 'dialog-warning-symbolic',
                css_classes: [`adv-icon-s${lvl}`],
            }));
            const body = new Gtk.Box({
                orientation: Gtk.Orientation.VERTICAL, spacing: 6,
                margin_top: 10, margin_bottom: 12, margin_start: 12, margin_end: 12,
            });
            if (alert.description) {
                const desc = new Gtk.Label({
                    label: alert.description, xalign: 0, wrap: true, selectable: true,
                });
                body.append(desc);
            }
            if (alert.instruction) {
                const instr = new Gtk.Label({
                    label: alert.instruction, xalign: 0, wrap: true, selectable: true,
                    css_classes: ['adv-instr'],
                });
                body.append(instr);
            }
            const issuedBy = alert.sender && alert.sender !== alert.source
                ? `${alert.sender} · ${alert.source}` : (alert.source || '');
            const foot = new Gtk.Box({
                orientation: Gtk.Orientation.HORIZONTAL, spacing: 8,
            });
            const areas = Array.isArray(alert.areas) ? alert.areas : [];
            const metaText = areas.length
                ? fmt(_('Issued by {source} · {areas}'), {
                    source: issuedBy,
                    areas: areas.join('; '),
                })
                : fmt(_('Issued by {source}'), { source: issuedBy });
            foot.append(new Gtk.Label({
                label: metaText,
                xalign: 0, hexpand: true, wrap: true, css_classes: ['adv-meta'],
            }));
            foot.append(new Gtk.LinkButton({
                label: _('Full advisory'),
                uri: alertUrl(alert, this.#data),
                valign: Gtk.Align.CENTER,
            }));
            body.append(foot);
            row.add_row(body);
            row.connect('notify::expanded', () => {
                if (row.expanded) this.#expandedAlerts.add(alert.id);
                else this.#expandedAlerts.delete(alert.id);
            });
            this.#alertsList.append(row);
            this.#alertRowWidgets.push({ row, alert });
        }
        this.#syncAlerts();
    }

    #syncAlerts() {
        if (!this.#data) return;
        const active = this.#activeCityAlerts();
        this.#activeAlertsKey = active.map(a => a.id).join('|');
        const forDay = new Set(alertsForDay(active,
            this.#data.daily, this.#dayIndex).map(a => a.id));
        let shown = 0, hidden = 0;
        for (const { row, alert } of this.#alertRowWidgets) {
            const inDay = forDay.has(alert.id);
            const underCap = this.#showAllAlerts || shown < 3;
            row.visible = inDay && underCap;
            if (inDay && underCap) shown++;
            else if (inDay) hidden++;
        }
        this.#alertsSection.visible = shown > 0;
        this.#alertsMore.visible = hidden > 0;
        if (hidden > 0) {
            this.#alertsMore.label = fmt(
                ngettext('+{n} more advisory', '+{n} more advisories', hidden),
                { n: hidden });
        }
        if (this.#dayIndex > 0 && this.#data.daily[this.#dayIndex]) {
            this.#alertsTitle.label = fmt(_('Advisories · {day}'), {
                day: dayName(this.#data.daily[this.#dayIndex].date),
            });
        } else {
            this.#alertsTitle.label = _('Advisories');
        }
    }

    #formatStaleBannerText(error) {
        const state = this.#bus.forecasts?.getState(this.city.id);
        const at = isFiniteNum(state?.at) && state.at > 0
            ? state.at : this.#data?.fetchedAtWallMs;
        const age = relTime(at);
        const detail = error?.userMessage ?? error?.message ?? '';
        return detail
            ? fmt(_('Refresh failed — showing data from {age}. {detail}'), { age, detail })
            : fmt(_('Refresh failed — showing data from {age}.'), { age });
    }

    #showFailure(error) {
        this.#lastError = error;
        const state = this.#bus.forecasts?.getState(this.city.id);
        const detail = error?.userMessage ?? error?.message ?? '';
        if (state?.data || this.#data) {
            this.#errorBannerLabel.label = this.#formatStaleBannerText(error);
            this.#errorBanner.visible = true;
        } else {
            this.#busySpinner.visible = false;
            const cleanDetail = detail.replace(/\.+$/, '');
            this.#coldErrorLabel.label = cleanDetail
                ? fmt(_('{detail}. Check your connection, then try again.'), { detail: cleanDetail })
                : _('Check your connection, then try again.');
            this.#stack.visible_child_name = 'error';
            this.#skyScene = 'error';
            this.#skyNight = false;
            this.#invalidateSky();
            this.#scheduleRejudge(0);
        }
    }

    #refreshCurrentStrip() {
        if (!this.#data || !this.#currentStripLabel) return;
        const c = this.#data.current;
        const units = this.#bus.config.units;
        const scene = effectiveScene(c, this.#windyThreshold());
        const windText = isFiniteNum(c.wind)
            ? `${fmtWind(c.wind, units)} ${compass(c.windDeg)}`.trim()
            : EM_DASH;
        const bits = [
            fmt(_('Now in {city} · {temp}'), {
                city: this.#displayName(),
                temp: fmtTemp(c.temp, units),
            }),
            scene.desc,
            fmt(_('Wind {wind}'), { wind: windText }),
        ];
        if (isFiniteNum(c.humidity))
            bits.push(fmt(_('Humidity {pct}%'), { pct: Math.round(c.humidity) }));
        if (isFiniteNum(this.#data.fetchedAtWallMs))
            bits.push(fmt(_('Updated {age}'), { age: relTime(this.#data.fetchedAtWallMs) }));
        this.#currentStripLabel.label = bits.join(' · ');
    }

    #detailRank(flowChild) {
        const box = flowChild?.get_child?.();
        const key = Object.keys(this.#detailsTiles)
            .find(k => this.#detailsTiles[k].box === box);
        const rank = key ? this.#detailsOrder.indexOf(key) : -1;
        return rank >= 0 ? rank : 99;
    }

    #detailPriority(day) {
        if ((day.precipProb ?? 0) >= 50 || (day.precipSum ?? 0) >= 1)
            return ['precipTotal', 'windMax', 'feels', 'daylight', 'uvMax', 'moon'];
        if ((day.uv ?? 0) >= 6)
            return ['feels', 'uvMax', 'daylight', 'windMax', 'precipTotal', 'moon'];
        if ((day.precipProb ?? 0) >= 20 || (day.precipSum ?? 0) > 0)
            return ['feels', 'windMax', 'daylight', 'precipTotal', 'uvMax', 'moon'];
        return ['daylight', 'moon', 'feels', 'windMax', 'precipTotal', 'uvMax'];
    }

    #updateDetailsVisibility() {
        this.#detailsOrder.forEach((key, rank) => {
            const tile = this.#detailsTiles[key];
            if (!tile) return;
            const show = this.#detailsExpanded || rank < 4;
            tile.box.visible = show;
            const flowChild = tile.box.get_parent();
            if (flowChild && flowChild !== this.#detailsFlow)
                flowChild.visible = show;
        });
    }

    #moonPhaseForDay(day) {
        if (this.#dayIndex === 0)
            return moonPhase(clock.now());
        if (day?.date && this.#data?.tz?.iana) {
            const noon = cityNaiveToInstant(`${day.date}T12:00`, this.#data.tz.iana);
            if (noon !== null) return moonPhase(noon);
        }
        const dm = /^(\d{4})-(\d{2})-(\d{2})/.exec(day?.date ?? '');
        return dm
            ? moonPhase(Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]), 12))
            : moonPhase(clock.now());
    }

    #updateDayDetails(day, units) {
        if (!day) return;
        this.#detailsHeading.label = this.#dayIndex === 0
            ? _("Today's details")
            : fmt(_("{day}'s details"), { day: dayName(day.date) });

        // Capability-matrix honesty: never substitute tmax/tmin when feelsMax/Min are null.
        const hasFeels = isFiniteNum(day.feelsMax) || isFiniteNum(day.feelsMin);
        this.#detailsTiles.feels.valueLbl.label = hasFeels
            ? `${fmtTemp(day.feelsMax, units)} / ${fmtTemp(day.feelsMin, units)}`
            : EM_DASH;

        if (isFiniteNum(day.precipHours)) {
            this.#detailsTiles.precipTotal.valueLbl.label = fmt(_('{total} · {hours} h'), {
                total: fmtPrecipTotal(day.precipSum, units),
                hours: Math.round(day.precipHours),
            });
        } else {
            this.#detailsTiles.precipTotal.valueLbl.label = fmtPrecipTotal(day.precipSum, units);
        }

        const windBase = isFiniteNum(day.windMax)
            ? `${fmtWind(day.windMax, units)} ${compass(day.windDir)}`.trim()
            : EM_DASH;
        this.#detailsTiles.windMax.valueLbl.label = isFiniteNum(day.gustMax)
            ? fmt(_('{wind} · gusts {gust}'), { wind: windBase, gust: fmtWind(day.gustMax, units) })
            : windBase;

        this.#detailsTiles.uvMax.valueLbl.label = isFiniteNum(day.uv)
            ? `${Math.round(day.uv)} · ${uvBand(day.uv).label}`
            : EM_DASH;

        const nowIso = this.#data?.tz ? cityNowIso(this.#data.tz) : '';
        const arcModel = solarArcModel(day, nowIso, this.#dayIndex === 0, { h12: this.#h12 });
        const theme = this.#astroThemeOpts();
        this.#detailsTiles.daylight.update(arcModel, theme);
        this.#detailsTiles.moon.update(this.#moonPhaseForDay(day), theme);

        this.#detailsOrder = this.#detailPriority(day);
        this.#detailsFlow.invalidate_sort();
        this.#updateDetailsVisibility();
    }

    #refreshDayTileDots() {
        if (!this.#data) return;
        const active = this.#activeCityAlerts();
        for (const t of this.#dayTiles) {
            const overlapping = active.filter(a => alertOverlapsDay(a, t.day.date));
            const dayLevel = Math.max(0, ...overlapping.map(a => a.level ?? 0));
            for (const cls of ['adv-dot-s1', 'adv-dot-s2', 'adv-dot-s3'])
                t.dot.remove_css_class(cls);
            if (dayLevel > 0) {
                t.dot.add_css_class(`adv-dot-s${Math.min(3, dayLevel)}`);
                t.dot.visible = true;
                const levelWord = SEVERITY_WORDS[dayLevel] ? _(SEVERITY_WORDS[dayLevel]) : '';
                const topAlert = overlapping.find(a => (a.level ?? 0) === dayLevel);
                t.btn.tooltip_text = topAlert?.event
                    ? fmt(_('{level} advisory · {event}'), { level: levelWord, event: topAlert.event })
                    : fmt(_('{level} advisory'), { level: levelWord });
            } else {
                t.dot.visible = false;
                t.btn.tooltip_text = null;
            }
        }
    }

    #buildDayTiles() {
        this.#tilesFlow.remove_all();
        this.#dayTiles = [];
        const units = this.#bus.config.units;
        const active = this.#activeCityAlerts();
        if (this.#dayIndex >= this.#data.daily.length)
            this.#dayIndex = 0;

        this.#data.daily.forEach((day, i) => {
            const info = sceneFor(day.code, true);
            const btn = new Gtk.ToggleButton({ css_classes: ['day-tile'] });
            if (i === this.#dayIndex) btn.set_active(true);
            if (i > 0) btn.set_group(this.#dayTiles[i - 1].btn);

            const overlay = new Gtk.Overlay();
            const col = new Gtk.Box({
                orientation: Gtk.Orientation.VERTICAL,
                spacing: 2,
                margin_top: 10, margin_bottom: 9,
            });
            const dateNum = dateParts(day.date)?.day;
            const dayText = i === 0 ? _('Today') : dayName(day.date);
            col.append(new Gtk.Label({
                label: dateNum ? `${dayText} ${dateNum}` : dayText,
                halign: Gtk.Align.CENTER,
                css_classes: ['day-name'],
            }));
            const glyphState = {
                scene: info.scene,
                night: false,
                intensity: precipIntensity(day.code),
                variant: info.variant ?? null,
                seed: i * 13 + 5,
                pale: false,
            };
            const icon = makeWeatherIcon(26, () => glyphState, () => false);
            col.append(icon);
            const hl = new Gtk.Box({
                orientation: Gtk.Orientation.HORIZONTAL,
                spacing: 5,
                halign: Gtk.Align.CENTER,
            });
            hl.append(new Gtk.Label({
                label: fmtTemp(day.tmax, units), css_classes: ['day-hi'],
            }));
            hl.append(new Gtk.Label({
                label: fmtTemp(day.tmin, units), css_classes: ['day-lo'],
            }));
            col.append(hl);
            overlay.set_child(col);

            const dot = new Gtk.Label({
                label: '●',
                halign: Gtk.Align.END,
                valign: Gtk.Align.START,
                margin_top: 6,
                margin_end: 8,
                visible: false,
            });
            dot.set_can_target(false);
            overlay.add_overlay(dot);

            const overlapping = active.filter(a => alertOverlapsDay(a, day.date));
            const dayLevel = Math.max(0, ...overlapping.map(a => a.level ?? 0));
            if (dayLevel > 0) {
                dot.add_css_class(`adv-dot-s${Math.min(3, dayLevel)}`);
                dot.visible = true;
                const levelWord = SEVERITY_WORDS[dayLevel] ? _(SEVERITY_WORDS[dayLevel]) : '';
                const topAlert = overlapping.find(a => (a.level ?? 0) === dayLevel);
                btn.tooltip_text = topAlert?.event
                    ? fmt(_('{level} advisory · {event}'), { level: levelWord, event: topAlert.event })
                    : fmt(_('{level} advisory'), { level: levelWord });
            }

            btn.set_child(overlay);
            btn.connect('toggled', () => {
                if (!btn.active) return;
                this.#dayIndex = i;
                this.#showAllAlerts = false;
                this.#detailsExpanded = false;
                if (this.#detailsToggle) this.#detailsToggle.label = _('More details');
                this.#rerender();
            });
            this.#tilesFlow.insert(btn, -1);
            this.#dayTiles.push({ btn, glyphState, icon, dot, day });
        });
        this.#rerender();
    }

    #rerender() {
        if (!this.#data) return;
        this.#syncAlerts();
        this.#syncSkyScene();
        this.#invalidateSky();
        const units = this.#bus.config.units;
        const slice = daySlice(this.#data.hourly, this.#data.daily, this.#dayIndex,
            cityWallMs(this.#data.tz));

        const future = this.#dayIndex > 0;
        this.#nowBadge.visible = future;
        this.#currentStrip.visible = future;
        this.#statFlow.visible = !future;
        this.#refreshCurrentStrip();
        const day = this.#data.daily[Math.min(this.#dayIndex, this.#data.daily.length - 1)];
        let summary = '';
        if (day) {
            const info = sceneFor(day.code, true);
            const extras = [];
            if (isFiniteNum(day.precipProb))
                extras.push(fmt(_('{pct}% precip chance'), { pct: Math.round(day.precipProb) }));
            if (isFiniteNum(day.windMax))
                extras.push(fmt(_('up to {wind}'), { wind: fmtWind(day.windMax, units) }));
            const head = fmt(_('{day} · {desc} · H {hi} L {lo}'), {
                day: this.#dayIndex === 0 ? _('Today') : dayName(day.date),
                desc: info.desc,
                hi: fmtTemp(day.tmax, units),
                lo: fmtTemp(day.tmin, units),
            });
            summary = extras.length ? `${head} · ${extras.join(' · ')}` : head;
            this.#updateDayDetails(day, units);
        }
        this.#hourlyZone.setData(slice, {
            dayIndex: this.#dayIndex,
            summary,
            meta: this.#data.meta ?? null,
        });
        this.#scheduleRejudge(0);
    }

    #tickClock() {
        if (!this.#data) return;
        const wall = cityWallMs(this.#data.tz);
        this.#clockLabel.label = fmtClock(wall, this.#h12);
        this.#dateLabel.label = fmtDayStamp(wall);
        this.#updatedLabel.label = isFiniteNum(this.#data.fetchedAtWallMs)
            ? fmt(_('Updated {age}'), { age: relTime(this.#data.fetchedAtWallMs) })
            : '';
        this.#refreshCurrentStrip();

        if (this.#errorBanner.visible && this.#lastError)
            this.#errorBannerLabel.label = this.#formatStaleBannerText(this.#lastError);

        // Refresh solar arc progress for Today as minutes advance.
        if (this.#dayIndex === 0 && this.#data.daily[0]) {
            const nowIso = cityNowIso(this.#data.tz);
            this.#detailsTiles.daylight?.update(
                solarArcModel(this.#data.daily[0], nowIso, true, { h12: this.#h12 }),
                this.#astroThemeOpts());
        }

        // Re-sync alerts & day-tile dots if an alert expired since the last tick.
        const nextKey = this.#activeCityAlerts().map(a => a.id).join('|');
        if (nextKey !== this.#activeAlertsKey) {
            this.#syncAlerts();
            this.#refreshDayTileDots();
        }
    }
});
