/* weatherglass -- GNOME Shell extension entry point. */

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import { Extension, gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';

import { WeatherIcon, WarningIcon } from './animation.js';
import { ForecastPanel } from './menu.js';
import { WeatherClient, deriveScene, fmtTemp, alertsWithinHours,
         ensureDesktopEntry, removeDesktopEntry } from './weather.js';
import { aqiCoordBucket } from './aqi.js';
import { AqiClient } from './aqi-client.js';
import { AqiSecretStore } from './aqi-secret.js';
import { moonPhase } from './moon.js';
import { resolveIsDark, resolveShellDark } from './theme.js';

/* Adwaita accent swatches (org.gnome.desktop.interface accent-color) */
const ACCENTS = {
    blue: [0.208, 0.518, 0.894],   // #3584e4
    teal: [0.129, 0.565, 0.655],   // #2190a7
    green: [0.227, 0.580, 0.290],   // #3a944a
    yellow: [0.784, 0.533, 0.000],   // #c88800
    orange: [0.929, 0.357, 0.000],   // #ed5b00
    red: [0.878, 0.106, 0.141],   // #e01b24
    pink: [0.835, 0.380, 0.600],   // #d56199
    purple: [0.569, 0.255, 0.675],   // #9141ac
    slate: [0.435, 0.514, 0.588],   // #6f8396
    lavender: [0.388, 0.271, 0.812],   // #6345cf
    violet: [0.486, 0.306, 0.635],   // #7c4ea2
    sage: [0.396, 0.569, 0.380],
    rose: [0.925, 0.420, 0.506],
};
const FALLBACK_ACCENT = ACCENTS.blue;

function hexRgb(hexString) {
    const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(hexString);
    if (!match)
        return null;
    let hex = match[1];
    if (hex.length === 3)
        hex = hex.split('').map(char => char + char).join('');
    return [0, 2, 4].map(idx => parseInt(hex.slice(idx, idx + 2), 16) / 255);
}

const PANEL_ICON_SIZE = 20;

/**
 * Tracks desktop-wide dark mode, accent colour, and clock preferences
 * from org.gnome.desktop.interface.
 */
class SystemThemeWatcher {
    constructor(onChange) {
        this._onChange = onChange;
        this._iface = null;
        this._changedId = 0;
        this._dark = true;
        this._shellDark = true;
        this._accent = FALLBACK_ACCENT;

        try {
            this._iface = new Gio.Settings({ schema_id: 'org.gnome.desktop.interface' });
            this._dark = this._readIsDark();
            this._shellDark = this._readShellDark();
            this._accent = this._readAccentColor();
            this._changedId = this._iface.connect('changed', (settings, key) => {
                if (key === 'color-scheme' || key === 'gtk-application-prefer-dark-theme') {
                    this._dark = this._readIsDark();
                    this._shellDark = this._readShellDark();
                    if (this._onChange)
                        this._onChange({ type: 'dark', isDark: this._dark });
                } else if (key === 'accent-color') {
                    this._accent = this._readAccentColor();
                    if (this._onChange)
                        this._onChange({ type: 'accent', accent: this._accent });
                } else if (key === 'clock-format') {
                    if (this._onChange)
                        this._onChange({ type: 'clock' });
                }
            });
        } catch {
            this._iface = null;
        }
    }

    get isDark() {
        return this._iface ? this._readIsDark() : this._dark;
    }

    get shellDark() {
        return this._iface ? this._readShellDark() : this._shellDark;
    }

    get accentColor() {
        return this._iface ? this._readAccentColor() : this._accent;
    }

    _readIsDark() {
        if (!this._iface)
            return this._dark;
        const scheme = this._iface.get_string('color-scheme');
        // schemas 50 removed the legacy key and get_* on an absent key
        // throws: ask the schema first, pass null for "no such key"
        const legacyDark = this._iface.settings_schema
            .has_key('gtk-application-prefer-dark-theme')
            ? this._iface.get_boolean('gtk-application-prefer-dark-theme') : null;
        return resolveIsDark(scheme, legacyDark);
    }

    _readShellDark() {
        if (!this._iface)
            return this._shellDark;
        const shell = resolveShellDark(this._iface.get_string('color-scheme'),
            Main.sessionMode.colorScheme);
        return shell === null ? this._readIsDark() : shell;
    }

    _readAccentColor() {
        if (!this._iface)
            return this._accent;
        const rawAccentName = (this._iface.get_string('accent-color') ?? '').trim().toLowerCase();
        return ACCENTS[rawAccentName] ?? hexRgb(rawAccentName) ?? FALLBACK_ACCENT;
    }

    resolveHour24(modePreference) {
        if (modePreference === '24h')
            return true;
        if (modePreference === '12h')
            return false;
        if (this._iface) {
            const format = this._iface.get_string('clock-format');
            if (format)
                return format.includes('24');
        }
        try {
            return new Intl.DateTimeFormat(undefined, { hour: 'numeric' })
                .resolvedOptions().hour12 === false;
        } catch {
            return false;
        }
    }

    destroy() {
        if (this._changedId && this._iface) {
            this._iface.disconnect(this._changedId);
            this._changedId = 0;
        }
        this._iface = null;
        this._onChange = null;
    }
}

/**
 * Coordinates background weather fetches, debounce delays, periodic refresh
 * timers, and retry backoffs without touching UI actors.
 */
class WeatherCoordinator {
    constructor(settings) {
        this._settings = settings;
        this._client = new WeatherClient(
            this._settings.get_string('provider'),
            this._settings.get_string('om-model')
        );
        this._aqi = new AqiClient();
        this._secrets = new AqiSecretStore();

        this._refreshTimerId = 0;
        this._locationTimerId = 0;
        this._lastFetch = 0;
        this._data = null;
        this._busy = false;
        this._refetchPending = false;
        this._aqiForce = false;
        this._lastAqiStatus = null;

        this._onLoading = null;
        this._onData = null;
        this._onError = null;
        this._onAqi = null;
    }

    get data() {
        return this._data;
    }

    onLoading(callback) { this._onLoading = callback; }
    onData(callback) { this._onData = callback; }
    onError(callback) { this._onError = callback; }
    onAqi(callback) { this._onAqi = callback; }

    requestManualRefresh() {
        this._aqiForce = true;
        this.fetch(true);
    }

    refreshAqi() {
        this._aqi.invalidate();
        if (this._data)
            this._resolveAqi(this._data.latitude, this._data.longitude);
    }

    async _resolveAqi(latitude, longitude) {
        if (!this._onAqi)
            return;
        const providerId = this._settings.get_string('aqi-provider');
        const force = this._aqiForce;
        this._aqiForce = false;

        const result = await this._aqi.resolve({
            providerId,
            latitude,
            longitude,
            force,
            getKey: id => this._secrets.lookup(id),
        });
        if (result.status === 'superseded' || !this._onAqi)
            return;
        if (this._data &&
            aqiCoordBucket(this._data.latitude, this._data.longitude) !== aqiCoordBucket(latitude, longitude))
            return;
        if (result.status !== this._lastAqiStatus) {
            this._lastAqiStatus = result.status;
            log(`Weatherglass: air quality ${result.status}`);
        }
        this._onAqi(result);
    }

    setProvider(providerId) {
        this._client.providerId = providerId;
        this.fetch(true);
    }

    setModel(model) {
        this._client.model = model;
        this.fetch(true);
    }

    isStale() {
        const intervalSec = this._settings.get_int('refresh-minutes') * 60;
        const nowSec = GLib.get_monotonic_time() / 1000000;
        return this._lastFetch === 0 || (nowSec - this._lastFetch) > intervalSec;
    }

    async fetch(force = false) {
        if (this._busy) {
            if (force)
                this._refetchPending = true;
            return;
        }
        this._busy = true;
        if (this._onLoading)
            this._onLoading();

        try {
            const isAutoLocation = this._settings.get_boolean('auto-location');
            const data = await this._client.fetch({
                auto: isAutoLocation,
                latitude: this._settings.get_double('location-latitude'),
                longitude: this._settings.get_double('location-longitude'),
                countryCode: this._settings.get_string('location-country-code'),
                placeName: this._settings.get_string('location-name'),
            });
            this._data = data;
            this._lastFetch = GLib.get_monotonic_time() / 1000000;
            if (this._onData)
                this._onData(data, isAutoLocation);
            this._resolveAqi(data.latitude, data.longitude);
        } catch (err) {
            logError(err, 'Weatherglass');
            if (this._onError)
                this._onError(err);
            this.scheduleRetry();
        } finally {
            this._busy = false;
            if (this._refetchPending) {
                this._refetchPending = false;
                this.fetch(true);
            }
        }
    }

    scheduleRetry() {
        if (this._refreshTimerId) {
            GLib.source_remove(this._refreshTimerId);
            this._refreshTimerId = 0;
        }
        this._refreshTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 60, () => {
            this._refreshTimerId = 0;
            this.fetch(true);
            return GLib.SOURCE_REMOVE;
        });
    }

    restartTimer() {
        if (this._refreshTimerId) {
            GLib.source_remove(this._refreshTimerId);
            this._refreshTimerId = 0;
        }
        const refreshMinutes = this._settings.get_int('refresh-minutes');
        this._refreshTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, refreshMinutes * 60, () => {
            this._refreshTimerId = 0;
            this.fetch(true);
            return GLib.SOURCE_REMOVE;
        });
    }

    scheduleLocationFetch() {
        if (this._locationTimerId)
            return;
        this._locationTimerId = GLib.timeout_add(GLib.PRIORITY_LOW, 250, () => {
            this._locationTimerId = 0;
            this.fetch(true);
            return GLib.SOURCE_REMOVE;
        });
    }

    destroy() {
        if (this._refreshTimerId) {
            GLib.source_remove(this._refreshTimerId);
            this._refreshTimerId = 0;
        }
        if (this._locationTimerId) {
            GLib.source_remove(this._locationTimerId);
            this._locationTimerId = 0;
        }
        this._client.destroy();
        this._aqi.destroy();
        this._secrets.cancel();
        this._onLoading = null;
        this._onData = null;
        this._onError = null;
        this._onAqi = null;
    }
}

/**
 * Shell top-panel indicator button with weather icon and dropdown forecast menu.
 */
const WeatherIndicator = GObject.registerClass(
    class WeatherIndicator extends PanelMenu.Button {
        _init(extension) {
            super._init(0.5, _('Weatherglass'), false);

            this._ext = extension;
            this._settings = extension.getSettings();
            this._previewTimeoutId = 0;

            this._themeWatcher = new SystemThemeWatcher(event => {
                if (event.type === 'dark') {
                    this._panel.setDark(this._themeWatcher.isDark);
                    this._panel.setShellDark(this._themeWatcher.shellDark);
                }
                else if (event.type === 'accent')
                    this._panel.setAccent(this._themeWatcher.accentColor);
                else if (event.type === 'clock')
                    this._panel.setHourFormat(this._resolveHour24());
            });

            this._coordinator = new WeatherCoordinator(this._settings);
            this._coordinator.onLoading(() => {
                this._icon.setScene('loading');
                if (!this._coordinator.data)
                    this._panel.showPlaceholder(_('Fetching weather…'));
            });
            this._coordinator.onData((data, isAutoLocation) => {
                this._panel.setPlaceName(
                    (isAutoLocation && data.detectedName) || this._placeName());
                this._update(data);
            });
            this._coordinator.onError(err => {
                this._icon.setScene('error');
                if (!this._coordinator.data) {
                    this._alertIcon.visible = false;
                    this._icon.remove_style_class_name('aw-panel-icon-offset');
                    this._temperatureLabel.set_text('');
                    this._panel.setError(`Weather unavailable: ${err.message}`);
                }
            });
            this._coordinator.onAqi(({ status, aqi }) => {
                if (status === 'off')
                    this._panel.clearAqi();
                else
                    this._panel.setAqi(aqi, { defer: this.menu.isOpen });
            });

            const panelButtonBox = new St.BoxLayout({
                style_class: 'aw-panel-box',
                y_align: Clutter.ActorAlign.CENTER,
            });
            const iconStack = new St.Widget({
                layout_manager: new Clutter.BinLayout(),
                y_align: Clutter.ActorAlign.CENTER,
            });
            this._icon = new WeatherIcon({
                size: PANEL_ICON_SIZE,
                animate: this._settings.get_boolean('animate'),
            });
            this._alertIcon = new WarningIcon({
                size: PANEL_ICON_SIZE / 2,
                shadow: true,
                style_class: 'aw-panel-alert',
                x_expand: true,
                y_expand: true,
                x_align: Clutter.ActorAlign.START,
                y_align: Clutter.ActorAlign.START,
                visible: false,
            });
            iconStack.add_child(this._icon);
            iconStack.add_child(this._alertIcon);
            this._temperatureLabel = new St.Label({
                text: '', style_class: 'aw-temp',
                y_align: Clutter.ActorAlign.CENTER,
            });
            panelButtonBox.add_child(iconStack);
            panelButtonBox.add_child(this._temperatureLabel);
            this._icon.visible = this._settings.get_boolean('show-icon');
            this.add_child(panelButtonBox);

            this._panel = new ForecastPanel({ animate: this._settings.get_boolean('animate-menu') });
            this._panel.onRefresh(() => this._coordinator.requestManualRefresh());
            this._panel.onSettings(() => this._ext.openPreferences());
            this._panel.onSky((scene, night, temp) => {
                this._settings.set_string('live-scene', scene);
                this._settings.set_boolean('live-night', night);
                if (Number.isFinite(temp))
                    this._settings.set_double('live-temp', temp);
            });

            this._syncPanelLook();

            const section = new PopupMenu.PopupMenuSection();
            section.actor.add_child(this._panel.actor);
            this.menu.addMenuItem(section);
            this.menu.actor.add_style_class_name('aw-menu');

            for (let ancestor = this._panel.actor; ancestor; ancestor = ancestor.get_parent()) {
                ancestor.set_style('padding: 0px; margin: 0px; border-width: 0px;');
                if (ancestor === this.menu.actor)
                    break;
            }

            this._panel.setPlaceName(this._placeName());

            this._menuOpenChangedId = this.menu.connect('open-state-changed', (menu, open) => {
                this._panel.flushAqi();
                if (open && this._coordinator.isStale())
                    this._coordinator.fetch(false);
            });

            this._settingsChangedId = this._settings.connect('changed', (settings, key) =>
                this._onSetting(key));

            if (this._settings.get_boolean('auto-location'))
                ensureDesktopEntry();

            this._coordinator.fetch(true);
            this._coordinator.restartTimer();
        }

        _placeName() {
            if (this._settings.get_boolean('auto-location'))
                return _('My location');
            return this._settings.get_string('location-name') || _('Custom location');
        }

        _resolveHour24() {
            return this._themeWatcher.resolveHour24(this._settings.get_string('hour-format'));
        }

        _syncPanelLook() {
            this._panel.setDark(this._themeWatcher.isDark);
            this._panel.setShellDark(this._themeWatcher.shellDark);
            this._panel.setAccent(this._themeWatcher.accentColor);
            this._panel.setHourFormat(this._resolveHour24());
            this._panel.setTextEmph(this._settings.get_string('text-emphasis'));
            this._panel.setAnimate(this._settings.get_boolean('animate-menu'));
            this._panel.setStyle(this._settings.get_string('menu-style'));
            this._panel.setFloor(this._settings.get_boolean('sky-floor'));
            this._panel.setFloorScene(this._settings.get_string('sky-floor-scene'));
            this._panel.setHourlyView(this._settings.get_string('hourly-view'));
            this._panel.setConditions(this._settings.get_string('condition-strip'));
            this._panel.setCondPos(this._settings.get_string('condition-pos'));
            this._panel.setEmboss(this._settings.get_boolean('text-emboss'));
        }

        _windy(data) {
            const threshold = this._settings.get_int('windy-threshold');
            if (threshold === 0)
                return false;
            return data.current.wind >= threshold;
        }

        _update(data = this._coordinator.data) {
            if (!data)
                return;

            const units = this._settings.get_string('units');
            const { current, daily } = data;
            const effective = deriveScene(current);
            const { scene } = effective;
            const windy = this._windy(data);

            const panelScene = windy && ['sun', 'moon', 'partly', 'cloud', 'fog'].includes(scene)
                ? 'wind' : scene;
            const phase = moonPhase().phase;
            this._icon.setScene(panelScene, {
                windy: windy && panelScene !== 'wind',
                night: !current.isDay,
                intensity: current.intensity,
                windKmh: current.wind,
                phase,
                variant: effective.variant ?? null,
            });

            const nearAlerts = alertsWithinHours(data.alerts, current.timeIso, 24);
            if (nearAlerts.length > 0) {
                const topLevel = Math.max(0, ...nearAlerts.map(a => a.level ?? 0));
                this._alertIcon.setLevel(topLevel);
                this._alertIcon.visible = true;
                if (this._icon.visible)
                    this._icon.add_style_class_name('aw-panel-icon-offset');
                else
                    this._icon.remove_style_class_name('aw-panel-icon-offset');
            } else {
                this._alertIcon.visible = false;
                this._icon.remove_style_class_name('aw-panel-icon-offset');
            }

            this._temperatureLabel.set_text(
                this._settings.get_boolean('show-temperature')
                    ? fmtTemp(current.temp, units) : '');

            this._panel.render({
                current,
                daily,
                alerts: data.alerts ?? [],
                hourly: data.hourly,
                currentIso: current.timeIso,
                units,
                windy,
                effective: { ...effective, scene: panelScene },
                windKmh: current.wind,
                dark: this._themeWatcher.isDark,
                shellDark: this._themeWatcher.shellDark,
                phase,
                latitude: data.latitude,
                longitude: data.longitude,
                updated: GLib.DateTime.new_now_local(),
            });
        }

        _onSetting(key) {
            switch (key) {
                case 'auto-location':
                    if (this._settings.get_boolean('auto-location'))
                        ensureDesktopEntry();
                    else
                        removeDesktopEntry();
                    this._panel.setPlaceName(this._placeName());
                    this._coordinator.scheduleLocationFetch();
                    break;
                case 'location-latitude':
                case 'location-longitude':
                case 'location-name':
                case 'location-country-code':
                case 'units':
                    this._panel.setPlaceName(this._placeName());
                    this._coordinator.scheduleLocationFetch();
                    break;
                case 'refresh-minutes':
                    this._coordinator.restartTimer();
                    break;
                case 'animate':
                    this._icon.setAnimate(this._settings.get_boolean('animate'));
                    break;
                case 'animate-menu':
                    this._panel.setAnimate(this._settings.get_boolean('animate-menu'));
                    break;
                case 'show-icon':
                    this._icon.visible = this._settings.get_boolean('show-icon');
                    if (this._icon.visible && this._alertIcon.visible)
                        this._icon.add_style_class_name('aw-panel-icon-offset');
                    else
                        this._icon.remove_style_class_name('aw-panel-icon-offset');
                    break;
                case 'show-temperature':
                case 'windy-threshold':
                    if (this._coordinator.data)
                        this._update();
                    break;
                case 'provider':
                    this._coordinator.setProvider(this._settings.get_string('provider'));
                    break;
                case 'om-model':
                    this._coordinator.setModel(this._settings.get_string('om-model'));
                    break;
                case 'aqi-provider':
                case 'aqi-credentials-rev':
                    this._coordinator.refreshAqi();
                    break;
                case 'menu-style':
                    this._panel.setStyle(this._settings.get_string('menu-style'));
                    break;
                case 'sky-floor':
                    this._panel.setFloor(this._settings.get_boolean('sky-floor'));
                    break;
                case 'sky-floor-scene':
                    this._panel.setFloorScene(this._settings.get_string('sky-floor-scene'));
                    break;
                case 'hourly-view':
                    this._panel.setHourlyView(this._settings.get_string('hourly-view'));
                    break;
                case 'condition-strip':
                    this._panel.setConditions(this._settings.get_string('condition-strip'));
                    break;
                case 'condition-pos':
                    this._panel.setCondPos(this._settings.get_string('condition-pos'));
                    break;
                case 'text-emboss':
                    this._panel.setEmboss(this._settings.get_boolean('text-emboss'));
                    break;
                case 'hour-format':
                    this._panel.setHourFormat(this._resolveHour24());
                    break;
                case 'text-emphasis':
                    this._panel.setTextEmph(this._settings.get_string('text-emphasis'));
                    break;
                case 'preview-scene':
                    this._previewScene();
                    break;
            }
        }

        _previewScene() {
            const scene = this._settings.get_string('preview-scene');
            if (!scene)
                return;
            this._icon.setScene(scene, {
                windy: ['sun', 'moon', 'partly', 'cloud', 'fog', 'wind'].includes(scene),
                night: scene === 'moon',
                intensity: 7,
                windKmh: 34,
            });
            if (this._previewTimeoutId) {
                GLib.source_remove(this._previewTimeoutId);
                this._previewTimeoutId = 0;
            }
            this._previewTimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 12, () => {
                this._previewTimeoutId = 0;
                this._settings.set_string('preview-scene', '');
                if (this._coordinator.data)
                    this._update();
                else
                    this._icon.setScene('loading');
                return GLib.SOURCE_REMOVE;
            });
        }

        destroy() {
            if (this._settings.get_boolean('auto-location'))
                removeDesktopEntry();
            if (this._previewTimeoutId) {
                GLib.source_remove(this._previewTimeoutId);
                this._previewTimeoutId = 0;
            }
            if (this._settingsChangedId) {
                this._settings.disconnect(this._settingsChangedId);
                this._settingsChangedId = 0;
            }
            if (this._menuOpenChangedId) {
                this.menu.disconnect(this._menuOpenChangedId);
                this._menuOpenChangedId = 0;
            }
            this._coordinator.destroy();
            this._coordinator = null;
            this._themeWatcher.destroy();
            this._themeWatcher = null;
            this._panel.destroy();
            this._panel = null;
            super.destroy();
        }
    });

export default class AnimatedWeatherExtension extends Extension {
    enable() {
        console.log(`Weatherglass enabled from ${this.dir.get_path()}`);
        this._indicator = new WeatherIndicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
        this._sheet = this.dir.get_child('stylesheet.css');
        St.ThemeContext.get_for_stage(global.stage)
            .get_theme().load_stylesheet(this._sheet);
    }

    disable() {
        // enable() assigns both unconditionally and is paired by the
        // extension system, so a running disable() always sees them set;
        // nulling is the disabled state, the next enable() resets it
        St.ThemeContext.get_for_stage(global.stage)
            .get_theme().unload_stylesheet(this._sheet);
        this._sheet = null;
        this._indicator.destroy();
        this._indicator = null;
    }
}
