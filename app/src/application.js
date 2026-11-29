// application.js — Adw.Application: single instance, startup wiring in the
// binding order of design-doc.md §2.3, desktop environment tracking,
// animation sync, and clean shutdown flush.

import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import Gdk from 'gi://Gdk?version=4.0';
import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import Adw from 'gi://Adw?version=1';
import { initI18n, _ } from './i18n.js';
import { Bus, logw } from './bus.js';
import { clock } from './clock.js';
import { setStartupBus } from './startup.js';
import { Config } from './store.js';
import { CacheStore } from './cache.js';
import { LocationService } from './location.js';
import { Forecasts } from './coordinator.js';
import { syncAnimations } from './glyph.js';
import { applyAccels } from './shortcuts.js';
import { brandTexture } from './weather.js';
import { MainWindow } from './window.js';

export const APP_ID = 'dev.vijaybala.weatherglassapp';

function datadir() {
    const fromEnv = GLib.getenv('WEATHERGLASS_DATADIR');
    if (fromEnv) return Gio.File.new_for_path(fromEnv);
    // src/application.js -> ../data
    const here = Gio.File.new_for_uri(import.meta.url).get_parent();
    return here.get_parent().get_child('data');
}

export const WeatherGlassApp = GObject.registerClass({ gTypeName: 'WeatherGlassApp' },
class WeatherGlassApp extends Adw.Application {
    bus;
    #window = null;
    #interfaceSettings = null;
    #interfaceHandlers = [];
    #gtkSettings = null;
    #gtkAnimHandler = 0;
    #cssProvider = null;

    constructor() {
        super({
            application_id: APP_ID,
            flags: Gio.ApplicationFlags.DEFAULT_FLAGS,
        });
        this.set_option_context_summary(
            _('WeatherGlass — multi-city weather for GNOME.'));
    }

    vfunc_startup() {
        super.vfunc_startup();

        // Binding startup order (design-doc.md §2.3):
        // 1. initI18n
        initI18n();

        // 2. Bus
        this.bus = new Bus();
        setStartupBus(this.bus);

        // 3. Config
        this.bus.config = new Config(this.bus, { now: () => clock.now() });

        // 4. CacheStore.load
        this.bus.cache = new CacheStore();
        this.bus.cache.load();

        // 5. LocationService + synchronous cache hydration (before forecasts & window)
        this.bus.location = new LocationService(this.bus);
        this.bus.location.hydrateFromCache();

        // 6. Forecasts + hydrateFromCache (before window construction)
        this.bus.forecasts = new Forecasts(this.bus);
        this.bus.forecasts.hydrateFromCache();

        // 7. CSS
        const css = datadir().get_child('style.css');
        this.#cssProvider = new Gtk.CssProvider();
        this.#cssProvider.load_from_path(css.get_path());
        const display = Gdk.Display.get_default();
        if (display) {
            Gtk.StyleContext.add_provider_for_display(
                display,
                this.#cssProvider,
                Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
        }

        // 8. Desktop settings -> bus.env + env-changed / locale-props
        this.#setupDesktopEnv();

        // Reactive wiring on config & env changes
        this.bus.on('config-changed', kind => {
            if (kind === 'refreshMinutes' || kind === 'refresh')
                this.bus.forecasts.startPeriodic();
            if (kind === 'hourFormat')
                this.#updateEnv(true);
            if (kind === 'animateIcons' || kind === 'animateSky'
                || kind === 'backdropStyle' || kind === 'animate' || kind === 'sky')
                syncAnimations();
        });
        this.bus.on('env-changed', () => {
            syncAnimations();
        });
        this.bus.on('cities-changed', ({ added }) => {
            if (added) this.bus.forecasts.kick(added, true);
        });

        // 9. app.quit + applyAccels
        const quitAct = new Gio.SimpleAction({ name: 'quit' });
        quitAct.connect('activate', () => this.quit());
        this.add_action(quitAct);
        applyAccels(this);

        // 10-13. MainWindow, location.start, kick, startPeriodic
        this._startUi();
    }

    _startUi() {
        this.#window = new MainWindow(this);
        this.window = this.#window; // public handle for debugging/tests
        const tex = brandTexture(128);
        if (tex) {
            try {
                this.#window.set_icon_list([tex]);
            } catch (e) {
                logw(`window icon unavailable (${e.message})`);
            }
        }
        this.#window.present();

        this.bus.location.start();
        this.bus.forecasts.kick(this.bus.config.activeCityId);
        this.bus.forecasts.startPeriodic();
    }

    vfunc_activate() {
        if (this.#window)
            this.#window.present();
        else
            this._startUi();
    }

    vfunc_shutdown() {
        for (const id of this.#interfaceHandlers.splice(0))
            this.#interfaceSettings?.disconnect(id);
        this.#interfaceSettings = null;
        if (this.#gtkSettings && this.#gtkAnimHandler) {
            this.#gtkSettings.disconnect(this.#gtkAnimHandler);
            this.#gtkAnimHandler = 0;
        }
        this.#gtkSettings = null;

        this.bus?.forecasts?.stopPeriodic?.();
        this.bus?.location?.stop?.();
        this.bus?.undo?.commit?.();
        this.bus?.cache?.flushSync?.();
        this.bus?.config?.flushSync?.();
        setStartupBus(null);
        super.vfunc_shutdown();
    }

    #setupDesktopEnv() {
        try {
            this.#interfaceSettings = new Gio.Settings({
                schema_id: 'org.gnome.desktop.interface',
            });
            const schema = this.#interfaceSettings.settings_schema;
            this.#interfaceHandlers.push(
                this.#interfaceSettings.connect('changed::clock-format', () =>
                    this.#updateEnv(true)),
                this.#interfaceSettings.connect('changed::font-name', () =>
                    this.#updateEnv(true)),
            );
            if (schema?.has_key('enable-animations')) {
                this.#interfaceHandlers.push(
                    this.#interfaceSettings.connect('changed::enable-animations', () =>
                        this.#updateEnv(true)),
                );
            }
        } catch (e) {
            logw(`interface settings unavailable (${e.message}); using defaults`);
            this.#interfaceSettings = null;
        }

        try {
            this.#gtkSettings = Gtk.Settings.get_default();
            if (this.#gtkSettings) {
                this.#gtkAnimHandler = this.#gtkSettings.connect(
                    'notify::gtk-enable-animations', () => this.#updateEnv(true));
            }
        } catch {
            this.#gtkSettings = null;
        }

        this.#updateEnv(false);
    }

    #readEnv() {
        let systemH12 = false;
        let fontName = '';
        let ifaceAnim = true;

        if (this.#interfaceSettings) {
            try {
                systemH12 = this.#interfaceSettings.get_string('clock-format') === '12h';
            } catch { /* fallback 24h */ }
            try {
                fontName = this.#interfaceSettings.get_string('font-name') || '';
            } catch { /* fallback empty */ }
            try {
                if (this.#interfaceSettings.settings_schema?.has_key('enable-animations'))
                    ifaceAnim = this.#interfaceSettings.get_boolean('enable-animations') !== false;
            } catch { /* fallback true */ }
        }

        const gtkAnim = this.#gtkSettings
            ? this.#gtkSettings.gtk_enable_animations !== false
            : true;
        const hourFormat = this.bus.config?.hourFormat ?? 'auto';
        const h12 = hourFormat === '12h'
            ? true
            : (hourFormat === '24h' ? false : systemH12);

        return {
            h12,
            fontName,
            systemAnimations: Boolean(gtkAnim && ifaceAnim),
        };
    }

    #updateEnv(emit) {
        const next = this.#readEnv();
        const prev = this.bus.env;
        const changed = !prev
            || prev.h12 !== next.h12
            || prev.fontName !== next.fontName
            || prev.systemAnimations !== next.systemAnimations;
        const h12Changed = !prev || prev.h12 !== next.h12;

        this.bus.env = next;
        this.bus.locale = { h12: next.h12 };

        if (emit && changed) {
            this.bus.emit('env-changed', { ...next });
            if (h12Changed)
                this.bus.emit('locale-props', { h12: next.h12 });
        }
    }
});
