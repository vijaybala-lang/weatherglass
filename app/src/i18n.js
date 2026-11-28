// i18n.js — gettext wiring, named placeholder formatting, and injectable
// translator seam (for pseudo-locale and translation tests).

import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import * as Gettext from 'gettext';

export const DOMAIN = 'weatherglass';

const defaultTranslator = {
    gettext: str => Gettext.dgettext(DOMAIN, str),
    ngettext: (singular, plural, n) => Gettext.dngettext(DOMAIN, singular, plural, n),
    pgettext: (context, str) => Gettext.dpgettext(DOMAIN, context, str),
};

let _translator = defaultTranslator;

export function initI18n(localeDir = null) {
    try {
        let dir = localeDir || GLib.getenv('WEATHERGLASS_LOCALEDIR');
        if (!dir) {
            const here = Gio.File.new_for_uri(import.meta.url).get_parent();
            const local = here.get_parent().get_child('data').get_child('locale');
            dir = local.query_exists(null) ? local.get_path() : '/usr/share/locale';
        }
        Gettext.bindtextdomain(DOMAIN, dir);
        Gettext.textdomain(DOMAIN);
    } catch {
        // Safe fallback when locale directories or gettext catalogs are absent.
    }
}

/** Install a custom translator function `(s) => string` or `{ gettext, ngettext, pgettext }`. */
export function setTranslator(translator) {
    if (!translator) {
        _translator = defaultTranslator;
        return;
    }
    if (typeof translator === 'function') {
        _translator = {
            gettext: str => translator(str),
            ngettext: (singular, plural, n) => translator(n === 1 ? singular : plural),
            pgettext: (_ctx, str) => translator(str),
        };
        return;
    }
    const base = typeof translator.gettext === 'function'
        ? str => translator.gettext(str)
        : str => str;
    _translator = {
        gettext: base,
        ngettext: typeof translator.ngettext === 'function'
            ? (s, p, n) => translator.ngettext(s, p, n)
            : (s, p, n) => base(n === 1 ? s : p),
        pgettext: typeof translator.pgettext === 'function'
            ? (ctx, s) => translator.pgettext(ctx, s)
            : (_ctx, s) => base(s),
    };
}

export function resetTranslator() {
    _translator = defaultTranslator;
}

export function _(str) {
    return _translator.gettext(String(str));
}

export function ngettext(singular, plural, n) {
    return _translator.ngettext(String(singular), String(plural), n);
}

export function pgettext(context, str) {
    return _translator.pgettext(String(context), String(str));
}

/** Extraction marker for static tables; callers translate via `_()` on lookup. */
export function N_(str) {
    return str;
}

/** Named placeholder substitution: fmt(_('Removed {city}'), { city: 'Tokyo' }). */
export function fmt(template, vars = {}) {
    return String(template).replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key) => {
        if (vars && Object.prototype.hasOwnProperty.call(vars, key)
            && vars[key] !== undefined && vars[key] !== null)
            return String(vars[key]);
        return match;
    });
}
