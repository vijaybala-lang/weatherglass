/* prefs.js -- preferences dialog. */

import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Cairo from 'gi://cairo';

import { ExtensionPreferences, gettext as _ } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import { WeatherClient, fmtTemp } from './weather.js';
import { paintWeather, createParticles } from './painter.js';
import { createSky, paintSky } from './sky.js';
import { drawText } from './chart.js';
import { AQI_PROVIDER_IDS, AQI_PROVIDERS } from './aqi.js';
import { AQI_KEY_MASK, aqiPrefsStrings, aqiKeyStatusView } from './aqi-view.js';
import { validateAqiKey } from './aqi-client.js';
import { AqiSecretStore } from './aqi-secret.js';

const UNITS = ['metric', 'imperial'];
const HOURS = ['auto', '12h', '24h'];

const AQI_STATUS_ICON_CLASSES = {
    required: 'dim-label',
    stored: 'success',
    verified: 'success',
    'no-station': 'warning',
    'rate-limited': 'warning',
    network: 'warning',
    invalid: 'error',
    keyring: 'error',
};
const AQI_STATUS_CLASSES = ['dim-label', 'success', 'warning', 'error'];

let interfaceSettings = null;
const systemClockIs24 = () => {
    try {
        interfaceSettings ??= new Gio.Settings({ schema_id: 'org.gnome.desktop.interface' });
        const clockFormat = interfaceSettings.get_string('clock-format');
        return clockFormat ? clockFormat.includes('24') : null;
    } catch {
        return null;
    }
};

const is24HourFor = settings => {
    const mode = settings.get_string('hour-format');
    if (mode === '24h')
        return true;
    if (mode === '12h')
        return false;
    const systemFormat = systemClockIs24();
    if (systemFormat !== null)
        return systemFormat;
    try {
        return new Intl.DateTimeFormat(undefined, { hour: 'numeric' })
            .resolvedOptions().hour12 === false;
    } catch {
        return false;
    }
};

const SKY_STYLES = ['animated', 'solid'];

const LEGEND = [
    ['sun', 'Clear sky'],
    ['moon', 'Clear night'],
    ['partly', 'Partly cloudy'],
    ['cloud', 'Overcast'],
    ['fog', 'Fog'],
    ['wind', 'Windy'],
    ['rain', 'Rain'],
    ['sleet', 'Sleet / freezing rain'],
    ['snow', 'Snow'],
    ['hail', 'Hail'],
    ['storm', 'Thunderstorm'],
];
const LEGEND_PRECIP_INTENSITY = { rain: 6, sleet: 5, snow: 4, hail: 5, storm: 7 };

const CARD_W = 330;
const CARD_H = 477;
const PREVIEW_W = 220;
const PREVIEW_H = 318;

function legendIndexFor(scene, night = false) {
    const key = (scene === 'sun' || scene === 'clear') && night
        ? 'moon'
        : scene === 'clear' ? 'sun' : scene;
    const idx = LEGEND.findIndex(([sceneKey]) => sceneKey === key);
    return idx >= 0 ? idx : 2;
}

const COFFEE_URL = 'https://buymeacoffee.com/vbala';
const PAYPAL_URL = 'https://paypal.me/vijaybaladev';

function openUri(parent, uri) {
    try {
        const launcher = new Gtk.UriLauncher({ uri });
        launcher.launch(parent, null)
            .catch(err => logError(err, 'Weatherglass prefs'));
    } catch (err) {
        try {
            Gio.AppInfo.launch_default_for_uri(uri, null);
        } catch (fallbackErr) {
            logError(fallbackErr, 'Weatherglass prefs');
        }
    }
}

function locationLabel(result) {
    return [result.name, result.admin, result.country].filter(Boolean).join(', ');
}

const ResultRow = GObject.registerClass(class ResultRow extends Adw.ActionRow {
    _init(title, onActivated) {
        super._init({ title, activatable: true });
        // a labelled button says what picking does; the old go-next
        // arrow read as "drill in", not "set this as my location"
        const useButton = new Gtk.Button({
            label: _('Use Location'),
            valign: Gtk.Align.CENTER,
        });
        useButton.connect('clicked', () => onActivated());
        this.add_suffix(useButton);
        this.connect('activated', () => onActivated());
    }
});

function drawBarWallpaper(cr, width, height, topBarHeight) {
    const wallpaperGradient = new Cairo.LinearGradient(0, topBarHeight - 4, 0, height + 6);
    wallpaperGradient.addColorStopRGB(0, 0.40, 0.62, 0.86);
    wallpaperGradient.addColorStopRGB(1, 0.82, 0.89, 0.95);
    cr.setSource(wallpaperGradient);
    cr.rectangle(0, topBarHeight - 4, width, height - topBarHeight + 4);
    cr.fill();
    for (const [centerX, centerY, radius] of [[width * 0.22, height + 2, 26],
                                             [width * 0.58, height + 8, 30],
                                             [width * 0.85, height + 1, 22]]) {
        const bubble = new Cairo.RadialGradient(centerX, centerY, 2, centerX, centerY, radius);
        bubble.addColorStopRGBA(0, 1, 1, 1, 0.65);
        bubble.addColorStopRGBA(1, 1, 1, 1, 0);
        cr.setSource(bubble);
        cr.arc(centerX, centerY, radius, 0, 2 * Math.PI);
        cr.fill();
    }
}

function drawBarWifi(cr, x, centerY, textColor) {
    cr.setSourceRGBA(...textColor);
    cr.newPath();
    cr.setLineWidth(1.4);
    const wifiX = x + 9, wifiY = centerY + 3;
    cr.arc(wifiX, wifiY, 3.4, Math.PI * 1.25, Math.PI * 1.75);
    cr.stroke();
    cr.arc(wifiX, wifiY, 6.4, Math.PI * 1.25, Math.PI * 1.75);
    cr.stroke();
    cr.arc(wifiX, wifiY - 1, 1.3, 0, 2 * Math.PI);
    cr.fill();
}

function drawBarSpeaker(cr, x, centerY, textColor) {
    cr.setSourceRGBA(...textColor);
    cr.moveTo(x + 2.5, centerY - 2.2);
    cr.lineTo(x + 5.2, centerY - 2.2);
    cr.lineTo(x + 8.8, centerY - 5.8);
    cr.lineTo(x + 8.8, centerY + 5.8);
    cr.lineTo(x + 5.2, centerY + 2.2);
    cr.lineTo(x + 2.5, centerY + 2.2);
    cr.closePath();
    cr.fill();
    cr.setLineWidth(1.2);
    cr.arc(x + 6.8, centerY, 4.6, -0.85, 0.85);
    cr.stroke();
}

function drawBarBattery(cr, x, centerY, textColor) {
    cr.setSourceRGBA(...textColor);
    cr.setLineWidth(1.2);
    const batteryWidth = 19, batteryHeight = 10, batteryX = x, batteryY = centerY - batteryHeight / 2;
    const cornerRadius = 2.4;
    cr.newPath();
    cr.arc(batteryX + batteryWidth - cornerRadius, batteryY + cornerRadius, cornerRadius, -Math.PI / 2, 0);
    cr.arc(batteryX + batteryWidth - cornerRadius, batteryY + batteryHeight - cornerRadius, cornerRadius, 0, Math.PI / 2);
    cr.arc(batteryX + cornerRadius, batteryY + batteryHeight - cornerRadius, cornerRadius, Math.PI / 2, Math.PI);
    cr.arc(batteryX + cornerRadius, batteryY + cornerRadius, cornerRadius, Math.PI, 1.5 * Math.PI);
    cr.closePath();
    cr.stroke();
    cr.rectangle(batteryX + batteryWidth + 1.4, centerY - 2, 1.7, 4);
    cr.fill();
    cr.rectangle(batteryX + 2.4, batteryY + 2.4, (batteryWidth - 4.8) * 0.72, batteryHeight - 4.8);
    cr.fill();
    drawText(cr, '72%', batteryX + batteryWidth + 6, centerY,
             { size: 11, rgba: textColor, anchor: 'start', vcenter: centerY });
}

class PreviewController {
    constructor(settings, onTick) {
        this._settings = settings;
        this._onTick = onTick;
        this._scene = null;
        this._tickTimerId = 0;
        this._stopTimeoutId = 0;
        this._lastTickUs = 0;
        this._elapsed = 4.1;
    }

    get scene() {
        return this._scene ?? (this._settings.get_string('live-scene') || 'partly');
    }

    get isNight() {
        return this._scene ? this._scene === 'moon' : this._settings.get_boolean('live-night');
    }

    get temp() {
        if (this._scene)
            return (this._scene === 'snow' || this._scene === 'sleet') ? -4 : 20;
        return this._settings.get_double('live-temp');
    }

    get isPreviewing() {
        return this._scene !== null;
    }

    get elapsed() {
        return this._elapsed;
    }

    _startClock() {
        this._lastTickUs = GLib.get_monotonic_time();
        if (!this._tickTimerId) {
            this._tickTimerId = GLib.timeout_add(GLib.PRIORITY_LOW, 33, () => {
                const nowUs = GLib.get_monotonic_time();
                this._elapsed += Math.max(0, Math.min(0.1, (nowUs - this._lastTickUs) / 1e6));
                this._lastTickUs = nowUs;
                return this._onTick();
            });
        }
        if (this._stopTimeoutId)
            GLib.source_remove(this._stopTimeoutId);
        this._stopTimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 12, () => {
            this._stopTimeoutId = 0;
            if (this._tickTimerId) {
                GLib.source_remove(this._tickTimerId);
                this._tickTimerId = 0;
            }
            this._onTick();
            return GLib.SOURCE_REMOVE;
        });
    }

    start(scene) {
        this._scene = scene;
        this._startClock();
        this._onTick();
    }

    clearOverride() {
        this._scene = null;
    }

    resume() {
        this._startClock();
    }

    stop() {
        if (this._tickTimerId)
            GLib.source_remove(this._tickTimerId);
        if (this._stopTimeoutId)
            GLib.source_remove(this._stopTimeoutId);
        this._tickTimerId = 0;
        this._stopTimeoutId = 0;
    }
}

export default class AnimatedWeatherPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const client = new WeatherClient();
        window.set_default_size(560, 640);

        window.add(this._aboutPage());
        window.add(this._previewPage(settings));
        window.add(this._locationPage(settings, client));
        window.add(this._displayPage(settings));
        window.add(this._dataPage(settings, window));
    }

    _locationPage(settings, client) {
        const page = new Adw.PreferencesPage({
            title: _('Location'),
            icon_name: 'find-location-symbolic',
        });
        const manual = this._buildManualLocationGroup(settings);
        const searchGroups = this._buildSearchLocationGroup(settings, client, selectedResult => {
            manual.setLocation(selectedResult.latitude, selectedResult.longitude, selectedResult.name);
        });

        /* Detection owns the page: while auto-location is on, the
         * search and manual groups cannot express state (choosing any
         * of them flips the switch off), so they stay hidden until the
         * switch yields. Every path that writes a manual position also
         * clears auto-location, which fires notify::active and reveals
         * the groups again -- no second source of visibility truth. */
        const autoGroup = this._buildAutoLocationGroup(settings, auto => {
            for (const g of [...searchGroups, manual.group])
                g.visible = !auto;
        });

        page.add(autoGroup);
        searchGroups.forEach(group => page.add(group));
        page.add(manual.group);
        return page;
    }

    _buildAutoLocationGroup(settings, onToggled) {
        const autoGroup = new Adw.PreferencesGroup({
            title: _('Automatic'),
            description: _('Uses system location when available, otherwise your public IP address'),
        });
        const autoRow = new Adw.SwitchRow({
            title: _('Detect location automatically'),
        });
        settings.bind('auto-location', autoRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        autoRow.connect('notify::active', () => onToggled(autoRow.active));
        onToggled(autoRow.active);   // initial fold matches the saved setting
        autoGroup.add(autoRow);
        return autoGroup;
    }

    _buildSearchLocationGroup(settings, client, onSelect) {
        const searchGroup = new Adw.PreferencesGroup({ title: _('Search a city') });
        const searchEntry = new Adw.EntryRow({
            title: _('City name — press Enter to search'),
        });
        searchGroup.add(searchEntry);

        const resultsGroup = new Adw.PreferencesGroup({
            title: _('Results'),
            visible: false,
        });

        const resultRows = [];
        const clearResults = () => {
            // GTK4 widgets have no destroy method: removing unparents,
            // and the row is reclaimed once unreferenced (splice drops ours)
            for (const row of resultRows.splice(0))
                resultsGroup.remove(row);
            resultsGroup.visible = false;
        };

        const choose = result => {
            settings.set_boolean('auto-location', false);
            settings.set_double('location-latitude', result.latitude);
            settings.set_double('location-longitude', result.longitude);
            settings.set_string('location-name', result.name);
            settings.set_string('location-country-code', result.countryCode ?? '');
            onSelect(result);
            clearResults();
        };

        searchEntry.connect('entry-activated', () => {
            const query = searchEntry.get_text().trim();
            if (query.length < 2)
                return;
            client.geocode(query).then(results => {
                clearResults();
                if (results.length === 0) {
                    const noneRow = new Adw.ActionRow({
                        title: _('No matches'),
                        sensitive: false,
                    });
                    resultRows.push(noneRow);
                    resultsGroup.add(noneRow);
                    resultsGroup.visible = true;
                    return;
                }
                for (const result of results) {
                    const row = new ResultRow(locationLabel(result), () => choose(result));
                    resultRows.push(row);
                    resultsGroup.add(row);
                }
                resultsGroup.visible = true;
            }).catch(err => {
                searchEntry.add_css_class('error');
                logError(err, 'Weatherglass prefs geocode');
            });
        });
        searchEntry.connect('changed', () => searchEntry.remove_css_class('error'));

        return [searchGroup, resultsGroup];
    }

    _buildManualLocationGroup(settings) {
        const manualGroup = new Adw.PreferencesGroup({
            title: _('Manual'),
            description: _('Saved when you press Enter in a field'),
        });

        const latEntry = new Adw.EntryRow({ title: _('Latitude') });
        const lonEntry = new Adw.EntryRow({ title: _('Longitude') });
        const nameEntry = new Adw.EntryRow({ title: _('Display name') });

        latEntry.set_text(settings.get_double('location-latitude').toFixed(4));
        lonEntry.set_text(settings.get_double('location-longitude').toFixed(4));
        nameEntry.set_text(settings.get_string('location-name'));

        latEntry.connect('entry-activated', () => {
            const val = parseFloat(latEntry.get_text());
            if (Number.isFinite(val) && val >= -90 && val <= 90) {
                settings.set_double('location-latitude', val);
                settings.set_string('location-country-code', '');
                settings.set_boolean('auto-location', false);
                latEntry.remove_css_class('error');
            } else
                latEntry.add_css_class('error');
        });
        lonEntry.connect('entry-activated', () => {
            const val = parseFloat(lonEntry.get_text());
            if (Number.isFinite(val) && val >= -180 && val <= 180) {
                settings.set_double('location-longitude', val);
                settings.set_string('location-country-code', '');
                settings.set_boolean('auto-location', false);
                lonEntry.remove_css_class('error');
            } else
                lonEntry.add_css_class('error');
        });
        nameEntry.connect('entry-activated', () => {
            const val = nameEntry.get_text().trim();
            if (val)
                settings.set_string('location-name', val);
        });

        manualGroup.add(latEntry);
        manualGroup.add(lonEntry);
        manualGroup.add(nameEntry);

        return {
            group: manualGroup,
            setLocation(lat, lon, name) {
                latEntry.set_text(String(lat));
                lonEntry.set_text(String(lon));
                nameEntry.set_text(name);
            },
        };
    }

    _displayPage(settings) {
        const page = new Adw.PreferencesPage({
            title: _('Display'),
            icon_name: 'applications-graphics-symbolic',
        });
        page.add(this._buildUnitsGroup(settings));
        page.add(this._buildIndicatorGroup(settings));
        page.add(this._buildBackgroundGroup(settings));
        return page;
    }

    _buildUnitsGroup(settings) {
        const unitsGroup = new Adw.PreferencesGroup({ title: _('Units') });
        const unitsRow = new Adw.ComboRow({
            title: _('Measurement system'),
            model: new Gtk.StringList({
                strings: [_('Metric (°C, km/h)'), _('Imperial (°F, mph)')],
            }),
        });
        unitsRow.set_selected(UNITS.indexOf(settings.get_string('units')));
        unitsRow.connect('notify::selected', () =>
            settings.set_string('units', UNITS[unitsRow.get_selected()] ?? 'metric'));
        unitsGroup.add(unitsRow);

        const hoursRow = new Adw.ComboRow({
            title: _('Hour format'),
            subtitle: _('Clock style for chart hours and the preview clock'),
            model: new Gtk.StringList({
                strings: [_('Automatic (system)'), _('12-hour'), _('24-hour')],
            }),
        });
        hoursRow.set_selected(HOURS.indexOf(settings.get_string('hour-format')));
        hoursRow.connect('notify::selected', () =>
            settings.set_string('hour-format', HOURS[hoursRow.get_selected()] ?? 'auto'));
        unitsGroup.add(hoursRow);
        return unitsGroup;
    }

    _buildIndicatorGroup(settings) {
        const lookGroup = new Adw.PreferencesGroup({ title: _('Panel indicator') });
        const iconRow = new Adw.SwitchRow({ title: _('Show weather icon') });
        const tempRow = new Adw.SwitchRow({ title: _('Show temperature') });
        const animRow = new Adw.SwitchRow({
            title: _('Animate the icon'),
            subtitle: _('Turn off for zero idle GPU and battery use'),
        });
        settings.bind('show-icon', iconRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        settings.bind('show-temperature', tempRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        settings.bind('animate', animRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        lookGroup.add(iconRow);
        lookGroup.add(tempRow);
        lookGroup.add(animRow);
        return lookGroup;
    }

    _buildBackgroundGroup(settings) {
        const bgGroup = new Adw.PreferencesGroup({ title: _('Menu background') });
        const initialStyle = settings.get_string('menu-style');
        const themeRow = new Adw.SwitchRow({
            title: _('Use system theme'),
            subtitle: _('Match GNOME popup background and system accent color'),
            active: initialStyle === 'accent',
        });
        const styleRow = new Adw.ComboRow({
            title: _('Background style'),
            subtitle: _('How the dropdown fills itself behind the forecast'),
            model: new Gtk.StringList({
                strings: [
                    _('Animated sky'),
                    _('Animated sky with theme tint'),
                ],
            }),
            visible: initialStyle !== 'accent',
        });
        styleRow.set_selected(initialStyle === 'solid' ? 1 : 0);
        const floorRow = new Adw.SwitchRow({
            title: _('Show ground scenes'),
            subtitle: _('Weather landscapes and animations along the bottom of the sky'),
            visible: initialStyle !== 'accent',
        });
        settings.bind('sky-floor', floorRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        const FLOOR_SCENES = ['auto', 'hills', 'beach', 'chalet', 'koi', 'frogs'];
        const floorSceneRow = new Adw.ComboRow({
            title: _('Ground scene'),
            subtitle: _('Landscape shown along the bottom when ground scenes are enabled'),
            model: new Gtk.StringList({
                strings: [
                    _('Automatic (by weather)'),
                    _('Pastoral hills & windmill'),
                    _('Cape Cod seashore'),
                    _('Alpine chalet & snowman'),
                    _('Nishikigoi koi pond'),
                    _('Lotus & tree frog pond'),
                ],
            }),
            visible: initialStyle !== 'accent' && settings.get_boolean('sky-floor'),
        });
        const floorSceneIndex = FLOOR_SCENES.indexOf(settings.get_string('sky-floor-scene'));
        floorSceneRow.set_selected(floorSceneIndex < 0 ? FLOOR_SCENES.indexOf('beach') : floorSceneIndex);
        floorSceneRow.connect('notify::selected', () => {
            settings.set_string('sky-floor-scene',
                FLOOR_SCENES[floorSceneRow.get_selected()] ?? 'beach');
        });
        const syncStyle = () => {
            styleRow.visible = !themeRow.active;
            floorRow.visible = !themeRow.active;
            floorSceneRow.visible = !themeRow.active && floorRow.active;
            settings.set_string('menu-style', themeRow.active
                ? 'accent' : (SKY_STYLES[styleRow.get_selected()] ?? 'animated'));
        };
        themeRow.connect('notify::active', syncStyle);
        styleRow.connect('notify::selected', syncStyle);
        floorRow.connect('notify::active', () => {
            floorSceneRow.visible = !themeRow.active && floorRow.active;
        });
        bgGroup.add(themeRow);
        bgGroup.add(styleRow);
        const animMenuRow = new Adw.SwitchRow({
            title: _('Animate menu sky'),
            subtitle: _('Animate the sky backdrop and chart transitions when open'),
        });
        settings.bind('animate-menu', animMenuRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        bgGroup.add(animMenuRow);
        bgGroup.add(floorRow);
        bgGroup.add(floorSceneRow);

        const embossRow = new Adw.SwitchRow({
            title: _('Text emboss'),
            subtitle: _('Soft shadow under card text and icons over the sky'),
        });
        settings.bind('text-emboss', embossRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        bgGroup.add(embossRow);

        const HOURLY_VIEWS = ['chart', 'gauge-pills', 'rich-pills'];
        const hourlyRow = new Adw.ComboRow({
            title: _('Hourly forecast'),
            subtitle: _('Line chart or scrollable hourly pills'),
            model: new Gtk.StringList({
                strings: [_('Line chart'), _('Gauge pills'), _('All-in-one pills')],
            }),
        });
        const hourlyIndex = HOURLY_VIEWS.indexOf(settings.get_string('hourly-view'));
        hourlyRow.set_selected(hourlyIndex < 0 ? 2 : hourlyIndex);
        bgGroup.add(hourlyRow);

        const CONDITION_MODES = ['off', 'icons', 'pills'];
        const condRow = new Adw.ComboRow({
            title: _('Weather conditions'),
            subtitle: _('How hourly conditions ride the chart'),
            model: new Gtk.StringList({
                strings: [_('Off'), _('Hourly icons'), _('Grouped pills')],
            }),
        });
        const conditionIndex = CONDITION_MODES.indexOf(settings.get_string('condition-strip'));
        condRow.set_selected(conditionIndex < 0 ? 1 : conditionIndex);
        condRow.connect('notify::selected', () =>
            settings.set_string('condition-strip', CONDITION_MODES[condRow.get_selected()] ?? 'icons'));
        bgGroup.add(condRow);

        const CONDITION_POSITIONS = ['top', 'bottom'];
        const posRow = new Adw.ComboRow({
            title: _('Condition band position'),
            subtitle: _('Along the chart top, or above the hour labels'),
            model: new Gtk.StringList({
                strings: [_('Chart top'), _('Above hours')],
            }),
        });
        const positionIndex = CONDITION_POSITIONS.indexOf(settings.get_string('condition-pos'));
        posRow.set_selected(positionIndex < 0 ? 1 : positionIndex);
        posRow.connect('notify::selected', () =>
            settings.set_string('condition-pos', CONDITION_POSITIONS[posRow.get_selected()] ?? 'bottom'));
        bgGroup.add(posRow);

        const syncHourlyView = () => {
            const view = HOURLY_VIEWS[hourlyRow.get_selected()] ?? 'rich-pills';
            const isChart = view === 'chart';
            condRow.visible = isChart;
            posRow.visible = isChart;
            settings.set_string('hourly-view', view);
        };
        hourlyRow.connect('notify::selected', syncHourlyView);
        condRow.visible = hourlyRow.get_selected() === 0;
        posRow.visible = hourlyRow.get_selected() === 0;

        const EMPHASIS_MODES = ['normal', 'bold', 'large', 'both'];
        const emphRow = new Adw.ComboRow({
            title: _('Data text'),
            subtitle: _('Bolder or larger metric values and chart hours'),
            model: new Gtk.StringList({
                strings: [_('Normal'), _('Bold'), _('Large'), _('Bold & large')],
            }),
        });
        const emphasisIndex = EMPHASIS_MODES.indexOf(settings.get_string('text-emphasis'));
        emphRow.set_selected(emphasisIndex < 0 ? 0 : emphasisIndex);
        emphRow.connect('notify::selected', () =>
            settings.set_string('text-emphasis', EMPHASIS_MODES[emphRow.get_selected()] ?? 'normal'));
        bgGroup.add(emphRow);
        return bgGroup;
    }

    _dataPage(settings, window) {
        const page = new Adw.PreferencesPage({
            title: _('Data'),
            icon_name: 'network-wireless-symbolic',
        });
        page.add(this._buildProviderGroup(settings));
        page.add(this._buildAirQualityGroup(settings, window));
        page.add(this._buildUpdatesGroup(settings));
        return page;
    }

    _buildProviderGroup(settings) {
        const dataGroup = new Adw.PreferencesGroup({ title: _('Data source') });
        const provRow = new Adw.ComboRow({
            title: _('Weather provider'),
            subtitle: _('All keyless · MET Norway data licensed CC BY-SA 4.0'),
            model: new Gtk.StringList({
                strings: [
                    _('Open-Meteo (default)'),
                    _('MET Norway (api.met.no)'),
                    _('NOAA NWS (US locations only)'),
                ],
            }),
        });
        const PROVIDER_IDS = ['open-meteo', 'met-norway', 'noaa-nws'];
        const selectedProviderIndex = PROVIDER_IDS.indexOf(settings.get_string('provider'));
        provRow.set_selected(selectedProviderIndex < 0 ? 0 : selectedProviderIndex);
        provRow.connect('notify::selected', () =>
            settings.set_string('provider', PROVIDER_IDS[provRow.get_selected()] ?? 'open-meteo'));
        dataGroup.add(provRow);

        const modelRow = new Adw.ComboRow({
            title: _('Forecast model'),
            subtitle: _('Open-Meteo only · out to a week models disagree — if the weekend looks off, try another'),
            model: new Gtk.StringList({
                strings: [
                    _('Best match (Open-Meteo regional pick; US → GFS)'),
                    _('ECMWF IFS high-res (recommended)'),
                    _('ECMWF IFS (0.25° grid)'),
                    _('DWD ICON (shorter range)'),
                    _('NOAA GFS'),
                    _('GEM global (Canada)'),
                    _('JMA (Japan · rain chance derived)'),
                    _('UK Met Office global (10 km)'),
                ],
            }),
        });
        const MODEL_IDS = ['best_match', 'ecmwf_ifs', 'ecmwf_ifs025',
                           'icon_seamless', 'gfs_seamless', 'gem_global',
                           'jma_seamless', 'ukmo_global_deterministic_10km'];
        const selectedModelIndex = MODEL_IDS.indexOf(settings.get_string('om-model'));
        modelRow.set_selected(Math.max(selectedModelIndex, 0));
        modelRow.connect('notify::selected', () =>
            settings.set_string('om-model', MODEL_IDS[modelRow.get_selected()] ?? 'best_match'));
        const syncModelRow = () =>
            modelRow.set_visible(provRow.get_selected() === 0);
        provRow.connect('notify::selected', syncModelRow);
        syncModelRow();
        dataGroup.add(modelRow);
        return dataGroup;
    }

    _buildAirQualityGroup(settings, window = null) {
        const store = new AqiSecretStore();
        const initialStrings = aqiPrefsStrings('none', _);

        const group = new Adw.PreferencesGroup({
            title: initialStrings.groupTitle,
            description: initialStrings.groupDescription,
        });
        group.set_name('aqi-group');

        const providerRow = new Adw.ComboRow({
            use_markup: false,
            title: initialStrings.providerTitle,
            subtitle: initialStrings.providerSubtitle,
            model: new Gtk.StringList({ strings: initialStrings.providerOptions }),
        });
        providerRow.set_name('aqi-provider-row');
        const savedProviderIndex = AQI_PROVIDER_IDS.indexOf(settings.get_string('aqi-provider'));
        providerRow.set_selected(savedProviderIndex < 0 ? 0 : savedProviderIndex);
        group.add(providerRow);

        const keyRow = new Adw.PasswordEntryRow({
            use_markup: false,
            visible: false,
        });
        keyRow.set_name('aqi-key-row');
        const applyBtn = new Gtk.Button({
            icon_name: 'object-select-symbolic',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
            tooltip_text: initialStrings.applyLabel,
            visible: false,
        });
        applyBtn.set_name('aqi-key-apply');
        applyBtn.update_property([Gtk.AccessibleProperty.LABEL], [initialStrings.applyLabel]);
        keyRow.add_suffix(applyBtn);
        group.add(keyRow);

        const statusRow = new Adw.ActionRow({
            use_markup: false,
            visible: false,
        });
        statusRow.set_name('aqi-status-row');
        const statusIcon = new Gtk.Image({
            valign: Gtk.Align.CENTER,
        });
        const statusSpinner = new Gtk.Spinner({
            valign: Gtk.Align.CENTER,
            visible: false,
        });
        statusRow.add_prefix(statusIcon);
        statusRow.add_prefix(statusSpinner);

        const testBtn = new Gtk.Button({
            label: initialStrings.testAgainLabel,
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
            visible: false,
        });
        testBtn.set_name('aqi-test-again');
        const removeBtn = new Gtk.Button({
            label: initialStrings.removeKeyLabel,
            valign: Gtk.Align.CENTER,
            css_classes: ['flat', 'destructive-action'],
            visible: false,
        });
        removeBtn.set_name('aqi-remove-key');
        statusRow.add_suffix(testBtn);
        statusRow.add_suffix(removeBtn);
        group.add(statusRow);

        const confirmRow = new Adw.ActionRow({
            use_markup: false,
            visible: false,
        });
        confirmRow.set_name('aqi-confirm-row');
        const keepBtn = new Gtk.Button({
            label: initialStrings.keepLabel,
            valign: Gtk.Align.CENTER,
        });
        keepBtn.set_name('aqi-keep');
        const confirmRemoveBtn = new Gtk.Button({
            label: initialStrings.confirmRemoveLabel,
            valign: Gtk.Align.CENTER,
            css_classes: ['destructive-action'],
        });
        confirmRemoveBtn.set_name('aqi-confirm-remove');
        confirmRow.add_suffix(keepBtn);
        confirmRow.add_suffix(confirmRemoveBtn);
        group.add(confirmRow);

        const getKeyRow = new Adw.ActionRow({
            use_markup: false,
            activatable: true,
            visible: false,
        });
        getKeyRow.set_name('aqi-get-key-row');
        getKeyRow.add_suffix(new Gtk.Image({
            icon_name: 'emblem-symbolic-link',
            css_classes: ['dim-label'],
        }));
        group.add(getKeyRow);

        const creditLabel = new Gtk.Label({
            wrap: true,
            xalign: 0,
            halign: Gtk.Align.FILL,
            margin_top: 8,
            margin_start: 2,
            margin_end: 2,
            css_classes: ['dim-label', 'caption'],
            visible: false,
        });
        creditLabel.set_name('aqi-credit');
        group.add(creditLabel);

        let opGen = 0;
        let busy = false;
        let validationCancellable = null;

        const currentProviderId = () =>
            AQI_PROVIDER_IDS[providerRow.get_selected()] ?? 'none';

        const cancelValidation = () => {
            if (validationCancellable) {
                validationCancellable.cancel();
                validationCancellable = null;
            }
        };

        const bumpRev = () => {
            settings.set_int('aqi-credentials-rev', settings.get_int('aqi-credentials-rev') + 1);
        };

        const coverageCoords = () => (settings.get_boolean('auto-location')
            ? null
            : {
                latitude: settings.get_double('location-latitude'),
                longitude: settings.get_double('location-longitude'),
            });

        const currentPlace = () => {
            const raw = settings.get_string('location-name').trim();
            if (!raw || raw === 'My location')
                return _('My location'); // reuses shipped msgid from extension.js
            return raw;
        };

        const stripKey = text => text.replace(/[\s•]+/g, '');

        const syncApplyButton = () => {
            const raw = keyRow.get_text();
            const hasDraft = raw !== AQI_KEY_MASK && stripKey(raw).length > 0;
            applyBtn.visible = !busy && hasDraft;
            applyBtn.sensitive = !busy && hasDraft;
        };

        const setBusy = active => {
            busy = active;
            keyRow.sensitive = !active;
            keepBtn.sensitive = !active;
            confirmRemoveBtn.sensitive = !active;
            if (active) {
                testBtn.sensitive = false;
                removeBtn.sensitive = false;
            }
            syncApplyButton();
        };

        const applyStatus = state => {
            const providerId = currentProviderId();
            if (providerId === 'none')
                return;
            const view = aqiKeyStatusView(state, {
                providerId,
                place: currentPlace(),
            }, _);
            statusRow.set_title(view.title);
            statusRow.set_subtitle(view.subtitle);

            for (const cls of AQI_STATUS_CLASSES)
                statusIcon.remove_css_class(cls);

            if (view.spinner) {
                statusIcon.visible = false;
                statusSpinner.visible = true;
                statusSpinner.spinning = true;
            } else {
                statusSpinner.spinning = false;
                statusSpinner.visible = false;
                // Adwaita 46+ dropped emblem-ok-symbolic; themed fallback renders
                // cleanly on both GNOME 45 and 46-51 without version branching.
                const iconNames = view.icon === 'emblem-ok-symbolic'
                    ? [view.icon, 'selection-mode-symbolic', 'object-select-symbolic']
                    : [view.icon];
                statusIcon.set_from_gicon(Gio.ThemedIcon.new_from_names(iconNames));
                const iconClass = AQI_STATUS_ICON_CLASSES[state];
                if (iconClass)
                    statusIcon.add_css_class(iconClass);
                statusIcon.visible = true;
            }

            if (view.entryError)
                keyRow.add_css_class('error');
            else
                keyRow.remove_css_class('error');

            testBtn.visible = view.canTest;
            testBtn.sensitive = !busy && view.canTest;
            removeBtn.visible = view.canRemove;
            removeBtn.sensitive = !busy && view.canRemove;
            syncApplyButton();
        };

        const runValidate = async (providerId, key) => {
            cancelValidation();
            const cancellable = new Gio.Cancellable();
            validationCancellable = cancellable;
            try {
                return await validateAqiKey(providerId, key, {
                    coords: coverageCoords(),
                    cancellable,
                });
            } finally {
                if (validationCancellable === cancellable)
                    validationCancellable = null;
            }
        };

        const loadProvider = async providerId => {
            const gen = ++opGen;
            cancelValidation();
            store.cancel();
            setBusy(false);
            confirmRow.visible = false;
            keyRow.remove_css_class('error');

            const strings = aqiPrefsStrings(providerId, _);
            providerRow.set_subtitle(strings.providerSubtitle);

            const enabled = providerId !== 'none';
            keyRow.visible = enabled;
            statusRow.visible = enabled;
            getKeyRow.visible = enabled;
            creditLabel.visible = enabled;

            if (!enabled) {
                statusSpinner.spinning = false;
                applyBtn.visible = false;
                return;
            }

            keyRow.set_title(strings.keyTitle);
            confirmRow.set_title(strings.confirmTitle);
            confirmRow.set_subtitle(strings.confirmSubtitle);
            getKeyRow.set_title(strings.getKeyTitle);
            getKeyRow.set_subtitle(strings.getKeySubtitle);
            creditLabel.set_label(strings.credit);

            keyRow.set_text('');
            applyStatus('required');

            const found = await store.lookup(providerId);
            if (gen !== opGen)
                return;
            if (found.status === 'ok' || found.status === 'locked') {
                keyRow.set_text(AQI_KEY_MASK);
                applyStatus('stored');
            } else if (found.status === 'missing') {
                keyRow.set_text('');
                applyStatus('required');
            } else {
                keyRow.set_text('');
                applyStatus('keyring');
            }
        };

        const runTestAgain = async () => {
            const providerId = currentProviderId();
            if (providerId === 'none' || busy)
                return;
            const gen = ++opGen;
            confirmRow.visible = false;
            keyRow.remove_css_class('error');
            setBusy(true);
            applyStatus('testing');

            const found = await store.lookup(providerId, { interactive: true });
            if (gen !== opGen)
                return;
            if (found.status === 'missing') {
                setBusy(false);
                keyRow.set_text('');
                applyStatus('required');
                return;
            }
            if (found.status !== 'ok') {
                setBusy(false);
                applyStatus('keyring');
                return;
            }
            const rawStored = found.key;
            const storedKey = typeof rawStored === 'string' ? rawStored.trim() : '';
            if (!storedKey) {
                setBusy(false);
                keyRow.set_text('');
                applyStatus('required');
                return;
            }

            const result = await runValidate(providerId, storedKey);
            if (gen !== opGen)
                return;
            setBusy(false);
            if (result.outcome === 'valid') {
                bumpRev();
                keyRow.set_text(AQI_KEY_MASK);
                applyStatus(result.coverage === 'none' ? 'no-station' : 'verified');
            } else if (result.outcome === 'invalid') {
                applyStatus('invalid');
            } else {
                applyStatus(result.outcome);
            }
        };

        const runSubmit = async () => {
            const providerId = currentProviderId();
            if (providerId === 'none' || busy)
                return;
            const raw = keyRow.get_text();
            if (raw === AQI_KEY_MASK) {
                await runTestAgain();
                return;
            }
            const clean = stripKey(raw);
            if (!clean)
                return;

            const gen = ++opGen;
            confirmRow.visible = false;
            keyRow.remove_css_class('error');
            setBusy(true);
            applyStatus('testing');

            const result = await runValidate(providerId, clean);
            if (gen !== opGen)
                return;
            if (result.outcome === 'invalid') {
                setBusy(false);
                applyStatus('invalid');
                return;
            }

            const saved = await store.store(providerId, clean);
            if (gen !== opGen)
                return;
            setBusy(false);
            if (saved.status !== 'ok') {
                applyStatus('keyring');
                return;
            }
            bumpRev();
            keyRow.set_text(AQI_KEY_MASK);
            if (result.outcome === 'valid')
                applyStatus(result.coverage === 'none' ? 'no-station' : 'verified');
            else
                applyStatus(result.outcome);
        };

        const runRemove = async () => {
            const providerId = currentProviderId();
            if (providerId === 'none' || busy)
                return;
            const gen = ++opGen;
            cancelValidation();
            confirmRow.visible = false;
            setBusy(true);

            const removed = await store.clear(providerId);
            if (gen !== opGen)
                return;
            setBusy(false);
            if (removed.status === 'ok' || removed.status === 'missing') {
                bumpRev();
                keyRow.remove_css_class('error');
                keyRow.set_text('');
                applyStatus('required');
            } else {
                applyStatus('keyring');
            }
        };

        providerRow.connect('notify::selected', () => {
            const id = currentProviderId();
            settings.set_string('aqi-provider', id);
            loadProvider(id);
        });
        keyRow.connect('changed', () => {
            keyRow.remove_css_class('error');
            syncApplyButton();
        });
        keyRow.connect('entry-activated', () => {
            runSubmit();
        });
        applyBtn.connect('clicked', () => {
            runSubmit();
        });
        testBtn.connect('clicked', () => {
            runTestAgain();
        });
        removeBtn.connect('clicked', () => {
            if (!busy)
                confirmRow.visible = true;
        });
        keepBtn.connect('clicked', () => {
            confirmRow.visible = false;
        });
        confirmRemoveBtn.connect('clicked', () => {
            runRemove();
        });
        getKeyRow.connect('activated', () => {
            const providerMeta = AQI_PROVIDERS[currentProviderId()];
            if (providerMeta)
                openUri(getKeyRow.get_root() ?? null, providerMeta.keyUrl);
        });
        if (window) {
            window.connect('close-request', () => {
                opGen++;
                cancelValidation();
                store.cancel();
                statusSpinner.spinning = false;
                return false;
            });
        }

        loadProvider(currentProviderId());
        return group;
    }

    _buildUpdatesGroup(settings) {
        const updGroup = new Adw.PreferencesGroup({ title: _('Updates') });
        const refreshRow = new Adw.SpinRow({
            title: _('Refresh interval (minutes)'),
            adjustment: new Gtk.Adjustment({
                lower: 5, upper: 120, step_increment: 5, value: 15,
            }),
        });
        settings.bind('refresh-minutes', refreshRow.get_adjustment(), 'value',
            Gio.SettingsBindFlags.DEFAULT);

        const windyRow = new Adw.SpinRow({
            title: _('Wind animation threshold (km/h)'),
            subtitle: _('Breezier days swap the icon to the wind animation'),
            adjustment: new Gtk.Adjustment({
                lower: 0, upper: 120, step_increment: 5, value: 30,
            }),
        });
        settings.bind('windy-threshold', windyRow.get_adjustment(), 'value',
            Gio.SettingsBindFlags.DEFAULT);
        updGroup.add(refreshRow);
        updGroup.add(windyRow);
        return updGroup;
    }

    _previewPage(settings) {
        const page = new Adw.PreferencesPage({
            title: _('Preview'),
            icon_name: 'media-playback-start-symbolic',
        });
        const styleManager = Adw.StyleManager.get_default();

        let barArea, skyArea, glyphArea;
        const tick = () => {
            // tick only ever runs from the controller's timeout, which the
            // loop cannot fire before this function returned its page
            skyArea.queue_draw();
            barArea.queue_draw();
            glyphArea.queue_draw();
            return GLib.SOURCE_CONTINUE;
        };

        const previewController = new PreviewController(settings, tick);

        const { sceneGroup, glyphArea: previewGlyphArea, syncSceneRow } =
            this._buildPreviewSceneGroup(previewController, styleManager);
        glyphArea = previewGlyphArea;
        barArea = this._buildBarPreview(settings, previewController, styleManager);
        skyArea = this._buildLiveSky(settings, previewController, styleManager);

        const panelGroup = new Adw.PreferencesGroup({
            title: _('Panel preview'),
            description: _('How the panel button looks for this scene — sample temperature, real icon animation'),
        });
        panelGroup.add(barArea);

        const skyGroup = new Adw.PreferencesGroup({
            title: _('Menu backdrop preview'),
            description: _('Your menu\'s current sky, live — pick a condition above to animate it here'),
        });
        skyGroup.add(skyArea);

        page.add(sceneGroup);
        page.add(panelGroup);
        page.add(skyGroup);

        barArea.connect('unrealize', () => previewController.stop());
        barArea.connect('realize', () => previewController.resume());
        settings.connect('changed::hour-format', () => barArea.queue_draw());
        settings.connect('changed::units', () => barArea.queue_draw());
        settings.connect('changed::show-icon', () => barArea.queue_draw());
        settings.connect('changed::show-temperature', () => barArea.queue_draw());
        settings.connect('changed::animate', () => barArea.queue_draw());
        const liveSync = () => {
            previewController.clearOverride();
            syncSceneRow();
            skyArea.queue_draw();
            barArea.queue_draw();
            glyphArea.queue_draw();
        };
        settings.connect('changed::live-scene', liveSync);
        settings.connect('changed::live-night', liveSync);
        settings.connect('changed::live-temp', () => {
            skyArea.queue_draw();
            barArea.queue_draw();
        });
        settings.connect('changed::menu-style', () => skyArea.queue_draw());
        settings.connect('changed::animate-menu', () => skyArea.queue_draw());
        settings.connect('changed::sky-floor', () => skyArea.queue_draw());
        settings.connect('changed::sky-floor-scene', () => skyArea.queue_draw());
        styleManager.connect('notify::dark-mode', () => {
            skyArea.queue_draw();
            barArea.queue_draw();
            glyphArea.queue_draw();
        });
        return page;
    }

    _buildPreviewSceneGroup(previewController, styleManager) {
        const sceneRow = new Adw.ComboRow({
            title: _('Preview scene'),
            subtitle: _('Loops right here for ~12 s — your real panel stays put'),
            model: new Gtk.StringList({ strings: LEGEND.map(([, labelStr]) => _(labelStr)) }),
        });
        const glyphParticles = createParticles();
        const glyphArea = new Gtk.DrawingArea();
        glyphArea.set_size_request(30, 30);
        glyphArea.set_valign(Gtk.Align.CENTER);
        glyphArea.set_draw_func((widget, cr, width, height) => {
            const scene = previewController.scene;
            cr.save();
            const scaleFactor = Math.min(width, height) / 24;
            cr.scale(scaleFactor, scaleFactor);
            paintWeather(cr, {
                scene,
                time: previewController.elapsed,
                particles: glyphParticles,
                dark: styleManager.dark,
                night: previewController.isNight,
                intensity: LEGEND_PRECIP_INTENSITY[scene] ?? 0,
            });
            cr.restore();
        });
        sceneRow.add_prefix(glyphArea);

        let armed = false;
        const syncSceneRow = () => {
            const targetIdx = legendIndexFor(previewController.scene, previewController.isNight);
            if (sceneRow.get_selected() !== targetIdx) {
                armed = false;
                sceneRow.set_selected(targetIdx);
                armed = true;
            }
        };
        sceneRow.connect('notify::selected', () => {
            if (!armed)
                return;
            const [scene] = LEGEND[sceneRow.get_selected()] ?? LEGEND[2];
            previewController.start(scene);
        });
        syncSceneRow();
        armed = true;

        const sceneGroup = new Adw.PreferencesGroup({ title: _('Scene') });
        sceneGroup.add(sceneRow);
        return { sceneGroup, glyphArea, syncSceneRow };
    }

    _buildBarPreview(settings, previewController, styleManager) {
        const barParticles = createParticles();
        const barArea = new Gtk.DrawingArea();
        barArea.set_size_request(-1, 58);
        barArea.set_draw_func((widget, cr, width, height) => {
            const dark = styleManager.dark;
            const BAR_HEIGHT = 34;
            drawBarWallpaper(cr, width, height, BAR_HEIGHT);

            const textColor = dark ? [1, 1, 1, 1] : [0.13, 0.13, 0.16, 1];
            cr.setSourceRGBA(...(dark ? [0.05, 0.06, 0.08, 0.62] : [1, 1, 1, 0.55]));
            cr.rectangle(0, 0, width, BAR_HEIGHT);
            cr.fill();
            cr.setSourceRGBA(0, 0, 0, 0.22);
            cr.rectangle(0, BAR_HEIGHT - 1, width, 1);
            cr.fill();

            const isRtl = Gtk.get_locale_direction() === Gtk.TextDirection.RTL;
            const centerY = BAR_HEIGHT / 2;

            const now = GLib.DateTime.new_now_local();
            const clock = now.format('%b %e').replace(/\s+/g, ' ') + '  ' +
                (is24HourFor(settings)
                    ? now.format('%H:%M')
                    : now.format('%I:%M %p').replace(/^0/, ''));
            drawText(cr, clock, isRtl ? width - 16 : 16, centerY, {
                size: 11, bold: true, rgba: textColor, vcenter: centerY,
                anchor: isRtl ? 'end' : 'start',
            });

            const scene = previewController.scene;
            const tempTxt = settings.get_boolean('show-temperature')
                ? fmtTemp(previewController.temp, settings.get_string('units')) : '';
            const items = [];
            if (settings.get_boolean('show-icon')) {
                items.push({
                    width: 24,
                    draw: x => {
                        cr.save();
                        cr.translate(x + 2, centerY - 10);
                        cr.scale(20 / 24, 20 / 24);
                        const animBar = settings.get_boolean('animate') || previewController.isPreviewing;
                        paintWeather(cr, {
                            scene,
                            time: animBar ? previewController.elapsed : 1.1,
                            particles: barParticles,
                            staticPose: !animBar,
                            dark,
                            night: previewController.isNight,
                            windy: scene === 'wind',
                            windKmh: scene === 'wind' ? 34 : 0,
                            intensity: previewController.isPreviewing ? 7 : (LEGEND_PRECIP_INTENSITY[scene] ?? 0),
                        });
                        cr.restore();
                    },
                });
            }
            if (tempTxt) {
                items.push({
                    width: 34,
                    draw: x => drawText(cr, tempTxt, x + 17, centerY, { size: 11, rgba: textColor, vcenter: centerY }),
                });
            }
            items.push({ width: 18, gapBefore: true, draw: x => drawBarWifi(cr, x, centerY, textColor) });
            items.push({ width: 18, draw: x => drawBarSpeaker(cr, x, centerY, textColor) });
            items.push({ width: 52, draw: x => drawBarBattery(cr, x, centerY, textColor) });

            const GAP = 8, BIGGAP = 16;
            const total = items.reduce((sum, item, idx) =>
                sum + item.width + (idx && item.gapBefore ? BIGGAP : idx ? GAP : 0), 0);
            if (isRtl)
                items.reverse();
            let x = isRtl ? 16 : width - 16 - total;
            items.forEach((item, idx) => {
                if (idx)
                    x += item.gapBefore ? BIGGAP : GAP;
                item.draw(x);
                x += item.width;
            });
        });
        return barArea;
    }

    _buildLiveSky(settings, previewController, styleManager) {
        let skyPool = null;
        const skyArea = new Gtk.DrawingArea();
        skyArea.set_size_request(PREVIEW_W, PREVIEW_H);
        skyArea.set_halign(Gtk.Align.CENTER);
        skyArea.set_draw_func((widget, cr, width, height) => {
            skyPool ??= createSky();
            const scrim = settings.get_string('menu-style') === 'solid'
                ? (styleManager.dark ? [0.03, 0.045, 0.08, 0.78] : [0.97, 0.975, 0.995, 0.80])
                : null;
            const animSky = settings.get_boolean('animate-menu') || previewController.isPreviewing;
            cr.save();
            cr.scale(width / CARD_W, height / CARD_H);
            paintSky(cr, {
                w: CARD_W, h: CARD_H, time: animSky ? previewController.elapsed : 1.1,
                scene: previewController.scene,
                night: previewController.isNight,
                temp: previewController.temp,
                floor: settings.get_boolean('sky-floor'),
                floorScene: settings.get_string('sky-floor-scene'),
                sky: skyPool,
                radius: 18,
                scrim,
                fxScale: 1,
            });
            cr.restore();
        });
        return skyArea;
    }

    _aboutPage() {
        const page = new Adw.PreferencesPage({
            title: _('About'),
            icon_name: 'help-about-symbolic',
        });

        const infoGroup = new Adw.PreferencesGroup({ title: _('Weatherglass') });
        infoGroup.add(new Adw.ActionRow({
            title: _('Version'),
            subtitle: String(this.metadata.version),
        }));
        infoGroup.add(new Adw.ActionRow({
            title: _('Contact'),
            subtitle: 'https://github.com/vijaybala-lang/weatherglass/issues',
        }));
        infoGroup.add(new Adw.ActionRow({
            title: _('Free and open source'),
            subtitle: _('No ads, no accounts, no data collection — the sky should just work'),
        }));
        page.add(infoGroup);

        const loveGroup = new Adw.PreferencesGroup({
            title: _('Support the development'),
            description: _('Weatherglass is free forever. If it makes your desktop nicer, a coffee keeps the pixels falling.'),
        });
        const linkRow = (title, url) => {
            const row = new Adw.ActionRow({
                title,
                subtitle: url,
                activatable: true,
            });
            row.add_suffix(new Gtk.Image({ icon_name: 'emblem-symbolic-link' }));
            row.connect('activated', () => openUri(
                row.get_root() ?? null, url));
            return row;
        };
        loveGroup.add(linkRow(_('Buy me a coffee'), COFFEE_URL));
        loveGroup.add(linkRow(_('PayPal'), PAYPAL_URL));
        page.add(loveGroup);

        return page;
    }
}
