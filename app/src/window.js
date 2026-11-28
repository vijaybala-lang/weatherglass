// window.js — AdwApplicationWindow shell: whole-window sky backdrop,
// NavigationSplitView hosting SidebarView and CityPage stack, actions,
// and startup milestone marks (window-mapped, first-content).

import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import GObject from 'gi://GObject?version=2.0';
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
import { mark } from './startup.js';
import { clock } from './clock.js';
import { _, fmt } from './i18n.js';

const SOLID_SCRIM_DARK = [0.03, 0.045, 0.08, 0.78];
const SOLID_SCRIM_LIGHT = [0.97, 0.975, 0.995, 0.80];

export const MainWindow = GObject.registerClass({ gTypeName: 'WMainWindow' },
class MainWindow extends Adw.ApplicationWindow {
    #bus;
    #sidebar;
    #contentStack;
    #navPage;
    #emptyNavPage;
    #split;
    #windowSky;
    #pages = new Map();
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

    constructor(app) {
        super({ application: app, default_width: 1040, default_height: 740 });
        this.#bus = app.bus;

        this.#contentStack = new Gtk.Stack({ vhomogeneous: false });
        this.#navPage = new Adw.NavigationPage({
            title: _('WeatherGlass'),
            child: this.#contentStack,
        });

        const emptyBox = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 12,
            valign: Gtk.Align.CENTER,
            halign: Gtk.Align.CENTER,
        });
        emptyBox.append(makeWeatherIcon(84, () => ({ scene: 'partly' }),
            () => uiMotionEnabled(this.#bus)));
        emptyBox.append(new Gtk.Label({
            label: _('No cities yet.\nAdd a city or region to see its forecast here.'),
            justify: Gtk.Justification.CENTER,
            css_classes: ['dim-label'],
        }));
        const emptyAdd = new Gtk.Button({
            label: _('Add a City'),
            halign: Gtk.Align.CENTER,
            action_name: 'win.add-city',
        });
        emptyAdd.add_css_class('suggested-action');
        emptyBox.append(emptyAdd);
        this.#emptyNavPage = new Adw.NavigationPage({
            title: _('WeatherGlass'),
            child: emptyBox,
        });

        this.#sidebar = new SidebarView(this.#bus, { menuModel: this.#buildAppMenu() });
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
        });
        this.#split.add_css_class('sky-split');

        // One sky behind the WHOLE window: the split view floats over it,
        // with the sidebar darkened by its tinted-glass shell in CSS.
        this.#windowSky = makeSkyBackdrop(
            () => this.#activeSkyView(),
            () => skyMotionEnabled(this.#bus));

        const rootOverlay = new Gtk.Overlay();
        rootOverlay.set_child(this.#windowSky);
        rootOverlay.add_overlay(this.#split);
        rootOverlay.set_measure_overlay(this.#split, true);

        const closeButton = new Gtk.Button({
            iconName: 'window-close-symbolic',
            valign: Gtk.Align.START,
            halign: Gtk.Align.END,
            marginTop: 7,
            marginEnd: 7,
            tooltip_text: _('Close (Ctrl+W)'),
            cssClasses: ['win-close'],
            action_name: 'win.close',
        });
        rootOverlay.add_overlay(closeButton);
        this.set_content(rootOverlay);

        this.#registerActions();
        this.#applyWindowSkyMode();
        this.#hookBus();
        this.#hookStartupMarks();
        this.sync();
    }

    #activeCityId() {
        const cities = this.#bus.config.cities;
        return cities.some(c => c.id === this.#bus.config.activeCityId)
            ? this.#bus.config.activeCityId : (cities[0]?.id ?? '');
    }

    #activeSkyView() {
        const activeId = this.#activeCityId();
        const view = this.#pages.get(activeId)?.skyView()
            ?? { scene: 'partly', night: false, phase: 0.62, glow: 0, solar: null };
        const cfg = this.#bus.config;
        const dark = Adw.StyleManager.get_default().dark;
        const scrim = cfg.backdropStyle === 'solid'
            ? (dark ? SOLID_SCRIM_DARK : SOLID_SCRIM_LIGHT)
            : null;
        return {
            ...view,
            scrim,
            floor: Boolean(cfg.skyFloor),
            floorScene: cfg.skyFloorScene,
        };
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
        if (on) this.#invalidateWindowSky();
    }

    #invalidateWindowSky() {
        if (this.#bus.config.backdropStyle !== 'accent')
            this.#windowSky?.invalidateState?.();
    }

    #buildAppMenu() {
        const menu = new Gio.Menu();
        const cities = new Gio.Menu();
        cities.append(_('Organize Cities'), 'win.organize');
        menu.append_section(null, cities);

        const units = new Gio.Menu();
        units.append(_('Metric (°C · km/h)'), 'win.units::metric');
        units.append(_('Imperial (°F · mph)'), 'win.units::imperial');
        menu.append_submenu(_('Units'), units);

        const refresh = new Gio.Menu();
        for (const m of this.#bus.config.refreshChoices)
            refresh.append(fmt(_('{n} min'), { n: m }), `win.interval::${m}`);
        menu.append_submenu(_('Refresh every'), refresh);

        const misc = new Gio.Menu();
        misc.append(_('Sky Background'), 'win.sky');
        misc.append(_('Animated Icons'), 'win.animate');
        misc.append(_('Preferences…'), 'win.preferences');
        misc.append(_('Keyboard Shortcuts'), 'win.shortcuts');
        misc.append(_('About WeatherGlass'), 'win.about');
        menu.append_section(null, misc);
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
            const city = cfg.cities[idx];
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
            if (this.#split.collapsed)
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
            () => this.#bus.forecasts.kick(this.#bus.config.activeCityId, true));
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

    #hookBus() {
        const bus = this.#bus;
        bus.on('config-changed', kind => {
            this.#syncActionStates(kind);
            if (kind === 'active-city' || kind === 'units') this.sync();
            if (kind === 'backdropStyle' || kind === 'animateSky' || kind === 'animateIcons'
                || kind === 'skyFloor' || kind === 'skyFloorScene'
                || kind === 'sky' || kind === 'animate')
                this.#applyWindowSkyMode();
            if (kind === 'active-city') this.#invalidateWindowSky();
        });
        bus.on('cities-changed', () => this.sync());
        bus.on('sky-invalidated', id => {
            if (id === bus.config.activeCityId) this.#invalidateWindowSky();
        });
        bus.on('remove-city', id => bus.config.removeCity(id));
        bus.on('move-city', (id, delta) => bus.config.moveCity(id, delta));
        bus.on('move-city-to', (id, to) => bus.config.moveCityTo(id, to));
        bus.on('request-refresh', id => bus.forecasts.kick(id, true));

        Adw.StyleManager.get_default().connect('notify::dark', sm => {
            for (const page of this.#pages.values())
                page.dark = sm.dark;
            this.#invalidateWindowSky();
        });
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
            if (!this.#windowMappedMarked) {
                this.#windowMappedMarked = true;
                mark('window-mapped');
            }
            attachFrameClock();
        });
        this.connect('unmap', () => detachFrameClock());
    }

    offerAddCity() {
        const dlg = new AddCityDialog(loc => this.#bus.config.addCity(loc));
        dlg.present(this);
    }

    sync() {
        const bus = this.#bus;
        const cities = bus.config.cities;

        this.#sidebar.sync();

        for (const city of cities) {
            if (!this.#pages.has(city.id)) {
                const page = new CityPage(bus, city);
                page.dark = Adw.StyleManager.get_default().dark;
                this.#contentStack.add_named(page, city.id);
                this.#pages.set(city.id, page);
            }
        }
        for (const [id, pg] of [...this.#pages]) {
            if (cities.some(c => c.id === id)) continue;
            pg.dispose?.();
            this.#contentStack.remove(pg);
            this.#pages.delete(id);
        }

        if (!cities.length) {
            this.#split.set_content(this.#emptyNavPage);
            this.#sidebar.selectCity(null);
            return;
        }
        this.#split.set_content(this.#navPage);
        const activeId = this.#activeCityId();
        this.#contentStack.set_visible_child_name(activeId);
        this.#invalidateWindowSky();
        this.#sidebar.selectCity(activeId);

        const city = cities.find(c => c.id === activeId);
        if (city) {
            this.#navPage.title = city.name;
            this.title = fmt(_('{city} — WeatherGlass'), { city: city.name });
        }
    }
});
