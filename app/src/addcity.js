// addcity.js — Geocoder-powered Add City dialog plus manual lat/lon coordinates
// (PRD screen 3, design-spec.md §2.4, AC-2). Valid for libadwaita 1.9+: uses
// add_suffix() clear button and Adw.Spinner, 350 ms clock.setTimeout debounce,
// duplicate coordinate guard, and submit-only coordinate validation.

import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango?version=1.0';
import Adw from 'gi://Adw?version=1';
import { clock } from './clock.js';
import { geocode, locationLabel } from './geocode.js';
import { _, ngettext, pgettext, fmt } from './i18n.js';
import { cityKey } from './store.js';

const SEARCH_DEBOUNCE_MS = 350;

function parseStrictCoord(raw) {
    const cleaned = String(raw ?? '')
        .trim()
        .replace(/\u2212/g, '-')
        .replace(',', '.');
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(cleaned)) return NaN;
    const num = Number(cleaned);
    return Number.isFinite(num) ? num : NaN;
}

function defaultCoordName(lat, lon) {
    const ns = lat >= 0 ? pgettext('compass', 'N') : pgettext('compass', 'S');
    const ew = lon >= 0 ? pgettext('compass', 'E') : pgettext('compass', 'W');
    return `${Math.abs(lat).toFixed(2)}°${ns} ${Math.abs(lon).toFixed(2)}°${ew}`;
}

export const AddCityDialog = GObject.registerClass({ gTypeName: 'WAddCityDialog' },
class AddCityDialog extends Adw.Dialog {
    #bus;
    #onPick;
    #entry;
    #clearBtn;
    #spinner;
    #hint;
    #results;
    #manual;
    #nameEntry;
    #latEntry;
    #lonEntry;
    #coordError;
    #manualAddBtn;
    #debounce = 0;
    #searchToken = 0;
    #closed = false;

    constructor(busOrOnPick, maybeOnPick = null) {
        super({
            title: _('Add a City or Region'),
            content_width: 380,
            content_height: 460,
        });
        if (typeof busOrOnPick === 'function' && maybeOnPick === null) {
            this.#bus = null;
            this.#onPick = busOrOnPick;
        } else {
            this.#bus = busOrOnPick ?? null;
            this.#onPick = maybeOnPick;
        }

        const toolbarView = new Adw.ToolbarView();
        const header = new Adw.HeaderBar();
        toolbarView.add_top_bar(header);

        const scroller = new Gtk.ScrolledWindow({
            hscrollbar_policy: Gtk.PolicyType.NEVER,
            vscrollbar_policy: Gtk.PolicyType.AUTOMATIC,
            vexpand: true,
            hexpand: true,
        });

        const clamp = new Adw.Clamp({
            maximum_size: 460,
            tightening_threshold: 320,
            margin_top: 12,
            margin_bottom: 16,
            margin_start: 12,
            margin_end: 12,
        });
        const box = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 12,
        });

        // Search row inside boxed-list with flat suffix clear button + Adw.Spinner
        const searchList = new Gtk.ListBox({
            css_classes: ['boxed-list'],
            selection_mode: Gtk.SelectionMode.NONE,
        });
        this.#entry = new Adw.EntryRow({
            title: _('Search cities or regions'),
        });
        this.#spinner = new Adw.Spinner({
            valign: Gtk.Align.CENTER,
            visible: false,
        });
        this.#clearBtn = new Gtk.Button({
            icon_name: 'edit-clear-symbolic',
            css_classes: ['flat', 'addcity-clear'],
            valign: Gtk.Align.CENTER,
            tooltip_text: _('Clear search'),
            visible: false,
        });
        this.#clearBtn.update_property(
            [Gtk.AccessibleProperty.LABEL],
            [_('Clear search')]);
        this.#entry.add_suffix(this.#spinner);
        this.#entry.add_suffix(this.#clearBtn);
        searchList.append(this.#entry);
        box.append(searchList);

        this.#hint = new Gtk.Label({
            label: this.#idleHintText(),
            css_classes: ['dim-label', 'caption'],
            wrap: true,
            wrap_mode: Pango.WrapMode.WORD_CHAR,
            xalign: 0,
        });
        box.append(this.#hint);

        this.#results = new Gtk.ListBox({
            css_classes: ['boxed-list'],
            selection_mode: Gtk.SelectionMode.NONE,
            visible: false,
        });
        box.append(this.#results);

        // Manual coordinates expander inside a boxed-list
        const manualList = new Gtk.ListBox({
            css_classes: ['boxed-list'],
            selection_mode: Gtk.SelectionMode.NONE,
        });
        this.#manual = new Adw.ExpanderRow({
            title: _('Add by coordinates'),
            subtitle: _("For places the search can't find"),
        });
        this.#nameEntry = new Adw.EntryRow({ title: _('Name (optional)') });
        this.#latEntry = new Adw.EntryRow({ title: _('Latitude (−90 … 90)') });
        this.#lonEntry = new Adw.EntryRow({ title: _('Longitude (−180 … 180)') });
        for (const r of [this.#nameEntry, this.#latEntry, this.#lonEntry])
            this.#manual.add_row(r);

        const footerBox = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 8,
            margin_top: 10,
            margin_bottom: 12,
            margin_start: 12,
            margin_end: 12,
        });
        this.#coordError = new Gtk.Label({
            label: _('Enter valid latitude (−90…90) and longitude (−180…180).'),
            css_classes: ['error', 'caption'],
            wrap: true,
            wrap_mode: Pango.WrapMode.WORD_CHAR,
            xalign: 0,
            visible: false,
            accessible_role: Gtk.AccessibleRole.ALERT,
        });
        footerBox.append(this.#coordError);

        this.#manualAddBtn = new Gtk.Button({
            label: _('Add this point'),
            css_classes: ['suggested-action', 'addcity-submit'],
            halign: Gtk.Align.START,
        });
        footerBox.append(this.#manualAddBtn);

        const footerRow = new Gtk.ListBoxRow({
            activatable: false,
            selectable: false,
            child: footerBox,
        });
        this.#manual.add_row(footerRow);
        manualList.append(this.#manual);
        box.append(manualList);

        clamp.set_child(box);
        scroller.set_child(clamp);
        toolbarView.set_content(scroller);
        this.set_child(toolbarView);
        this.set_focus(this.#entry);

        // Signals
        this.#entry.connect('changed', () => {
            const raw = this.#entry.get_text();
            this.#clearBtn.visible = raw.length > 0;
            this.#scheduleSearch();
        });
        this.#entry.connect('entry-activated', () => this.#runSearch());
        this.#clearBtn.connect('clicked', () => this.#clearSearch());
        this.#manualAddBtn.connect('clicked', () => this.#addManual());
        this.#latEntry.connect('entry-activated', () => this.#addManual());
        this.#lonEntry.connect('entry-activated', () => this.#addManual());
        this.#nameEntry.connect('entry-activated', () => this.#addManual());

        this.connect('closed', () => this.#cleanup());
        this.connect('unmap', () => this.#cancelDebounce());
    }

    // Public handles for focused behavioral T1 tests
    get searchEntry() { return this.#entry; }
    get clearButton() { return this.#clearBtn; }
    get spinner() { return this.#spinner; }
    get hintLabel() { return this.#hint; }
    get resultsList() { return this.#results; }
    get manualExpander() { return this.#manual; }
    get nameEntry() { return this.#nameEntry; }
    get latEntry() { return this.#latEntry; }
    get lonEntry() { return this.#lonEntry; }
    get coordErrorLabel() { return this.#coordError; }
    get manualAddButton() { return this.#manualAddBtn; }

    #idleHintText() {
        return _('Type at least two letters — try “Berlin”, “Bengaluru”, or “Provence”.');
    }

    #cancelDebounce() {
        if (this.#debounce) {
            clock.clearTimeout(this.#debounce);
            this.#debounce = 0;
        }
    }

    #cleanup() {
        this.#closed = true;
        this.#cancelDebounce();
        this.#searchToken++;
        this.#spinner.visible = false;
    }

    #clearResults() {
        let child = this.#results.get_first_child();
        while (child) {
            const next = child.get_next_sibling();
            this.#results.remove(child);
            child = next;
        }
        this.#results.visible = false;
    }

    #clearSearch() {
        this.#cancelDebounce();
        this.#searchToken++;
        this.#entry.set_text('');
        this.#clearBtn.visible = false;
        this.#spinner.visible = false;
        this.#clearResults();
        this.#hint.label = this.#idleHintText();
        this.#entry.grab_focus();
    }

    #scheduleSearch() {
        this.#cancelDebounce();
        const text = this.#entry.get_text().trim();
        if (text.length < 2) {
            this.#searchToken++;
            this.#clearResults();
            this.#spinner.visible = false;
            this.#hint.label = this.#idleHintText();
            return;
        }
        this.#debounce = clock.setTimeout(SEARCH_DEBOUNCE_MS, () => {
            this.#debounce = 0;
            this.#runSearch();
        });
    }

    #isSavedCoord(lat, lon) {
        const cfg = this.#bus?.config;
        if (!cfg) return false;
        const key = cityKey(lat, lon);
        if (!key) return false;
        if (typeof cfg.findCityByCoords === 'function')
            return Boolean(cfg.findCityByCoords(lat, lon));
        return Array.isArray(cfg.cities)
            && cfg.cities.some(c => cityKey(c.latitude, c.longitude) === key);
    }

    async #runSearch() {
        this.#cancelDebounce();
        if (this.#closed) return;

        const text = this.#entry.get_text().trim();
        const token = ++this.#searchToken;
        this.#clearResults();

        if (text.length < 2) {
            this.#hint.label = this.#idleHintText();
            this.#spinner.visible = false;
            return;
        }

        this.#spinner.visible = true;
        this.#hint.label = fmt(_('Searching for “{query}”…'), { query: text });

        try {
            const hits = await geocode(text);
            if (this.#closed || token !== this.#searchToken) return;

            if (!hits.length) {
                this.#hint.label = _('No matches. Try another spelling, or add coordinates below.');
                return;
            }

            this.#hint.label = fmt(
                ngettext('{n} match — pick one:', '{n} matches — pick one:', hits.length),
                { n: hits.length });

            for (const r of hits) {
                const already = this.#isSavedCoord(r.latitude, r.longitude);
                const title = r.countryCode ? `${r.name} · ${r.countryCode}` : r.name;
                const subtitle = [
                    locationLabel(r),
                    `${r.latitude.toFixed(2)}, ${r.longitude.toFixed(2)}`,
                ].filter(Boolean).join(' · ');

                const row = new Adw.ActionRow({
                    title,
                    subtitle,
                    use_markup: false,
                    title_lines: 0,
                    subtitle_lines: 0,
                });
                row.result = r;

                if (already) {
                    row.set_sensitive(false);
                    row.set_activatable(false);
                    const pill = new Gtk.Box({
                        orientation: Gtk.Orientation.HORIZONTAL,
                        spacing: 4,
                        valign: Gtk.Align.CENTER,
                        css_classes: ['added-pill'],
                    });
                    pill.append(new Gtk.Image({
                        icon_name: 'object-select-symbolic',
                        pixel_size: 12,
                    }));
                    pill.append(new Gtk.Label({ label: _('Added') }));
                    row.add_suffix(pill);
                    row.update_property(
                        [Gtk.AccessibleProperty.DESCRIPTION],
                        [_('Already in your list')]);
                } else {
                    row.set_activatable(true);
                    row.add_suffix(new Gtk.Image({
                        icon_name: 'list-add-symbolic',
                        valign: Gtk.Align.CENTER,
                    }));
                    row.connect('activated', () => this.#pick(r));
                }

                this.#results.append(row);
            }
            this.#results.visible = true;
        } catch (e) {
            if (this.#closed || token !== this.#searchToken) return;
            const reason = e?.userMessage || e?.message || _('Could not reach geocoding service');
            this.#hint.label = fmt(_('Search failed: {reason}'), { reason });
        } finally {
            if (!this.#closed && token === this.#searchToken)
                this.#spinner.visible = false;
        }
    }

    #addManual() {
        const lat = parseStrictCoord(this.#latEntry.get_text());
        const lon = parseStrictCoord(this.#lonEntry.get_text());
        const latValid = Number.isFinite(lat) && lat >= -90 && lat <= 90;
        const lonValid = Number.isFinite(lon) && lon >= -180 && lon <= 180;

        if (latValid) this.#latEntry.remove_css_class('error');
        else this.#latEntry.add_css_class('error');

        if (lonValid) this.#lonEntry.remove_css_class('error');
        else this.#lonEntry.add_css_class('error');

        if (!latValid || !lonValid) {
            this.#coordError.visible = true;
            (!latValid ? this.#latEntry : this.#lonEntry).grab_focus();
            return;
        }

        this.#coordError.visible = false;
        const safeLat = lat || 0;
        const safeLon = lon || 0;
        const name = this.#nameEntry.get_text().trim() || defaultCoordName(safeLat, safeLon);
        this.#pick({
            name,
            admin1: '',
            country: '',
            countryCode: '',
            latitude: safeLat,
            longitude: safeLon,
            timezone: '',
        });
    }

    #pick(result) {
        if (this.#closed) return;
        this.#cleanup();
        this.#onPick?.(result);
        this.close();
    }
});
