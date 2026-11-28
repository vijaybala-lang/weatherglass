// scripts/qa/ext-prefs-driver.mjs — Boot the real WeatherGlass Preferences window
// in plain GJS (under Xvfb via scripts/qa/ext-sandbox.sh --xvfb).
//
// Usage inside a driver:
//   import { openPrefs, findByName, walk, settle } from './ext-prefs-driver.mjs';
//   const { window, settings } = await openPrefs(ARGV[0]);
//   const aqiGroup = findByName(window, 'aqi-group');

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

const SHELL_EXTENSIONS_GRESOURCE =
    '/usr/share/gnome-shell/org.gnome.Shell.Extensions.src.gresource';

let gresourceRegistered = false;

/**
 * Pause the GLib main loop for `ms` milliseconds so GTK/Adw signals and
 * asynchronous tasks can settle between UI actions.
 */
export function settle(ms = 300) {
    return new Promise(resolve => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    });
}

/**
 * Depth-first walk over a GTK4 widget subtree.
 */
export function walk(root, visit) {
    if (!root)
        return;
    visit(root);
    if (typeof root.get_first_child !== 'function')
        return;
    for (let child = root.get_first_child(); child; child = child.get_next_sibling())
        walk(child, visit);
}

/**
 * Find the first widget in `root`'s subtree whose GTK widget name matches `name`.
 */
export function findByName(root, name) {
    if (!root)
        return null;
    const widgetName = typeof root.get_name === 'function' ? root.get_name() : root.name;
    if (widgetName === name)
        return root;
    if (typeof root.get_first_child === 'function') {
        for (let child = root.get_first_child(); child; child = child.get_next_sibling()) {
            const hit = findByName(child, name);
            if (hit)
                return hit;
        }
    }
    return null;
}

/**
 * Load `extDir/prefs.js` into a real `Adw.PreferencesWindow` outside gnome-shell.
 *
 * Registers the Shell Extensions gresource, stubs
 * `ExtensionPreferences.lookupByURL` and `ExtensionPreferences.lookupByUUID`,
 * runs `fillPreferencesWindow(window)`, and returns `{ window, settings, ... }`.
 */
export async function openPrefs(extDir) {
    if (!extDir || typeof extDir !== 'string')
        throw new Error('openPrefs: extDir path is required');

    if (!gresourceRegistered) {
        const resFile = Gio.File.new_for_path(SHELL_EXTENSIONS_GRESOURCE);
        if (!resFile.query_exists(null)) {
            throw new Error(
                `openPrefs: missing GNOME Shell extensions gresource at ${SHELL_EXTENSIONS_GRESOURCE}`
            );
        }
        Gio.Resource.load(SHELL_EXTENSIONS_GRESOURCE)._register();
        gresourceRegistered = true;
    }

    if (!Gtk.is_initialized())
        Gtk.init();
    Adw.init();

    const dirFile = Gio.File.new_for_path(extDir);
    const absDir = dirFile.get_path();
    const metaPath = `${absDir}/metadata.json`;
    const prefsPath = `${absDir}/prefs.js`;

    if (!Gio.File.new_for_path(metaPath).query_exists(null))
        throw new Error(`openPrefs: metadata.json not found in ${absDir}`);
    if (!Gio.File.new_for_path(prefsPath).query_exists(null))
        throw new Error(`openPrefs: prefs.js not found in ${absDir}`);

    const [, rawMeta] = GLib.file_get_contents(metaPath);
    const meta = JSON.parse(new TextDecoder().decode(rawMeta));
    meta.dir = dirFile;
    meta.path = absDir;

    const { ExtensionPreferences } = await import(
        'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js'
    );
    const prefsUri = GLib.filename_to_uri(prefsPath, null);
    const { default: Prefs } = await import(prefsUri);

    const prefs = new Prefs(meta);
    ExtensionPreferences.lookupByURL = () => prefs;
    ExtensionPreferences.lookupByUUID = () => prefs;

    const window = new Adw.PreferencesWindow();
    await prefs.fillPreferencesWindow(window);

    const group = title => {
        let hit = null;
        walk(window, widget => {
            if (!hit && widget instanceof Adw.PreferencesGroup && widget.title === title)
                hit = widget;
        });
        return hit;
    };

    const row = title => {
        let hit = null;
        walk(window, widget => {
            if (!hit && widget instanceof Adw.PreferencesRow && widget.title === title)
                hit = widget;
        });
        return hit;
    };

    return {
        window,
        win: window,
        prefs,
        settings: prefs.getSettings(),
        group,
        row,
    };
}
