// shortcuts.js — S8 single canonical keyboard-shortcut table, accel wiring,
// Adw.ShortcutsDialog generator, and About dialog (design-doc.md §4.12).

import Gtk from 'gi://Gtk?version=4.0';
import Adw from 'gi://Adw?version=1';
import { _, N_, fmt } from './i18n.js';

const APP_VERSION = '1.0.0';
const APP_WEBSITE = 'https://github.com/vijaybala-lang/weatherglass';
const APP_ISSUES = 'https://github.com/vijaybala-lang/weatherglass/issues';

/** Canonical table driving BOTH `app.set_accels_for_action` (scope: 'app') and
 *  `buildShortcutsDialog()` (every row, including widget-local actions). */
export const SHORTCUTS = Object.freeze([
    Object.freeze({
        id: 'add-city',
        accels: Object.freeze(['<Primary>n']),
        action: 'win.add-city',
        scope: 'app',
        group: N_('General'),
        title: N_('Add a city'),
    }),
    Object.freeze({
        id: 'refresh',
        accels: Object.freeze(['<Primary>r', 'F5']),
        action: 'win.refresh',
        scope: 'app',
        group: N_('General'),
        title: N_('Refresh forecast'),
    }),
    Object.freeze({
        id: 'preferences',
        accels: Object.freeze(['<Primary>comma']),
        action: 'win.preferences',
        scope: 'app',
        group: N_('General'),
        title: N_('Preferences'),
    }),
    Object.freeze({
        id: 'shortcuts',
        accels: Object.freeze(['<Primary>question']),
        action: 'win.shortcuts',
        scope: 'app',
        group: N_('General'),
        title: N_('Keyboard shortcuts'),
    }),
    Object.freeze({
        id: 'close',
        accels: Object.freeze(['<Primary>w']),
        action: 'win.close',
        scope: 'app',
        group: N_('General'),
        title: N_('Close window'),
    }),
    Object.freeze({
        id: 'quit',
        accels: Object.freeze(['<Primary>q']),
        action: 'app.quit',
        scope: 'app',
        group: N_('General'),
        title: N_('Quit'),
    }),
    ...Array.from({ length: 9 }, (_, idx) => {
        const n = idx + 1;
        return Object.freeze({
            id: `select-city-${n}`,
            accels: Object.freeze([`<Primary>${n}`]),
            action: `win.select-city(${n})`,
            scope: 'app',
            group: N_('Cities'),
            title: N_('Switch to city {n}'),
            titleVars: Object.freeze({ n }),
        });
    }),
    Object.freeze({
        id: 'back',
        accels: Object.freeze(['<Alt>Left']),
        action: 'win.back',
        scope: 'app',
        group: N_('Cities'),
        title: N_('Back to city list'),
    }),
    Object.freeze({
        id: 'filter',
        accels: Object.freeze(['<Primary>f']),
        action: 'win.filter',
        scope: 'app',
        group: N_('Cities'),
        title: N_('Filter cities'),
    }),
    Object.freeze({
        id: 'organize',
        accels: Object.freeze(['<Primary><Shift>o']),
        action: 'win.organize',
        scope: 'app',
        group: N_('Cities'),
        title: N_('Organize cities'),
    }),
    Object.freeze({
        id: 'move-city-up',
        accels: Object.freeze(['<Alt>Up']),
        action: 'win.move-city-up',
        scope: 'app',
        group: N_('Cities'),
        title: N_('Move city up'),
    }),
    Object.freeze({
        id: 'move-city-down',
        accels: Object.freeze(['<Alt>Down']),
        action: 'win.move-city-down',
        scope: 'app',
        group: N_('Cities'),
        title: N_('Move city down'),
    }),
    Object.freeze({
        id: 'organize-exit',
        accels: Object.freeze(['Escape']),
        action: 'win.organize-exit',
        scope: 'local',
        group: N_('Cities'),
        title: N_('Exit organize mode'),
    }),
    Object.freeze({
        id: 'chart-prev',
        accels: Object.freeze(['Left']),
        action: 'chart.cursor-prev',
        scope: 'local',
        group: N_('Hourly Chart'),
        title: N_('Previous hour'),
    }),
    Object.freeze({
        id: 'chart-next',
        accels: Object.freeze(['Right']),
        action: 'chart.cursor-next',
        scope: 'local',
        group: N_('Hourly Chart'),
        title: N_('Next hour'),
    }),
    Object.freeze({
        id: 'chart-first',
        accels: Object.freeze(['Home']),
        action: 'chart.cursor-first',
        scope: 'local',
        group: N_('Hourly Chart'),
        title: N_('First hour'),
    }),
    Object.freeze({
        id: 'chart-last',
        accels: Object.freeze(['End']),
        action: 'chart.cursor-last',
        scope: 'local',
        group: N_('Hourly Chart'),
        title: N_('Last hour'),
    }),
]);

/** Register every application-scoped shortcut row on `app`. */
export function applyAccels(app) {
    for (const row of SHORTCUTS) {
        if (row.scope !== 'app') continue;
        app.set_accels_for_action(row.action, [...row.accels]);
    }
}

/** Generate an `Adw.ShortcutsDialog` directly from `SHORTCUTS` (every row). */
export function buildShortcutsDialog() {
    const dialog = new Adw.ShortcutsDialog();
    const sections = new Map();

    for (const row of SHORTCUTS) {
        let section = sections.get(row.group);
        if (!section) {
            section = new Adw.ShortcutsSection({ title: _(row.group) });
            sections.set(row.group, section);
            dialog.add(section);
        }
        const title = row.titleVars
            ? fmt(_(row.title), row.titleVars)
            : _(row.title);
        const item = new Adw.ShortcutsItem({
            title,
            accelerator: row.accels.join(' '),
        });
        section.add(item);
    }

    return dialog;
}

export const ABOUT_CREDITS = Object.freeze([
    Object.freeze({
        title: N_('Weather Data'),
        entries: Object.freeze([
            'Open-Meteo (CC BY 4.0) https://open-meteo.com',
            'MET Norway (CC BY-SA 4.0) https://www.met.no',
            'NOAA National Weather Service https://www.weather.gov',
        ]),
    }),
    Object.freeze({
        title: N_('Weather Advisories'),
        entries: Object.freeze([
            'NOAA National Weather Service https://www.weather.gov/alerts',
            'MET Norway MetAlerts (CC BY-SA 4.0) https://www.met.no',
            'Environment and Climate Change Canada (ECCC GeoMet) https://weather.gc.ca',
            'MeteoAlarm (EUMETNET) https://meteoalarm.org',
        ]),
    }),
]);

/** Present the WeatherGlass About dialog over `window`. */
export function showAbout(window) {
    const about = new Adw.AboutDialog({
        application_name: _('WeatherGlass'),
        application_icon: 'dev.vijaybala.weatherglassapp',
        version: APP_VERSION,
        developer_name: 'vijaybala',
        license_type: Gtk.License.GPL_3_0,
        website: APP_WEBSITE,
        issue_url: APP_ISSUES,
        comments: _('A standalone weather app for GNOME — multiple cities, '
            + 'procedural animated icons, powered by Open-Meteo, MET Norway, '
            + 'and NOAA NWS. Companion to the WeatherGlass GNOME Shell extension.'),
        copyright: '© 2026 vijaybala',
    });
    for (const section of ABOUT_CREDITS)
        about.add_credit_section(_(section.title), [...section.entries]);
    about.present(window);
    return about;
}
