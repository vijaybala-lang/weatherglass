// prefs.js — stub Preferences dialog (final General/Appearance/Data pages
// and ground-scene picker are implemented by the `prefs` workstream).

import Adw from 'gi://Adw?version=1';
import { _ } from './i18n.js';

export function presentPreferences(window, _bus) {
    const dialog = new Adw.PreferencesDialog({
        title: _('Preferences'),
        content_width: 640,
        content_height: 680,
    });
    const page = new Adw.PreferencesPage({
        title: _('General'),
        icon_name: 'preferences-system-symbolic',
    });
    const group = new Adw.PreferencesGroup({
        title: _('Preferences'),
    });
    page.add(group);
    dialog.add(page);
    dialog.present(window);
    return dialog;
}
