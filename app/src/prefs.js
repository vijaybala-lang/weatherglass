// prefs.js — Preferences dialog (PRD screen 4, design-spec.md §2.5, AC-3/4/7):
// General, Appearance (with Cairo-rendered 6-scene ground picker and ComboRow
// fallback), and Data pages. Every control reads/writes Config.get/set once,
// follows external config-changed without echoing, makes dependent rows
// insensitive (never hidden), and unsubscribes all bus listeners on close.

import Cairo from 'cairo';
import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import Gdk from 'gi://Gdk?version=4.0';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango?version=1.0';
import Adw from 'gi://Adw?version=1';
import { ENUMS } from './store.js';
import { paintSky, createSky } from './sky.js';
import { _, N_, ngettext, fmt } from './i18n.js';

const textEncoder = new TextEncoder();
const MY_LOCATION_ID = '@me';

const THUMB_W = 112;
const THUMB_H = 68;
const THUMB_SURF_W = 330;
const THUMB_SURF_H = 200;

const UNIT_OPTIONS = [
    { value: 'metric', label: N_('Metric (°C · km/h · hPa)') },
    { value: 'imperial', label: N_('Imperial (°F · mph · inHg)') },
];

const HOUR_FORMAT_OPTIONS = [
    { value: 'auto', label: N_('Auto (System)') },
    { value: '12h', label: N_('12-hour') },
    { value: '24h', label: N_('24-hour') },
];

const BACKDROP_OPTIONS = [
    { value: 'animated', label: N_('Animated sky') },
    { value: 'solid', label: N_('Solid wash') },
    { value: 'accent', label: N_('System theme') },
];

const SCENE_OPTIONS = [
    { value: 'auto', label: N_('Auto'), previewScene: 'sun', night: false },
    { value: 'hills', label: N_('Pastoral hills'), previewScene: 'partly', night: false },
    { value: 'beach', label: N_('Cape Cod beach'), previewScene: 'sun', night: false },
    { value: 'chalet', label: N_('Mountain chalet'), previewScene: 'snow', night: false },
    { value: 'koi', label: N_('Koi pond'), previewScene: 'rain', night: false },
    { value: 'frogs', label: N_('Lotus pond'), previewScene: 'storm', night: false },
];

const HOURLY_VIEW_OPTIONS = [
    { value: 'chart', label: N_('Line chart') },
    { value: 'rich-pills', label: N_('Rich hourly pills') },
    { value: 'gauge-pills', label: N_('Gauge pills') },
];

const CONDITION_STRIP_OPTIONS = [
    { value: 'icons', label: N_('Icons') },
    { value: 'pills', label: N_('Grouped pills') },
    { value: 'off', label: N_('Off') },
];

const EMPHASIS_OPTIONS = [
    { value: 'normal', label: N_('Normal') },
    { value: 'bold', label: N_('Bold') },
    { value: 'large', label: N_('Large') },
    { value: 'both', label: N_('Bold & Large') },
];

const PROVIDER_OPTIONS = [
    { value: 'open-meteo', label: N_('Open-Meteo (Global)') },
    { value: 'met-norway', label: N_('MET Norway (ECMWF)') },
    { value: 'noaa-nws', label: N_('NOAA NWS (US, falls back globally)') },
];

const OM_MODEL_OPTIONS = [
    { value: 'best_match', label: N_('Best match') },
    { value: 'ecmwf_ifs', label: N_('ECMWF IFS') },
    { value: 'ecmwf_ifs025', label: N_('ECMWF IFS 0.25°') },
    { value: 'icon_seamless', label: N_('DWD ICON') },
    { value: 'gfs_seamless', label: N_('NOAA GFS') },
    { value: 'gem_global', label: N_('GEM global') },
    { value: 'jma_seamless', label: N_('JMA') },
    { value: 'ukmo_global_deterministic_10km', label: N_('UK Met Office') },
];

// Cached once across dialog openings so thumbnails never re-render needlessly.
const _sceneSurfaceCache = new Map();

/** Render a single ground-scene preview thumbnail via the shared sky.js painter. */
export function renderSceneThumbnail(sceneId) {
    if (_sceneSurfaceCache.has(sceneId))
        return _sceneSurfaceCache.get(sceneId);
    const meta = SCENE_OPTIONS.find(s => s.value === sceneId);
    if (!meta) return null;
    try {
        const surface = new Cairo.ImageSurface(Cairo.Format.ARGB32, THUMB_SURF_W, THUMB_SURF_H);
        const cr = new Cairo.Context(surface);
        if (meta.value === 'auto') {
            // Paint two weather-matched auto ground scenes diagonally so "Auto"
            // reads immediately as weather-adaptive rather than duplicating Hills.
            const skySun = createSky();
            paintSky(cr, {
                w: THUMB_SURF_W,
                h: THUMB_SURF_H,
                time: 1.2,
                scene: 'sun',
                night: false,
                sky: skySun,
                floor: true,
                floorScene: 'auto',
                quiet: false,
                fxScale: 1,
            });
            cr.save();
            cr.moveTo(THUMB_SURF_W * 0.58, 0);
            cr.lineTo(THUMB_SURF_W, 0);
            cr.lineTo(THUMB_SURF_W, THUMB_SURF_H);
            cr.lineTo(THUMB_SURF_W * 0.42, THUMB_SURF_H);
            cr.closePath();
            cr.clip();
            const skySnow = createSky();
            paintSky(cr, {
                w: THUMB_SURF_W,
                h: THUMB_SURF_H,
                time: 1.2,
                scene: 'snow',
                night: false,
                sky: skySnow,
                floor: true,
                floorScene: 'auto',
                quiet: false,
                fxScale: 1,
            });
            cr.restore();
            cr.save();
            cr.setSourceRGBA(1, 1, 1, 0.65);
            cr.setLineWidth(3);
            cr.moveTo(THUMB_SURF_W * 0.58, 0);
            cr.lineTo(THUMB_SURF_W * 0.42, THUMB_SURF_H);
            cr.stroke();
            cr.restore();
        } else {
            const sky = createSky();
            paintSky(cr, {
                w: THUMB_SURF_W,
                h: THUMB_SURF_H,
                time: 1.2,
                scene: meta.previewScene,
                night: meta.night,
                sky,
                floor: true,
                floorScene: meta.value,
                quiet: false,
                fxScale: 1,
            });
        }
        cr.$dispose();
        surface.flush();
        if (surface.getWidth() !== THUMB_SURF_W || surface.getHeight() !== THUMB_SURF_H)
            return null;
        _sceneSurfaceCache.set(sceneId, surface);
        return surface;
    } catch {
        return null;
    }
}

function roundedRectPath(cr, x, y, w, h, r) {
    cr.newSubPath();
    cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, 3 * Math.PI / 2);
    cr.closePath();
}

function esc(text) {
    return GLib.markup_escape_text(String(text ?? ''), -1);
}

function makeComboRow(title, subtitle, options, currentValue) {
    const labels = options.map(o => (typeof o.render === 'function' ? o.render() : _(o.label)));
    const idx = Math.max(0, options.findIndex(o => o.value === currentValue));
    const props = {
        title,
        use_markup: false,
        use_subtitle: !subtitle,
        title_lines: 0,
        subtitle_lines: 0,
    };
    if (subtitle) props.subtitle = subtitle;
    const row = new Adw.ComboRow(props);
    if (!subtitle)
        row.set_expression(Gtk.PropertyExpression.new(Gtk.StringObject, null, 'string'));
    row.set_model(Gtk.StringList.new(labels));
    row.set_selected(idx);
    return row;
}

/** Format a byte count into a concise localized cache size string. */
export function formatCacheSize(bytes) {
    const n = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
    if (n < 1024)
        return fmt(_('{n} B'), { n: Math.round(n) });
    if (n < 1024 * 1024) {
        const kb = n / 1024;
        return fmt(_('{n} KB'), { n: kb < 10 ? kb.toFixed(1) : String(Math.round(kb)) });
    }
    return fmt(_('{n} MB'), { n: (n / (1024 * 1024)).toFixed(1) });
}

/** Measure cached forecast entry count and byte size from CacheStore/disk. */
export function measureCache(bus) {
    const cache = bus?.cache;
    if (!cache)
        return { count: 0, bytes: 0 };

    const ids = new Set((bus?.config?.cities ?? []).map(c => c.id));
    ids.add(MY_LOCATION_ID);
    const entries = [];
    for (const id of ids) {
        const entry = cache.get?.(id);
        if (entry)
            entries.push(entry);
    }
    const count = entries.length;
    if (count === 0)
        return { count: 0, bytes: 0 };

    let bytes = 0;
    const cachePath = cache.path;
    if (typeof cachePath === 'string' && cachePath.length > 0 && !cache.pendingWrite) {
        try {
            const file = Gio.File.new_for_path(cachePath);
            if (file.query_exists(null)) {
                const info = file.query_info('standard::size', Gio.FileQueryInfoFlags.NONE, null);
                bytes = info.get_size();
            }
        } catch {
            bytes = 0;
        }
    }
    if (bytes <= 0) {
        try {
            bytes = textEncoder.encode(JSON.stringify(entries)).length;
        } catch {
            bytes = 0;
        }
    }
    return { count, bytes };
}

function formatCacheSubtitle(bus) {
    const { count, bytes } = measureCache(bus);
    const size = formatCacheSize(bytes);
    if (count > 0) {
        return fmt(
            ngettext(
                '{n} cached city ({size}) · Remove saved forecasts and re-fetch every city',
                '{n} cached cities ({size}) · Remove saved forecasts and re-fetch every city',
                count,
            ),
            { n: count, size },
        );
    }
    return fmt(
        _('Cache empty ({size}) · Remove saved forecasts and re-fetch every city'),
        { size },
    );
}

function formatLocationStatus(bus) {
    if (!bus?.config?.autoLocation)
        return _('Off');
    const st = bus?.location?.state;
    if (!st || st.status === 'off')
        return _('Off');
    if (st.status === 'locating')
        return _('Locating…');
    if (st.status === 'unavailable')
        return st.error?.userMessage || _('Could not determine your current location');
    if (st.status === 'ready' && st.fix) {
        const place = st.fix.name || _('My location');
        const source = st.fix.source === 'geoclue'
            ? _('GNOME Location Services')
            : (st.fix.source === 'ip' ? _('IP lookup') : _('Cached'));
        return fmt(_('{place} · {source}'), { place, source });
    }
    return _('Off');
}

function formatNwsFallbackNote(bus) {
    const cities = bus?.config?.cities ?? [];
    const fallbackNames = [];
    for (const c of cities) {
        const st = bus?.forecasts?.getState?.(c.id);
        if (st?.data?.meta?.providerFallback)
            fallbackNames.push(c.name);
    }
    const me = bus?.location?.city?.();
    if (me) {
        const st = bus?.forecasts?.getState?.(me.id);
        if (st?.data?.meta?.providerFallback)
            fallbackNames.push(me.name || _('My location'));
    }
    if (fallbackNames.length > 0) {
        return fmt(
            _('NOAA NWS covers the United States only. Your other cities ({list}) use Open-Meteo automatically. Each city’s footer names the source that served it.'),
            { list: fallbackNames.join(', ') });
    }
    return _('NOAA NWS covers the United States only. Cities outside NWS coverage use Open-Meteo automatically. Each city’s footer names the source that served it.');
}

/** Present the WeatherGlass Preferences dialog over `window`. */
export function presentPreferences(window, bus, { renderThumbnail = renderSceneThumbnail } = {}) {
    const visible = window?.get_visible_dialog?.();
    if (visible && visible.get_name?.() === 'wg-prefs-dialog')
        return visible;

    const cfg = bus.config;
    const dialog = new Adw.PreferencesDialog({
        title: _('Preferences'),
        content_width: 640,
        content_height: 680,
        name: 'wg-prefs-dialog',
    });

    let syncing = false;
    let closed = false;
    const unsubs = [];

    const withGuard = fn => {
        if (syncing || closed) return;
        syncing = true;
        try {
            fn();
        } finally {
            syncing = false;
        }
    };

    const setKey = (key, value) => {
        if (syncing || closed) return;
        cfg.set(key, value);
    };

    // =========================================================================
    // Page 1: General
    // =========================================================================
    const generalPage = new Adw.PreferencesPage({
        name: 'general',
        title: _('General'),
        icon_name: 'preferences-system-symbolic',
    });

    // Location group
    const locationGroup = new Adw.PreferencesGroup({ title: esc(_('Location')) });

    const autoLocRow = new Adw.SwitchRow({
        title: _('Show My Location'),
        subtitle: _('Show weather for your current position using GNOME Location Services, or an IP lookup if they are off'),
        active: Boolean(cfg.get('autoLocation')),
        use_markup: false,
        title_lines: 0,
        subtitle_lines: 0,
    });
    locationGroup.add(autoLocRow);

    const detectedRow = new Adw.ActionRow({
        title: _('Detected location'),
        subtitle: formatLocationStatus(bus),
        activatable: false,
        use_markup: false,
        title_lines: 0,
        subtitle_lines: 0,
    });
    const locRefreshBtn = new Gtk.Button({
        icon_name: 'view-refresh-symbolic',
        css_classes: ['flat', 'prefs-refresh'],
        valign: Gtk.Align.CENTER,
        tooltip_text: _('Refresh current location'),
    });
    locRefreshBtn.update_property(
        [Gtk.AccessibleProperty.LABEL],
        [_('Refresh current location')]);
    detectedRow.add_suffix(locRefreshBtn);
    locationGroup.add(detectedRow);
    generalPage.add(locationGroup);

    // Units & Time group
    const unitsGroup = new Adw.PreferencesGroup({ title: esc(_('Units & Time')) });
    const unitsRow = makeComboRow(_('Measurement system'), null, UNIT_OPTIONS, cfg.get('units'));
    const hourFormatRow = makeComboRow(_('Hour format'), null, HOUR_FORMAT_OPTIONS, cfg.get('hourFormat'));
    unitsGroup.add(unitsRow);
    unitsGroup.add(hourFormatRow);
    generalPage.add(unitsGroup);

    // Updates group
    const updatesGroup = new Adw.PreferencesGroup({ title: esc(_('Updates')) });
    const refreshOptions = ENUMS.refreshMinutes.map(m => ({
        value: m,
        render: () => fmt(_('{n} min'), { n: m }),
    }));
    const refreshRow = makeComboRow(_('Refresh interval'), null, refreshOptions, cfg.get('refreshMinutes'));
    const windAdj = new Gtk.Adjustment({
        lower: 0,
        upper: 120,
        step_increment: 5,
        page_increment: 10,
        value: Number(cfg.get('windyThresholdKmh') ?? 30),
    });
    const windRow = new Adw.SpinRow({
        title: _('Wind animation threshold'),
        subtitle: _('Show windy animations above this speed (km/h); 0 turns it off'),
        adjustment: windAdj,
        numeric: true,
        digits: 0,
        use_markup: false,
        title_lines: 0,
        subtitle_lines: 0,
    });
    updatesGroup.add(refreshRow);
    updatesGroup.add(windRow);
    generalPage.add(updatesGroup);
    dialog.add(generalPage);

    // =========================================================================
    // Page 2: Appearance
    // =========================================================================
    const appearancePage = new Adw.PreferencesPage({
        name: 'appearance',
        title: _('Appearance'),
        icon_name: 'applications-graphics-symbolic',
    });

    // Backdrop group
    const backdropGroup = new Adw.PreferencesGroup({ title: esc(_('Backdrop')) });
    const backdropRow = makeComboRow(
        _('Background style'), null, BACKDROP_OPTIONS, cfg.get('backdropStyle'));
    const animateSkyRow = new Adw.SwitchRow({
        title: _('Animate sky backdrop'),
        subtitle: _('Turn off for zero idle GPU and battery use'),
        active: Boolean(cfg.get('animateSky')),
        use_markup: false,
        title_lines: 0,
        subtitle_lines: 0,
    });
    const animateIconsRow = new Adw.SwitchRow({
        title: _('Animate weather icons'),
        subtitle: _('Turn off for zero idle GPU and battery use'),
        active: Boolean(cfg.get('animateIcons')),
        use_markup: false,
        title_lines: 0,
        subtitle_lines: 0,
    });
    const skyFloorRow = new Adw.SwitchRow({
        title: _('Show ground scenes'),
        subtitle: _('Weather landscapes along the bottom of the sky'),
        active: Boolean(cfg.get('skyFloor')),
        use_markup: false,
        title_lines: 0,
        subtitle_lines: 0,
    });
    backdropGroup.add(backdropRow);
    backdropGroup.add(animateSkyRow);
    backdropGroup.add(animateIconsRow);
    backdropGroup.add(skyFloorRow);

    // Ground scene picker (six thumbnails via paintSky, or ComboRow fallback)
    const surfaces = new Map();
    let thumbsOk = true;
    for (const s of SCENE_OPTIONS) {
        const surf = renderThumbnail(s.value);
        if (!surf) {
            thumbsOk = false;
            break;
        }
        surfaces.set(s.value, surf);
    }

    let sceneRow = null;
    let sceneComboFallback = null;
    const sceneButtons = new Map();
    const thumbAreas = [];
    let sceneSelectedCaption = null;
    let sceneKeyController = null;
    let onSceneKey = null;

    if (thumbsOk) {
        const pickerBox = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 8,
            css_classes: ['scene-picker'],
        });
        const headBox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 8,
        });
        const headTitle = new Gtk.Label({
            label: _('Ground scene'),
            xalign: 0,
            hexpand: true,
            wrap: true,
            wrap_mode: Pango.WrapMode.WORD_CHAR,
            css_classes: ['title'],
        });
        const curScene = cfg.get('skyFloorScene');
        const curMeta = SCENE_OPTIONS.find(s => s.value === curScene) ?? SCENE_OPTIONS[0];
        sceneSelectedCaption = new Gtk.Label({
            label: _(curMeta.label),
            xalign: 1,
            css_classes: ['dim-label', 'caption'],
        });
        headBox.append(headTitle);
        headBox.append(sceneSelectedCaption);
        pickerBox.append(headBox);

        const wrapBox = new Gtk.FlowBox({
            homogeneous: true,
            max_children_per_line: 3,
            min_children_per_line: 2,
            column_spacing: 6,
            row_spacing: 6,
            selection_mode: Gtk.SelectionMode.NONE,
            accessible_role: Gtk.AccessibleRole.RADIO_GROUP,
        });
        wrapBox.update_property([Gtk.AccessibleProperty.LABEL], [_('Ground scene')]);

        let firstBtn = null;
        const orderedBtns = [];
        for (const opt of SCENE_OPTIONS) {
            const surf = surfaces.get(opt.value);
            const btn = new Gtk.ToggleButton({
                css_classes: ['scene-thumb'],
                accessible_role: Gtk.AccessibleRole.RADIO,
                tooltip_text: _(opt.label),
            });
            btn.update_property([Gtk.AccessibleProperty.LABEL], [_(opt.label)]);
            if (!firstBtn) firstBtn = btn;
            else btn.set_group(firstBtn);
            if (opt.value === curScene) btn.set_active(true);

            const inner = new Gtk.Box({
                orientation: Gtk.Orientation.VERTICAL,
                spacing: 4,
                halign: Gtk.Align.CENTER,
            });
            const area = new Gtk.DrawingArea({
                content_width: THUMB_W,
                content_height: THUMB_H,
                can_target: false,
            });
            area.set_draw_func((_a, cr, w, h) => {
                if (w <= 0 || h <= 0) return;
                const sw = surf.getWidth();
                const sh = surf.getHeight();
                if (sw <= 0 || sh <= 0) return;
                cr.save();
                roundedRectPath(cr, 0, 0, w, h, 6);
                cr.clip();
                cr.scale(w / sw, h / sh);
                cr.setSourceSurface(surf, 0, 0);
                cr.paint();
                cr.restore();
            });
            thumbAreas.push(area);
            const lbl = new Gtk.Label({
                label: _(opt.label),
                wrap: true,
                wrap_mode: Pango.WrapMode.WORD_CHAR,
                justify: Gtk.Justification.CENTER,
                max_width_chars: 14,
                css_classes: ['caption'],
            });
            inner.append(area);
            inner.append(lbl);
            btn.set_child(inner);

            btn.connect('toggled', () => {
                if (!btn.active) return;
                if (sceneSelectedCaption)
                    sceneSelectedCaption.label = _(opt.label);
                setKey('skyFloorScene', opt.value);
            });

            sceneButtons.set(opt.value, btn);
            orderedBtns.push(btn);
            const cell = new Gtk.FlowBoxChild({
                child: btn,
                focusable: false,
            });
            wrapBox.insert(cell, -1);
        }

        onSceneKey = keyval => {
            if (closed || !sceneRow?.get_sensitive()) return false;
            let activeIdx = orderedBtns.findIndex(b => b.has_focus);
            if (activeIdx < 0)
                activeIdx = orderedBtns.findIndex(b => b.active);
            if (activeIdx < 0) return false;

            const isRtl = wrapBox.get_direction() === Gtk.TextDirection.RTL
                || Gtk.Widget.get_default_direction() === Gtk.TextDirection.RTL;
            let nextIdx = -1;
            if (keyval === Gdk.KEY_Right)
                nextIdx = (activeIdx + (isRtl ? -1 : 1) + orderedBtns.length) % orderedBtns.length;
            else if (keyval === Gdk.KEY_Left)
                nextIdx = (activeIdx + (isRtl ? 1 : -1) + orderedBtns.length) % orderedBtns.length;
            else if (keyval === Gdk.KEY_Down)
                nextIdx = (activeIdx + 1) % orderedBtns.length;
            else if (keyval === Gdk.KEY_Up)
                nextIdx = (activeIdx - 1 + orderedBtns.length) % orderedBtns.length;
            else if (keyval === Gdk.KEY_Home)
                nextIdx = 0;
            else if (keyval === Gdk.KEY_End)
                nextIdx = orderedBtns.length - 1;
            else
                return false;

            orderedBtns[nextIdx].set_active(true);
            orderedBtns[nextIdx].grab_focus();
            return true;
        };

        sceneKeyController = new Gtk.EventControllerKey({
            propagation_phase: Gtk.PropagationPhase.CAPTURE,
        });
        sceneKeyController.connect('key-pressed', (_ctrl, keyval) => onSceneKey(keyval));
        wrapBox.add_controller(sceneKeyController);

        pickerBox.append(wrapBox);
        sceneRow = new Adw.PreferencesRow({
            activatable: false,
            selectable: false,
            child: pickerBox,
        });
        backdropGroup.add(sceneRow);
    } else {
        sceneComboFallback = makeComboRow(
            _('Ground scene'), null, SCENE_OPTIONS, cfg.get('skyFloorScene'));
        sceneRow = sceneComboFallback;
        backdropGroup.add(sceneComboFallback);
    }

    appearancePage.add(backdropGroup);

    // Forecast display group
    const displayGroup = new Adw.PreferencesGroup({ title: esc(_('Forecast display')) });
    const hourlyViewRow = makeComboRow(
        _('Hourly forecast style'), null, HOURLY_VIEW_OPTIONS, cfg.get('hourlyView'));
    const conditionStripRow = makeComboRow(
        _('Condition strip'), null, CONDITION_STRIP_OPTIONS, cfg.get('conditionStrip'));
    const emphasisRow = makeComboRow(
        _('Data text emphasis'), null, EMPHASIS_OPTIONS, cfg.get('textEmphasis'));
    const embossRow = new Adw.SwitchRow({
        title: _('Text emboss'),
        subtitle: _('Subtle shadow behind text over the sky for legibility'),
        active: Boolean(cfg.get('textEmboss')),
        use_markup: false,
        title_lines: 0,
        subtitle_lines: 0,
    });
    displayGroup.add(hourlyViewRow);
    displayGroup.add(conditionStripRow);
    displayGroup.add(emphasisRow);
    displayGroup.add(embossRow);
    appearancePage.add(displayGroup);
    dialog.add(appearancePage);

    // =========================================================================
    // Page 3: Data
    // =========================================================================
    const dataPage = new Adw.PreferencesPage({
        name: 'data',
        title: _('Data'),
        icon_name: 'network-server-symbolic',
    });

    // Forecast source group
    const sourceGroup = new Adw.PreferencesGroup({
        title: esc(_('Forecast source')),
        description: esc(_('All keyless · MET Norway data licensed CC BY-SA 4.0')),
    });
    const providerRow = makeComboRow(
        _('Weather provider'),
        null,
        PROVIDER_OPTIONS,
        cfg.get('provider'));
    const nwsInfoRow = new Adw.ActionRow({
        title: _('NOAA NWS coverage'),
        subtitle: formatNwsFallbackNote(bus),
        activatable: false,
        selectable: false,
        visible: cfg.get('provider') === 'noaa-nws',
        use_markup: false,
        title_lines: 0,
        subtitle_lines: 0,
    });
    const omModelRow = makeComboRow(
        _('Open-Meteo forecast model'), null, OM_MODEL_OPTIONS, cfg.get('omModel'));
    sourceGroup.add(providerRow);
    sourceGroup.add(nwsInfoRow);
    sourceGroup.add(omModelRow);
    dataPage.add(sourceGroup);

    // Advisories & cache group
    const cacheGroup = new Adw.PreferencesGroup({
        title: esc(_('Advisories & cache')),
        description: esc(_('Forecasts are cached so WeatherGlass opens instantly, even offline.')),
    });
    const advisoriesRow = new Adw.ActionRow({
        title: _('Weather advisories'),
        subtitle: _('NOAA NWS · MET Norway · ECCC · MeteoAlarm'),
        activatable: false,
        selectable: false,
        use_markup: false,
        title_lines: 0,
        subtitle_lines: 0,
    });
    const clearCacheRow = new Adw.ActionRow({
        title: _('Clear forecast cache'),
        subtitle: formatCacheSubtitle(bus),
        activatable: false,
        selectable: false,
        use_markup: false,
        title_lines: 0,
        subtitle_lines: 0,
    });
    const clearCacheBtn = new Gtk.Button({
        label: _('Clear'),
        valign: Gtk.Align.CENTER,
        css_classes: ['prefs-clear'],
    });
    clearCacheRow.add_suffix(clearCacheBtn);
    cacheGroup.add(advisoriesRow);
    cacheGroup.add(clearCacheRow);
    dataPage.add(cacheGroup);
    dialog.add(dataPage);

    const refreshCacheReadout = () => {
        clearCacheRow.subtitle = formatCacheSubtitle(bus);
    };

    // =========================================================================
    // Sensitivity matrix & sync helpers (dependent rows insensitive, never hidden)
    // =========================================================================
    const syncSensitivity = () => {
        const autoLoc = Boolean(cfg.get('autoLocation'));
        detectedRow.set_sensitive(autoLoc);
        locRefreshBtn.set_sensitive(autoLoc);

        const isAccent = cfg.get('backdropStyle') === 'accent';
        animateSkyRow.set_sensitive(!isAccent);
        skyFloorRow.set_sensitive(!isAccent);
        sceneRow.set_sensitive(!isAccent && Boolean(cfg.get('skyFloor')));

        conditionStripRow.set_sensitive(cfg.get('hourlyView') === 'chart');

        const isOm = cfg.get('provider') === 'open-meteo';
        omModelRow.set_sensitive(isOm);

        const isNws = cfg.get('provider') === 'noaa-nws';
        nwsInfoRow.visible = isNws;
        if (isNws)
            nwsInfoRow.subtitle = formatNwsFallbackNote(bus);
    };

    const syncCombo = (row, options, val) => {
        const idx = options.findIndex(o => o.value === val);
        if (idx >= 0 && row.selected !== idx)
            row.selected = idx;
    };

    const syncAllFromConfig = () => withGuard(() => {
        if (autoLocRow.active !== Boolean(cfg.get('autoLocation')))
            autoLocRow.active = Boolean(cfg.get('autoLocation'));
        detectedRow.subtitle = formatLocationStatus(bus);

        syncCombo(unitsRow, UNIT_OPTIONS, cfg.get('units'));
        syncCombo(hourFormatRow, HOUR_FORMAT_OPTIONS, cfg.get('hourFormat'));
        syncCombo(refreshRow, refreshOptions, cfg.get('refreshMinutes'));

        const windVal = Number(cfg.get('windyThresholdKmh') ?? 30);
        if (Math.round(windRow.value) !== windVal)
            windRow.value = windVal;

        syncCombo(backdropRow, BACKDROP_OPTIONS, cfg.get('backdropStyle'));
        if (animateSkyRow.active !== Boolean(cfg.get('animateSky')))
            animateSkyRow.active = Boolean(cfg.get('animateSky'));
        if (animateIconsRow.active !== Boolean(cfg.get('animateIcons')))
            animateIconsRow.active = Boolean(cfg.get('animateIcons'));
        if (skyFloorRow.active !== Boolean(cfg.get('skyFloor')))
            skyFloorRow.active = Boolean(cfg.get('skyFloor'));

        const curScene = cfg.get('skyFloorScene');
        if (sceneComboFallback) {
            syncCombo(sceneComboFallback, SCENE_OPTIONS, curScene);
        } else {
            const btn = sceneButtons.get(curScene);
            if (btn && !btn.active) btn.set_active(true);
            const meta = SCENE_OPTIONS.find(s => s.value === curScene);
            if (meta && sceneSelectedCaption)
                sceneSelectedCaption.label = _(meta.label);
        }

        syncCombo(hourlyViewRow, HOURLY_VIEW_OPTIONS, cfg.get('hourlyView'));
        syncCombo(conditionStripRow, CONDITION_STRIP_OPTIONS, cfg.get('conditionStrip'));
        syncCombo(emphasisRow, EMPHASIS_OPTIONS, cfg.get('textEmphasis'));
        if (embossRow.active !== Boolean(cfg.get('textEmboss')))
            embossRow.active = Boolean(cfg.get('textEmboss'));

        syncCombo(providerRow, PROVIDER_OPTIONS, cfg.get('provider'));
        syncCombo(omModelRow, OM_MODEL_OPTIONS, cfg.get('omModel'));

        syncSensitivity();
    });

    syncSensitivity();

    // =========================================================================
    // Control signal wiring (one config.set per user change)
    // =========================================================================
    autoLocRow.connect('notify::active', () => setKey('autoLocation', Boolean(autoLocRow.active)));
    locRefreshBtn.connect('clicked', () => {
        if (!cfg.get('autoLocation')) return;
        bus.location?.refresh?.({ force: true });
    });

    const wireCombo = (row, options, key) => {
        row.connect('notify::selected', () => {
            const opt = options[row.selected];
            if (opt) setKey(key, opt.value);
        });
    };
    wireCombo(unitsRow, UNIT_OPTIONS, 'units');
    wireCombo(hourFormatRow, HOUR_FORMAT_OPTIONS, 'hourFormat');
    wireCombo(refreshRow, refreshOptions, 'refreshMinutes');
    windRow.connect('notify::value', () => {
        setKey('windyThresholdKmh', Math.round(windRow.value));
    });

    wireCombo(backdropRow, BACKDROP_OPTIONS, 'backdropStyle');
    animateSkyRow.connect('notify::active', () => setKey('animateSky', Boolean(animateSkyRow.active)));
    animateIconsRow.connect('notify::active', () => setKey('animateIcons', Boolean(animateIconsRow.active)));
    skyFloorRow.connect('notify::active', () => setKey('skyFloor', Boolean(skyFloorRow.active)));
    if (sceneComboFallback)
        wireCombo(sceneComboFallback, SCENE_OPTIONS, 'skyFloorScene');

    wireCombo(hourlyViewRow, HOURLY_VIEW_OPTIONS, 'hourlyView');
    wireCombo(conditionStripRow, CONDITION_STRIP_OPTIONS, 'conditionStrip');
    wireCombo(emphasisRow, EMPHASIS_OPTIONS, 'textEmphasis');
    embossRow.connect('notify::active', () => setKey('textEmboss', Boolean(embossRow.active)));

    wireCombo(providerRow, PROVIDER_OPTIONS, 'provider');
    wireCombo(omModelRow, OM_MODEL_OPTIONS, 'omModel');

    clearCacheBtn.connect('clicked', () => {
        bus.cache?.clear?.();
        refreshCacheReadout();
        bus.forecasts?.invalidateAll?.();
        bus.emit?.('toast', {
            id: 'cache-cleared',
            title: _('Forecast cache cleared'),
            timeoutSec: 4,
        });
    });

    // =========================================================================
    // Bus subscriptions (cleaned up cleanly on dialog close)
    // =========================================================================
    if (bus?.on) {
        unsubs.push(
            bus.on('config-changed', () => {
                syncAllFromConfig();
                withGuard(() => refreshCacheReadout());
            }),
            bus.on('location-changed', () => withGuard(() => {
                detectedRow.subtitle = formatLocationStatus(bus);
                if (cfg.get('provider') === 'noaa-nws')
                    nwsInfoRow.subtitle = formatNwsFallbackNote(bus);
                refreshCacheReadout();
            })),
            bus.on('forecast-updated', () => withGuard(() => {
                if (cfg.get('provider') === 'noaa-nws')
                    nwsInfoRow.subtitle = formatNwsFallbackNote(bus);
                refreshCacheReadout();
            })),
            bus.on('cities-changed', () => withGuard(() => {
                if (cfg.get('provider') === 'noaa-nws')
                    nwsInfoRow.subtitle = formatNwsFallbackNote(bus);
                refreshCacheReadout();
            })),
        );
    }

    dialog.connect('closed', () => {
        closed = true;
        for (const off of unsubs.splice(0))
            off();
        for (const area of thumbAreas.splice(0))
            area.set_draw_func(null);
    });

    // Structured handles for T1 behavioral verification
    dialog.controls = {
        pages: { general: generalPage, appearance: appearancePage, data: dataPage },
        autoLocRow,
        detectedRow,
        locRefreshBtn,
        unitsRow,
        hourFormatRow,
        refreshRow,
        windRow,
        backdropRow,
        animateSkyRow,
        animateIconsRow,
        skyFloorRow,
        sceneRow,
        sceneButtons,
        sceneComboFallback,
        sceneSurfaces: surfaces,
        sceneKeyController,
        onSceneKey,
        hourlyViewRow,
        conditionStripRow,
        emphasisRow,
        embossRow,
        providerRow,
        nwsInfoRow,
        omModelRow,
        advisoriesRow,
        clearCacheRow,
        clearCacheBtn,
        cacheSummary: () => measureCache(bus),
    };

    dialog.present(window);
    return dialog;
}
