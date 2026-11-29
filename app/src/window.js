// window.js — AdwApplicationWindow shell: whole-window sky backdrop,
// Adw.ToastOverlay around Adw.NavigationSplitView, responsive breakpoints
// (600sp collapsed push navigation + 1100px medium tier), glass nav/close
// plates, lazy CityPage construction, startup milestone marks, empty state
// with Undo gating, geometry restore/clamping/persistence, and shell actions.

import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import GObject from 'gi://GObject?version=2.0';
import Gdk from 'gi://Gdk?version=4.0';
import Gtk from 'gi://Gtk?version=4.0';
import Adw from 'gi://Adw?version=1';
import { CityPage } from './citypage.js';
import { SidebarView } from './sidebar.js';
import { AddCityDialog } from './addcity.js';
import { buildShortcutsDialog, showAbout } from './shortcuts.js';
import { presentPreferences } from './prefs.js';
import {
    makeWeatherIcon, makeSkyBackdrop, uiMotionEnabled, skyMotionEnabled,
} from './glyph.js';
import { sampleSky } from './sky.js';
import { judgeInk, applyInk } from './ink.js';
import { MY_LOCATION_ID } from './location.js';
import { mark } from './startup.js';
import { clock } from './clock.js';
import { _, fmt } from './i18n.js';

const MIN_WIDTH = 360;
const MIN_HEIGHT = 480;
const DEFAULT_WIDTH = 1040;
const DEFAULT_HEIGHT = 740;
const GEOM_SAVE_DEBOUNCE_MS = 300;

const SOLID_SCRIM_DARK = Object.freeze([0.03, 0.045, 0.08, 0.78]);
const SOLID_SCRIM_LIGHT = Object.freeze([0.97, 0.975, 0.995, 0.80]);
const EMPTY_SKY_VIEW = Object.freeze({
    scene: 'sun', night: false, phase: 0.62, glow: 0, solar: null,
});

function monitorBounds(surface = null) {
    try {
        const display = Gdk.Display.get_default();
        if (!display) return null;
        let mon = null;
        if (surface && typeof display.get_monitor_at_surface === 'function')
            mon = display.get_monitor_at_surface(surface);
        if (!mon && typeof display.get_monitors === 'function') {
            const list = display.get_monitors();
            if (list && list.get_n_items() > 0)
                mon = list.get_item(0);
        }
        const geo = mon?.get_geometry?.();
        if (geo && geo.width > 0 && geo.height > 0)
            return { width: geo.width, height: geo.height };
    } catch { /* headless fallback */ }
    return null;
}

function clampGeometryToMonitor(saved, surface = null) {
    let width = Math.max(MIN_WIDTH, Math.round(saved?.width ?? DEFAULT_WIDTH));
    let height = Math.max(MIN_HEIGHT, Math.round(saved?.height ?? DEFAULT_HEIGHT));
    const mon = monitorBounds(surface);
    if (mon) {
        if (mon.width >= MIN_WIDTH)
            width = Math.min(width, mon.width);
        if (mon.height >= MIN_HEIGHT)
            height = Math.min(height, mon.height);
    }
    return {
        width,
        height,
        maximized: Boolean(saved?.maximized),
    };
}

export const MainWindow = GObject.registerClass({ gTypeName: 'WMainWindow' },
class MainWindow extends Adw.ApplicationWindow {
    #bus;
    #appMenuModel;
    #sidebar;
    #contentStack;
    #contentOverlay;
    #navPage;
    #emptyPage;
    #emptyCopyBox;
    #emptyPrivacyBox;
    #locatingPage;
    #locatingSpinner;
    #locatingLabel;
    #blankPage;
    #shellStack;
    #split;
    #toastOverlay;
    #windowSky;
    #closeButton;
    #backPlate;
    #plateMenu;
    #plateMenuMounted = false;
    #mediumBp;
    #narrowBp;
    #pages = new Map();
    #toasts = new Map();
    #unitsAct = null;
    #intervalAct = null;
    #animateAct = null;
    #skyAct = null;
    #backAct = null;
    #windowMappedMarked = false;
    #firstContentMarked = false;
    #frameClock = null;
    #afterPaintId = 0;
    #frameClockRetryId = 0;
    #lazyIdleId = 0;
    #geomSaveTimer = 0;
    #lastNormalWidth = DEFAULT_WIDTH;
    #lastNormalHeight = DEFAULT_HEIGHT;
    #unsubs = [];
    #styleManager = null;
    #styleDarkId = 0;
    #gtkSettings = null;
    #decoLayoutId = 0;
    #disposed = false;

    constructor(app) {
        const initGeom = clampGeometryToMonitor(app?.bus?.config?.window);
        super({
            application: app,
            default_width: initGeom.width,
            default_height: initGeom.height,
        });
        this.#bus = app.bus;
        this.#lastNormalWidth = initGeom.width;
        this.#lastNormalHeight = initGeom.height;

        this.set_size_request(MIN_WIDTH, MIN_HEIGHT);
        if (initGeom.maximized)
            this.maximize();

        this.#appMenuModel = this.#buildAppMenu();

        // City-page content stack + locating / undo-blank helper pages
        this.#contentStack = new Gtk.Stack({
            vhomogeneous: false,
            hhomogeneous: false,
        });
        this.#blankPage = new Gtk.Box();
        this.#contentStack.add_named(this.#blankPage, '__blank__');
        this.#locatingPage = this.#buildLocatingPage();
        this.#contentStack.add_named(this.#locatingPage, '__locating__');

        // Content overlay hosts the city stack plus narrow glass navigation plates
        this.#contentOverlay = new Gtk.Overlay();
        this.#contentOverlay.set_child(this.#contentStack);

        this.#backPlate = new Gtk.Button({
            icon_name: 'go-previous-symbolic',
            valign: Gtk.Align.START,
            halign: Gtk.Align.START,
            margin_top: 6,
            margin_start: 8,
            tooltip_text: _('Back to city list (Alt+Left)'),
            css_classes: ['back-plate'],
            action_name: 'win.back',
            visible: false,
        });
        this.#backPlate.update_property(
            [Gtk.AccessibleProperty.LABEL],
            [_('Back to city list')]);
        this.#contentOverlay.add_overlay(this.#backPlate);

        // Mounted on contentOverlay ONLY while collapsed on a city page so
        // wide mode keeps a single Gtk.MenuButton (in the sidebar header).
        this.#plateMenu = new Gtk.MenuButton({
            icon_name: 'open-menu-symbolic',
            menu_model: this.#appMenuModel,
            valign: Gtk.Align.START,
            halign: Gtk.Align.END,
            margin_top: 6,
            margin_end: 58,
            tooltip_text: _('WeatherGlass menu'),
            css_classes: ['plate-menu'],
        });
        this.#plateMenu.update_property(
            [Gtk.AccessibleProperty.LABEL],
            [_('WeatherGlass menu')]);

        this.#navPage = new Adw.NavigationPage({
            title: _('WeatherGlass'),
            child: this.#contentOverlay,
        });

        this.#sidebar = new SidebarView(this.#bus, { menuModel: this.#appMenuModel });
        this.#sidebar.connect('city-activated', (_s, id) => {
            this.#bus.config.setActiveCity(id);
            if (this.#split.collapsed)
                this.#split.set_show_content(true);
        });

        this.#split = new Adw.NavigationSplitView({
            sidebar: new Adw.NavigationPage({
                title: _('Cities'),
                child: this.#sidebar,
            }),
            content: this.#navPage,
            collapsed: false,
            min_sidebar_width: 220,
            max_sidebar_width: 296,
        });
        this.#split.add_css_class('sky-split');
        this.#split.connect('notify::collapsed', () => this.#syncChrome());
        this.#split.connect('notify::show-content', () => this.#syncChrome());

        this.#emptyPage = this.#buildEmptyPage();

        // Top-level shell stack switches cleanly between split view and full-window
        // Empty first-run state ("No sidebar until a city exists", design-spec §2.6).
        this.#shellStack = new Gtk.Stack({
            vhomogeneous: false,
            hhomogeneous: false,
        });
        this.#shellStack.add_named(this.#split, 'split');
        this.#shellStack.add_named(this.#emptyPage, 'empty');

        this.#toastOverlay = new Adw.ToastOverlay();
        this.#toastOverlay.set_child(this.#shellStack);

        // One sky behind the WHOLE window: the toast overlay and split view
        // float over it, with the sidebar darkened by its tinted-glass shell.
        this.#windowSky = makeSkyBackdrop(
            () => this.#activeSkyView(),
            () => skyMotionEnabled(this.#bus));

        const rootOverlay = new Gtk.Overlay();
        rootOverlay.set_child(this.#windowSky);
        rootOverlay.add_overlay(this.#toastOverlay);
        rootOverlay.set_measure_overlay(this.#toastOverlay, true);

        this.#closeButton = new Gtk.Button({
            icon_name: 'window-close-symbolic',
            valign: Gtk.Align.START,
            halign: Gtk.Align.END,
            margin_top: 7,
            margin_end: 7,
            tooltip_text: _('Close (Ctrl+W)'),
            css_classes: ['win-close'],
            action_name: 'win.close',
        });
        this.#closeButton.update_property(
            [Gtk.AccessibleProperty.LABEL],
            [_('Close window')]);
        rootOverlay.add_overlay(this.#closeButton);
        this.set_content(rootOverlay);

        // Responsive breakpoints (medium added before narrow so narrow wins
        // whenever both match, including under text-scaling-factor > 1).
        const initTier = initGeom.width <= 600
            ? 'narrow'
            : (initGeom.width <= 1100 ? 'medium' : 'wide');
        this.#bus.layout = { tier: initTier, collapsed: false };

        this.#mediumBp = new Adw.Breakpoint({
            condition: Adw.BreakpointCondition.parse('max-width: 1100px'),
        });
        this.#narrowBp = new Adw.Breakpoint({
            condition: Adw.BreakpointCondition.parse('max-width: 600sp'),
        });
        this.#narrowBp.add_setter(this.#split, 'collapsed', true);
        this.add_breakpoint(this.#mediumBp);
        this.add_breakpoint(this.#narrowBp);
        this.connect('notify::current-breakpoint', () => this.#syncBreakpoint());

        this.#registerActions();
        this.#applyThemeClass();
        this.#applyEmbossClass();
        this.#applyWindowSkyMode();
        this.#hookBus();
        this.#hookChromeAndGeometry();
        this.#hookStartupMarks();
        this.#showStartupNotices();
        this.sync();
        this.#syncChrome();
    }

    /** Number of constructed CityPage instances (used by lazy-build tests). */
    get pageCount() {
        return this.#pages.size;
    }

    /** True when a toast with `id` is currently active in the ToastOverlay. */
    hasToast(id) {
        return this.#toasts.has(id);
    }

    /** Public helper matching AddCityDialog's onPick contract (also testable directly). */
    addCityFromPicker(loc) {
        return this.#onCityPicked(loc);
    }

    #buildEmptyPage() {
        const page = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            hexpand: true,
            vexpand: true,
            valign: Gtk.Align.FILL,
            halign: Gtk.Align.FILL,
            css_classes: ['empty-state-page'],
        });

        const clamp = new Adw.Clamp({
            maximum_size: 420,
            tightening_threshold: 300,
            valign: Gtk.Align.CENTER,
            vexpand: true,
            margin_start: 24,
            margin_end: 24,
            margin_top: 24,
            margin_bottom: 24,
        });

        const box = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 12,
            valign: Gtk.Align.CENTER,
            halign: Gtk.Align.CENTER,
        });

        box.append(makeWeatherIcon(84, () => ({ scene: 'partly' }),
            () => uiMotionEnabled(this.#bus)));

        this.#emptyCopyBox = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 6,
            halign: Gtk.Align.CENTER,
        });

        const heading = new Gtk.Label({
            label: _('No cities yet.'),
            justify: Gtk.Justification.CENTER,
            wrap: true,
            css_classes: ['title-2'],
        });
        const subtitle = new Gtk.Label({
            label: _('Add a city or region to see its forecast here.'),
            justify: Gtk.Justification.CENTER,
            wrap: true,
            css_classes: ['hero-cond'],
        });
        this.#emptyCopyBox.append(heading);
        this.#emptyCopyBox.append(subtitle);
        box.append(this.#emptyCopyBox);

        const actions = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 10,
            halign: Gtk.Align.CENTER,
            margin_top: 8,
        });

        const emptyAdd = new Gtk.Button({
            label: _('Add a City'),
            halign: Gtk.Align.CENTER,
            height_request: 44,
            action_name: 'win.add-city',
            css_classes: ['suggested-action', 'pill'],
        });
        actions.append(emptyAdd);

        const enableLoc = new Gtk.Button({
            label: _('Enable My Location'),
            halign: Gtk.Align.CENTER,
            height_request: 44,
            css_classes: ['empty-secondary'],
        });
        enableLoc.connect('clicked', () => {
            this.#bus.config.set('autoLocation', true);
        });
        actions.append(enableLoc);
        box.append(actions);

        const privacy = new Gtk.Label({
            label: _('Uses GNOME Location Services, or an IP lookup if they are off. '
                + 'You can turn it off in Preferences.'),
            justify: Gtk.Justification.CENTER,
            wrap: true,
            css_classes: ['hero-loc', 'caption'],
        });
        this.#emptyPrivacyBox = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            halign: Gtk.Align.CENTER,
            margin_top: 4,
        });
        this.#emptyPrivacyBox.append(privacy);
        box.append(this.#emptyPrivacyBox);

        clamp.set_child(box);
        page.append(clamp);
        return page;
    }

    #buildLocatingPage() {
        const box = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 12,
            valign: Gtk.Align.CENTER,
            halign: Gtk.Align.CENTER,
            margin_start: 24,
            margin_end: 24,
        });
        this.#locatingSpinner = new Adw.Spinner({
            width_request: 32,
            height_request: 32,
        });
        this.#locatingLabel = new Gtk.Label({
            label: _('Finding your location…'),
            justify: Gtk.Justification.CENTER,
            wrap: true,
            css_classes: ['hero-cond'],
        });
        box.append(this.#locatingSpinner);
        box.append(this.#locatingLabel);
        return box;
    }

    #allCities() {
        const cfg = this.#bus.config;
        const locCity = cfg.autoLocation ? (this.#bus.location?.city?.() ?? null) : null;
        return locCity ? [locCity, ...cfg.cities] : cfg.cities;
    }

    #isEmptyState() {
        const cfg = this.#bus.config;
        const undoPending = Boolean(this.#bus.undo?.pending);
        return cfg.cities.length === 0 && !cfg.autoLocation && !undoPending;
    }

    #activeCityId() {
        const cfg = this.#bus.config;
        const all = this.#allCities();
        if (all.some(c => c.id === cfg.activeCityId))
            return cfg.activeCityId;
        return all[0]?.id ?? '';
    }

    #activeSkyView() {
        const baseView = this.#isEmptyState()
            ? EMPTY_SKY_VIEW
            : (this.#pages.get(this.#activeCityId())?.skyView()
                ?? { scene: 'partly', night: false, phase: 0.62, glow: 0, solar: null });
        const cfg = this.#bus.config;
        const dark = Boolean(Adw.StyleManager.get_default()?.dark);
        const scrim = cfg.backdropStyle === 'solid'
            ? (dark ? SOLID_SCRIM_DARK : SOLID_SCRIM_LIGHT)
            : null;
        return {
            ...baseView,
            scrim,
            floor: Boolean(cfg.skyFloor),
            floorScene: cfg.skyFloorScene,
        };
    }

    #applyThemeClass() {
        const dark = Boolean(Adw.StyleManager.get_default()?.dark);
        if (dark) {
            this.add_css_class('wg-dark');
            this.remove_css_class('wg-light');
        } else {
            this.add_css_class('wg-light');
            this.remove_css_class('wg-dark');
        }
    }

    #applyEmbossClass() {
        if (this.#bus.config.textEmboss === false)
            this.add_css_class('aw-flat');
        else
            this.remove_css_class('aw-flat');
    }

    #applyEmptySkyStyle() {
        if (!this.#emptyPage) return;
        const style = this.#bus.config.backdropStyle;
        this.#emptyPage.remove_css_class('sky-on');
        this.#emptyPage.remove_css_class('sky-solid');
        if (style === 'animated') {
            this.#emptyPage.add_css_class('sky-on');
            const samples = [0.42, 0.50, 0.58, 0.66].map(fy =>
                sampleSky(EMPTY_SKY_VIEW.scene, EMPTY_SKY_VIEW.night, fy,
                    EMPTY_SKY_VIEW.glow, EMPTY_SKY_VIEW.solar));
            const verdict = judgeInk(samples);
            applyInk(this.#emptyCopyBox, verdict, true);
            applyInk(this.#emptyPrivacyBox, verdict, true);
        } else if (style === 'solid') {
            this.#emptyPage.add_css_class('sky-solid');
            applyInk(this.#emptyCopyBox, null, false);
            applyInk(this.#emptyPrivacyBox, null, false);
        } else {
            applyInk(this.#emptyCopyBox, null, false);
            applyInk(this.#emptyPrivacyBox, null, false);
        }
    }

    #applyWindowSkyMode() {
        const style = this.#bus.config.backdropStyle;
        const on = style !== 'accent';
        if (on) this.add_css_class('sky-window');
        else this.remove_css_class('sky-window');

        for (const cls of ['backdrop-animated', 'backdrop-solid', 'backdrop-accent'])
            this.remove_css_class(cls);
        this.add_css_class(`backdrop-${style}`);

        this.#windowSky?.set_visible(on);
        this.#applyEmptySkyStyle();
        if (on) this.#invalidateWindowSky();
    }

    #invalidateWindowSky() {
        if (this.#bus.config.backdropStyle !== 'accent')
            this.#windowSky?.invalidateState?.();
    }

    #syncBreakpoint() {
        const cur = this.get_current_breakpoint();
        const collapsed = cur === this.#narrowBp;
        const tier = collapsed ? 'narrow' : (cur === this.#mediumBp ? 'medium' : 'wide');

        if (collapsed) this.add_css_class('narrow');
        else this.remove_css_class('narrow');

        this.#sidebar.setCollapsed(collapsed);

        const prev = this.#bus.layout;
        const changed = !prev || prev.tier !== tier || prev.collapsed !== collapsed;
        this.#bus.layout = { tier, collapsed };
        this.#syncChrome();

        if (changed)
            this.#bus.emit('layout-changed', { tier, collapsed });
    }

    #isCloseAllowed() {
        if (this.fullscreened) return false;
        try {
            const gs = Gtk.Settings.get_default();
            const layout = gs?.gtk_decoration_layout;
            if (typeof layout === 'string') {
                const tokens = layout.split(/[:,]/).map(s => s.trim()).filter(Boolean);
                return tokens.includes('close');
            }
        } catch { /* default visible */ }
        return true;
    }

    #syncChrome() {
        if (this.#disposed) return;
        const collapsed = Boolean(this.#split?.collapsed);
        const empty = this.#isEmptyState();
        const onCityPage = !empty && Boolean(this.#split?.show_content);
        const closeAllowed = this.#isCloseAllowed();

        // Back plate & win.back are active ONLY when collapsed on a city page.
        const showBack = collapsed && onCityPage;
        this.#backPlate.set_visible(showBack);
        this.#backAct?.set_enabled(showBack);

        // Mount plate-menu ONLY when collapsed on a city page.
        if (showBack && !this.#plateMenuMounted) {
            this.#contentOverlay.add_overlay(this.#plateMenu);
            this.#plateMenuMounted = true;
        } else if (!showBack && this.#plateMenuMounted) {
            this.#contentOverlay.remove_overlay(this.#plateMenu);
            this.#plateMenuMounted = false;
        }
        if (this.#plateMenuMounted) {
            this.#plateMenu.set_margin_end(closeAllowed ? 58 : 8);
            this.#plateMenu.set_visible(true);
        }

        // Propagate close affordance policy to SidebarView's narrow header close
        // button so it honors gtk-decoration-layout and fullscreen state too.
        this.#sidebar?.setCloseAllowed?.(closeAllowed);

        // Window close plate: hidden if decoration-layout omits close or window
        // is fullscreen, and hidden on the narrow city-list root (where the
        // sidebar header owns the 44 px close button).
        const showClosePlate = closeAllowed && (!collapsed || onCityPage || empty);
        this.#closeButton.set_visible(showClosePlate);
        this.#closeButton.set_margin_top(collapsed ? 6 : 7);
        this.#closeButton.set_margin_end(collapsed ? 8 : 7);
    }

    #buildAppMenu() {
        const menu = new Gio.Menu();

        const actions = new Gio.Menu();
        actions.append(_('Organize Cities'), 'win.organize');
        actions.append(_('Refresh All'), 'win.refresh');
        menu.append_section(null, actions);

        const units = new Gio.Menu();
        units.append(_('Metric (°C · km/h)'), 'win.units::metric');
        units.append(_('Imperial (°F · mph)'), 'win.units::imperial');
        menu.append_submenu(_('Units'), units);

        const appSection = new Gio.Menu();
        appSection.append(_('Preferences…'), 'win.preferences');
        appSection.append(_('Keyboard Shortcuts'), 'win.shortcuts');
        appSection.append(_('About WeatherGlass'), 'win.about');
        menu.append_section(null, appSection);

        return menu;
    }

    #registerActions() {
        const cfg = this.#bus.config;

        this.#sidebar.installActions(this);

        this.#unitsAct = new Gio.SimpleAction({
            name: 'units',
            parameter_type: new GLib.VariantType('s'),
            state: new GLib.Variant('s', cfg.units),
        });
        this.#unitsAct.connect('change-state', (a, v) => {
            cfg.setUnits(v.get_string()[0]);
            a.state = v;
        });
        this.add_action(this.#unitsAct);

        // Deprecated v1 actions kept until integration removes shims (t1-idle.js).
        this.#intervalAct = new Gio.SimpleAction({
            name: 'interval',
            parameter_type: new GLib.VariantType('s'),
            state: new GLib.Variant('s', String(cfg.refreshMinutes)),
        });
        this.#intervalAct.connect('change-state', (a, v) => {
            cfg.setRefreshMinutes(parseInt(v.get_string()[0], 10));
            a.state = v;
        });
        this.add_action(this.#intervalAct);

        this.#animateAct = new Gio.SimpleAction({
            name: 'animate',
            state: new GLib.Variant('b', cfg.animateSky || cfg.animateIcons),
        });
        this.#animateAct.connect('activate', a => {
            const on = !a.state.get_boolean();
            cfg.setAnimate(on);
            a.state = new GLib.Variant('b', on);
        });
        this.add_action(this.#animateAct);

        this.#skyAct = new Gio.SimpleAction({
            name: 'sky',
            state: new GLib.Variant('b', cfg.backdropStyle !== 'accent'),
        });
        this.#skyAct.connect('activate', a => {
            const on = !a.state.get_boolean();
            cfg.set('backdropStyle', on ? 'animated' : 'accent');
            a.state = new GLib.Variant('b', on);
        });
        this.add_action(this.#skyAct);

        const selectCityAct = new Gio.SimpleAction({
            name: 'select-city',
            parameter_type: new GLib.VariantType('i'),
        });
        selectCityAct.connect('activate', (_a, v) => {
            const idx = v.get_int32() - 1;
            const city = this.#allCities()[idx];
            if (city) {
                cfg.setActiveCity(city.id);
                if (this.#split.collapsed)
                    this.#split.set_show_content(true);
            }
        });
        this.add_action(selectCityAct);

        this.#backAct = new Gio.SimpleAction({
            name: 'back',
            enabled: false,
        });
        this.#backAct.connect('activate', () => {
            if (this.#split.collapsed && this.#split.show_content)
                this.#split.set_show_content(false);
        });
        this.add_action(this.#backAct);

        const simple = (name, cb) => {
            const a = new Gio.SimpleAction({ name });
            a.connect('activate', cb);
            this.add_action(a);
        };
        simple('close', () => this.close());
        simple('refresh',
            () => this.#bus.forecasts.kick(this.#activeCityId() || null, true));
        simple('add-city', () => this.offerAddCity());
        simple('preferences', () => presentPreferences(this, this.#bus));
        simple('about', () => showAbout(this));
        simple('shortcuts', () => buildShortcutsDialog().present(this));
    }

    #syncActionStates(kind) {
        const cfg = this.#bus.config;
        if (kind === 'units' && this.#unitsAct)
            this.#unitsAct.state = new GLib.Variant('s', cfg.units);
        if ((kind === 'refreshMinutes' || kind === 'refresh') && this.#intervalAct)
            this.#intervalAct.state = new GLib.Variant('s', String(cfg.refreshMinutes));
        if ((kind === 'animateSky' || kind === 'animateIcons' || kind === 'animate') && this.#animateAct) {
            const on = cfg.animateSky || cfg.animateIcons;
            if (this.#animateAct.state.get_boolean() !== on)
                this.#animateAct.state = new GLib.Variant('b', on);
        }
        if ((kind === 'backdropStyle' || kind === 'sky') && this.#skyAct) {
            const on = cfg.backdropStyle !== 'accent';
            if (this.#skyAct.state.get_boolean() !== on)
                this.#skyAct.state = new GLib.Variant('b', on);
        }
    }

    #showToast(opts) {
        if (!opts || this.#disposed) return;
        const id = opts.id ?? null;
        if (id !== null && this.#toasts.has(id))
            this.#dismissToast(id);

        const toast = new Adw.Toast({ title: String(opts.title ?? '') });
        if (typeof opts.timeoutSec === 'number' && Number.isFinite(opts.timeoutSec))
            toast.set_timeout(Math.max(0, Math.round(opts.timeoutSec)));
        if (opts.button) {
            toast.set_button_label(String(opts.button));
            if (typeof opts.onAction === 'function')
                toast.connect('button-clicked', () => opts.onAction());
        }

        if (id !== null)
            this.#toasts.set(id, toast);
        toast.connect('dismissed', () => {
            if (id !== null && this.#toasts.get(id) === toast)
                this.#toasts.delete(id);
        });
        this.#toastOverlay.add_toast(toast);
    }

    #dismissToast(id) {
        if (id === undefined || id === null) {
            for (const toast of [...this.#toasts.values()])
                toast.dismiss();
            this.#toasts.clear();
            return;
        }
        const toast = this.#toasts.get(id);
        if (!toast) return;
        this.#toasts.delete(id);
        toast.dismiss();
    }

    #showSaveFailedToast() {
        this.#showToast({
            id: 'config-save-failed',
            title: _('Could not save settings — changes apply for this session only.'),
            timeoutSec: 6,
        });
    }

    #showStartupNotices() {
        const cfg = this.#bus.config;
        if (cfg.loadNotice?.kind === 'corrupt-backup') {
            this.#showToast({
                id: 'config-load-notice',
                title: _('Settings file was unreadable — reset to defaults (backup saved).'),
                timeoutSec: 6,
            });
        }
        if (cfg.saveError)
            this.#showSaveFailedToast();
    }

    #hookBus() {
        const bus = this.#bus;
        this.#unsubs.push(
            bus.on('config-changed', kind => {
                this.#syncActionStates(kind);
                if (kind === 'active-city' || kind === 'units' || kind === 'autoLocation')
                    this.sync();
                if (kind === 'backdropStyle' || kind === 'animateSky' || kind === 'animateIcons'
                    || kind === 'skyFloor' || kind === 'skyFloorScene'
                    || kind === 'sky' || kind === 'animate')
                    this.#applyWindowSkyMode();
                if (kind === 'textEmboss')
                    this.#applyEmbossClass();
                if (kind === 'active-city')
                    this.#invalidateWindowSky();
            }),
            bus.on('cities-changed', () => this.sync()),
            bus.on('location-changed', () => this.sync()),
            bus.on('undo-settled', () => this.sync()),
            bus.on('sky-invalidated', id => {
                if (id === this.#activeCityId()) this.#invalidateWindowSky();
            }),
            bus.on('remove-city', id => bus.config.removeCity(id)),
            bus.on('move-city', (id, delta) => bus.config.moveCity(id, delta)),
            bus.on('move-city-to', (id, to) => bus.config.moveCityTo(id, to)),
            bus.on('request-refresh', id => bus.forecasts.kick(id, true)),
            bus.on('toast', opts => this.#showToast(opts)),
            bus.on('toast-dismiss', id => this.#dismissToast(id)),
            bus.on('config-save-failed', () => this.#showSaveFailedToast()),
        );

        this.#styleManager = Adw.StyleManager.get_default();
        if (this.#styleManager) {
            this.#styleDarkId = this.#styleManager.connect('notify::dark', sm => {
                this.#applyThemeClass();
                for (const page of this.#pages.values())
                    page.dark = sm.dark;
                this.#applyEmptySkyStyle();
                this.#invalidateWindowSky();
            });
        }
    }

    #hookChromeAndGeometry() {
        try {
            this.#gtkSettings = Gtk.Settings.get_default();
            if (this.#gtkSettings) {
                this.#decoLayoutId = this.#gtkSettings.connect(
                    'notify::gtk-decoration-layout', () => this.#syncChrome());
            }
        } catch {
            this.#gtkSettings = null;
        }

        this.connect('notify::fullscreened', () => this.#syncChrome());
        this.connect('notify::default-width', () => this.#onGeometryChanged());
        this.connect('notify::default-height', () => this.#onGeometryChanged());
        this.connect('notify::maximized', () => this.#onGeometryChanged());
        this.connect('close-request', () => {
            this.#saveWindowGeometryNow();
            return false;
        });
        this.connect('unrealize', () => this.#teardown());
    }

    #captureNormalSize() {
        if (this.maximized || this.fullscreened) return;
        const [dw, dh] = this.get_default_size();
        if (dw >= MIN_WIDTH && dh >= MIN_HEIGHT) {
            this.#lastNormalWidth = dw;
            this.#lastNormalHeight = dh;
        }
    }

    #onGeometryChanged() {
        if (this.#disposed) return;
        this.#captureNormalSize();
        if (this.#geomSaveTimer) {
            clock.clearTimeout(this.#geomSaveTimer);
            this.#geomSaveTimer = 0;
        }
        this.#geomSaveTimer = clock.setTimeout(GEOM_SAVE_DEBOUNCE_MS, () => {
            this.#geomSaveTimer = 0;
            this.#saveWindowGeometryNow();
        });
    }

    #saveWindowGeometryNow() {
        if (this.#geomSaveTimer) {
            clock.clearTimeout(this.#geomSaveTimer);
            this.#geomSaveTimer = 0;
        }
        if (this.#disposed) return;
        this.#captureNormalSize();
        this.#bus.config.setWindowGeometry({
            width: this.#lastNormalWidth,
            height: this.#lastNormalHeight,
            maximized: Boolean(this.maximized),
        });
    }

    #clampMappedGeometryToMonitor() {
        if (this.maximized || this.fullscreened) return;
        const surface = this.get_surface?.() ?? null;
        const [dw, dh] = this.get_default_size();
        const clamped = clampGeometryToMonitor(
            { width: dw || this.#lastNormalWidth, height: dh || this.#lastNormalHeight, maximized: false },
            surface);
        if (clamped.width !== dw || clamped.height !== dh) {
            this.#lastNormalWidth = clamped.width;
            this.#lastNormalHeight = clamped.height;
            this.set_default_size(clamped.width, clamped.height);
        }
    }

    #hookStartupMarks() {
        const detachFrameClock = () => {
            if (this.#frameClockRetryId) {
                clock.clearTimeout(this.#frameClockRetryId);
                this.#frameClockRetryId = 0;
            }
            if (this.#frameClock && this.#afterPaintId) {
                this.#frameClock.disconnect(this.#afterPaintId);
                this.#afterPaintId = 0;
            }
            this.#frameClock = null;
        };

        const checkFirstContent = () => {
            if (this.#firstContentMarked) return;
            const activeId = this.#activeCityId();
            const page = activeId ? this.#pages.get(activeId) : null;
            const state = activeId ? this.#bus.forecasts?.getState(activeId) : null;
            if (!page?.hasData || !state?.data) return;
            this.#firstContentMarked = true;
            detachFrameClock();
            const contentSource = state.source === 'cache' ? 'cache' : 'network';
            mark('first-content', { contentSource, cityId: activeId });
            this.#scheduleLazyPages();
        };

        const attachFrameClock = () => {
            if (this.#firstContentMarked || this.#afterPaintId) return;
            const fc = this.get_frame_clock();
            if (!fc) {
                if (!this.#frameClockRetryId) {
                    this.#frameClockRetryId = clock.setTimeout(16, () => {
                        this.#frameClockRetryId = 0;
                        if (this.get_mapped()) attachFrameClock();
                    });
                }
                return;
            }
            this.#frameClock = fc;
            this.#afterPaintId = fc.connect('after-paint', () => checkFirstContent());
        };

        this.connect('map', () => {
            this.#clampMappedGeometryToMonitor();
            if (!this.#windowMappedMarked) {
                this.#windowMappedMarked = true;
                mark('window-mapped');
            }
            attachFrameClock();
        });
        this.connect('unmap', () => {
            this.#saveWindowGeometryNow();
            detachFrameClock();
            this.#cancelLazyPages();
        });
    }

    #ensurePage(city) {
        if (!city?.id) return null;
        let page = this.#pages.get(city.id);
        if (page) {
            if (city.id === MY_LOCATION_ID && page.city
                && (page.city.name !== city.name
                    || page.city.latitude !== city.latitude
                    || page.city.longitude !== city.longitude)) {
                page.dispose?.();
                this.#contentStack.remove(page);
                this.#pages.delete(city.id);
                page = null;
            } else {
                return page;
            }
        }
        page = new CityPage(this.#bus, city);
        page.dark = Boolean(Adw.StyleManager.get_default()?.dark);
        this.#contentStack.add_named(page, city.id);
        this.#pages.set(city.id, page);
        return page;
    }

    #cancelLazyPages() {
        if (this.#lazyIdleId) {
            GLib.Source.remove(this.#lazyIdleId);
            this.#lazyIdleId = 0;
        }
    }

    #scheduleLazyPages() {
        if (this.#disposed || this.#lazyIdleId || !this.#firstContentMarked)
            return;
        const nextMissing = () => this.#allCities().find(c => !this.#pages.has(c.id)) ?? null;
        if (!nextMissing()) return;

        this.#lazyIdleId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            if (this.#disposed || !this.get_mapped()) {
                this.#lazyIdleId = 0;
                return GLib.SOURCE_REMOVE;
            }
            const city = nextMissing();
            if (city)
                this.#ensurePage(city);
            if (nextMissing())
                return GLib.SOURCE_CONTINUE;
            this.#lazyIdleId = 0;
            return GLib.SOURCE_REMOVE;
        });
    }

    #onCityPicked(loc) {
        const res = this.#bus.config.addCity(loc);
        if (!res) return null;
        const cityName = res.city?.name || loc?.name || '';
        if (res.created) {
            this.#bus.emit('toast', {
                id: 'add-city',
                title: fmt(_('Added {city}'), { city: cityName }),
                timeoutSec: 4,
            });
        } else {
            this.#bus.emit('toast', {
                id: 'add-city',
                title: fmt(_('{city} is already in your list'), { city: cityName }),
                timeoutSec: 4,
            });
        }
        return res;
    }

    offerAddCity() {
        const current = this.get_visible_dialog?.();
        if (current instanceof AddCityDialog) return current;
        const dlg = new AddCityDialog(this.#bus, loc => this.#onCityPicked(loc));
        dlg.present(this);
        return dlg;
    }

    sync() {
        if (this.#disposed) return;
        const bus = this.#bus;
        const allCities = this.#allCities();

        this.#sidebar.sync();

        for (const [id, pg] of [...this.#pages]) {
            if (allCities.some(c => c.id === id)) continue;
            pg.dispose?.();
            this.#contentStack.remove(pg);
            this.#pages.delete(id);
        }

        if (this.#isEmptyState()) {
            this.#cancelLazyPages();
            this.#shellStack.set_visible_child_name('empty');
            this.#applyEmptySkyStyle();
            this.#sidebar.selectCity(null);
            this.title = _('WeatherGlass');
            this.#invalidateWindowSky();
            this.#syncChrome();
            return;
        }

        this.#shellStack.set_visible_child_name('split');
        this.#split.set_content(this.#navPage);

        if (!allCities.length) {
            this.#cancelLazyPages();
            this.#sidebar.selectCity(null);
            if (bus.config.autoLocation) {
                const st = bus.location?.state?.status;
                const locating = st !== 'unavailable';
                this.#locatingSpinner.visible = locating;
                this.#locatingLabel.label = locating
                    ? _('Finding your location…')
                    : _('Could not determine your location.');
                this.#contentStack.set_visible_child_name('__locating__');
            } else {
                // Pending Undo removal of the last city: wait for undo-settled.
                this.#contentStack.set_visible_child_name('__blank__');
            }
            this.title = _('WeatherGlass');
            this.#invalidateWindowSky();
            this.#syncChrome();
            return;
        }

        const activeId = this.#activeCityId();
        const activeCity = allCities.find(c => c.id === activeId);
        if (activeCity) {
            // Lazy pages: synchronously build ONLY the active city page here;
            // remaining cities build one per idle after first-content.
            this.#ensurePage(activeCity);
            this.#contentStack.set_visible_child_name(activeId);
            const displayName = activeCity.name || _('My location');
            this.#navPage.title = displayName;
            this.title = fmt(_('{city} — WeatherGlass'), { city: displayName });
        }

        this.#invalidateWindowSky();
        this.#sidebar.selectCity(activeId);
        this.#syncChrome();

        if (this.#firstContentMarked)
            this.#scheduleLazyPages();
    }

    #teardown() {
        if (this.#disposed) return;
        this.#disposed = true;
        if (this.#geomSaveTimer) {
            clock.clearTimeout(this.#geomSaveTimer);
            this.#geomSaveTimer = 0;
        }
        if (this.#frameClockRetryId) {
            clock.clearTimeout(this.#frameClockRetryId);
            this.#frameClockRetryId = 0;
        }
        if (this.#frameClock && this.#afterPaintId) {
            this.#frameClock.disconnect(this.#afterPaintId);
            this.#afterPaintId = 0;
        }
        this.#frameClock = null;
        this.#cancelLazyPages();
        for (const off of this.#unsubs.splice(0))
            off?.();
        if (this.#styleManager && this.#styleDarkId) {
            this.#styleManager.disconnect(this.#styleDarkId);
            this.#styleDarkId = 0;
        }
        this.#styleManager = null;
        if (this.#gtkSettings && this.#decoLayoutId) {
            this.#gtkSettings.disconnect(this.#decoLayoutId);
            this.#decoLayoutId = 0;
        }
        this.#gtkSettings = null;
        this.#sidebar?.dispose?.();
        for (const pg of this.#pages.values())
            pg.dispose?.();
        this.#pages.clear();
        this.#toasts.clear();
    }

    destroy() {
        this.#teardown();
        super.destroy();
    }

    vfunc_dispose() {
        this.#teardown();
        super.vfunc_dispose();
    }
});
