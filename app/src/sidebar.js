// sidebar.js — SidebarView and CityRow (design-doc.md §4.10; AC-8, AC-9).
// Header and footer buttons use action names so the sidebar never imports window.js.

import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import GObject from 'gi://GObject?version=2.0';
import Gdk from 'gi://Gdk?version=4.0';
import Gtk from 'gi://Gtk?version=4.0';
import Adw from 'gi://Adw?version=1';
import Pango from 'gi://Pango?version=1.0';
import { clock } from './clock.js';
import { _, N_, ngettext, fmt } from './i18n.js';
import { cityWallMs, cityNowIso } from './timezone.js';
import { activeAlerts, maxAlertLevel } from './alerts.js';
import { fmtTemp, fmtClock } from './format.js';
import { sceneFor } from './wmo.js';
import { makeWeatherIcon, uiMotionEnabled } from './glyph.js';
import { MY_LOCATION_ID } from './location.js';
import { UndoController } from './undo.js';

const EM_DASH = '—';
const FILTER_DEFAULT_THRESHOLD = 6;
const ALERT_DOT_CLASSES = ['adv-dot-s1', 'adv-dot-s2', 'adv-dot-s3'];
const SEVERITY_FALLBACK = {
    1: N_('Yellow advisory'),
    2: N_('Orange advisory'),
    3: N_('Red advisory'),
};

function setAccessibleLabel(widget, label) {
    if (!widget || !label) return;
    try {
        widget.update_property([Gtk.AccessibleProperty.LABEL], [label]);
    } catch { /* accessible properties are best-effort */ }
}

function setPointerCursor(widget, name) {
    try {
        widget.set_cursor(name ? Gdk.Cursor.new_from_name(name, null) : null);
    } catch { /* themed cursors are polish */ }
}

const CityRow = GObject.registerClass({ gTypeName: 'WCityRow' },
class CityRow extends Gtk.ListBoxRow {
    city;
    pinned;

    #bus;
    #organize;
    #organizing = false;
    #glyphState = { scene: 'partly', night: false };
    #glyph;
    #nameLabel;
    #subLabel;
    #alertDot;
    #alertLevel = 0;
    #alertTooltip = '';
    #trailing;
    #tempLabel;
    #timeLabel;
    #pinnedLabel = null;
    #handleLabel = null;
    #organizeControls = null;
    #upBtn = null;
    #downBtn = null;
    #removePill = null;
    #dragInert = true;
    #dragLastY = 0;
    #ticker = 0;
    #unsubs = [];
    #disposed = false;

    constructor(bus, city, organize = null) {
        super();
        this.city = city;
        this.pinned = Boolean(city.pinned || city.id === MY_LOCATION_ID);
        this.#bus = bus;
        this.#organize = organize;

        const row = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 6,
            margin_top: 5, margin_bottom: 5,
            margin_start: 2, margin_end: 4,
        });

        if (!this.pinned) {
            // Organize mode only: the grip says "drag from anywhere on the
            // row"; it stays dead to the pointer so the row gesture owns it.
            this.#handleLabel = new Gtk.Label({
                label: '‖',
                valign: Gtk.Align.CENTER,
                css_classes: ['city-organize-handle'],
                can_target: false,
                visible: false,
            });
            row.append(this.#handleLabel);
        }

        this.#glyph = makeWeatherIcon(26, () => this.#glyphState,
            () => uiMotionEnabled(bus));
        if (this.pinned) {
            this.#glyph.set_halign(Gtk.Align.START);
            this.#glyph.set_valign(Gtk.Align.START);
            const glyphOverlay = new Gtk.Overlay({
                valign: Gtk.Align.CENTER,
                width_request: 30,
                height_request: 30,
            });
            glyphOverlay.set_child(this.#glyph);
            const pinBadge = new Gtk.Image({
                icon_name: 'mark-location-symbolic',
                pixel_size: 9,
                halign: Gtk.Align.END,
                valign: Gtk.Align.END,
                css_classes: ['city-pin-badge'],
                can_target: false,
            });
            glyphOverlay.add_overlay(pinBadge);
            row.append(glyphOverlay);
        } else {
            row.append(this.#glyph);
        }

        const text = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            valign: Gtk.Align.CENTER,
            hexpand: true,
        });
        const nameRow = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 6,
            valign: Gtk.Align.CENTER,
        });
        const displayName = this.pinned
            ? (city.name || _('My location'))
            : city.name;
        this.#nameLabel = new Gtk.Label({
            label: displayName,
            xalign: 0,
            ellipsize: Pango.EllipsizeMode.END,
            can_target: false,
        });
        nameRow.append(this.#nameLabel);

        // 7 px severity dot reflecting maxAlertLevel(alerts, cityNowIso);
        // keeps can_target=true when visible so hover tooltip names the advisory.
        this.#alertDot = new Gtk.Label({
            label: '●',
            valign: Gtk.Align.CENTER,
            visible: false,
        });
        nameRow.append(this.#alertDot);
        text.append(nameRow);

        const subtitle = this.pinned
            ? _('Current location')
            : [city.admin1, city.countryCode].filter(Boolean).join(' · ');
        this.#subLabel = new Gtk.Label({
            label: subtitle,
            xalign: 0,
            ellipsize: Pango.EllipsizeMode.END,
            can_target: false,
            css_classes: ['dim-label', 'caption'],
            visible: Boolean(subtitle),
        });
        text.append(this.#subLabel);
        row.append(text);

        this.#trailing = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            valign: Gtk.Align.CENTER,
            halign: Gtk.Align.END,
        });
        this.#tempLabel = new Gtk.Label({
            label: EM_DASH,
            xalign: 1,
            halign: Gtk.Align.END,
            css_classes: ['city-temp'],
            can_target: false,
        });
        this.#timeLabel = new Gtk.Label({
            label: '',
            xalign: 1,
            halign: Gtk.Align.END,
            css_classes: ['dim-label', 'caption'],
            can_target: false,
        });
        this.#trailing.append(this.#tempLabel);
        this.#trailing.append(this.#timeLabel);
        row.append(this.#trailing);

        if (this.pinned) {
            this.#pinnedLabel = new Gtk.Label({
                label: _('Pinned'),
                valign: Gtk.Align.CENTER,
                css_classes: ['city-pinned-label'],
                can_target: false,
                visible: false,
            });
            row.append(this.#pinnedLabel);
        } else {
            this.#organizeControls = new Gtk.Box({
                orientation: Gtk.Orientation.HORIZONTAL,
                spacing: 4,
                valign: Gtk.Align.CENTER,
                visible: false,
            });

            const upLabel = fmt(_('Move {city} up'), { city: city.name });
            this.#upBtn = new Gtk.Button({
                icon_name: 'go-up-symbolic',
                valign: Gtk.Align.CENTER,
                tooltip_text: fmt(_('Move {city} up (Alt+Up)'), { city: city.name }),
                css_classes: ['city-move-btn'],
                visible: false,
            });
            setAccessibleLabel(this.#upBtn, upLabel);
            setPointerCursor(this.#upBtn, 'pointer');
            this.#upBtn.connect('clicked', () => this.#organize?.move(this, -1));
            this.#organizeControls.append(this.#upBtn);

            const downLabel = fmt(_('Move {city} down'), { city: city.name });
            this.#downBtn = new Gtk.Button({
                icon_name: 'go-down-symbolic',
                valign: Gtk.Align.CENTER,
                tooltip_text: fmt(_('Move {city} down (Alt+Down)'), { city: city.name }),
                css_classes: ['city-move-btn'],
                visible: false,
            });
            setAccessibleLabel(this.#downBtn, downLabel);
            setPointerCursor(this.#downBtn, 'pointer');
            this.#downBtn.connect('clicked', () => this.#organize?.move(this, 1));
            this.#organizeControls.append(this.#downBtn);

            const removeTip = fmt(_('Remove {city}'), { city: city.name });
            const trashImage = new Gtk.Image({ icon_name: 'user-trash-symbolic' });
            trashImage.set_pixel_size(14);
            this.#removePill = new Gtk.Button({
                child: trashImage,
                valign: Gtk.Align.CENTER,
                tooltip_text: removeTip,
                css_classes: ['city-remove-pill'],
                visible: false,
            });
            setAccessibleLabel(this.#removePill, removeTip);
            setPointerCursor(this.#removePill, 'pointer');
            this.#removePill.connect('clicked', () =>
                this.#bus.undo?.remove(this.city.id));
            this.#organizeControls.append(this.#removePill);
            row.append(this.#organizeControls);

            // One client-side vertical drag, claimed only in Organize mode
            // while the sidebar filter is empty.
            const drag = new Gtk.GestureDrag();
            drag.connect('drag-begin', (_g, _x, _y, seq) => {
                this.#dragLastY = 0;
                this.#dragInert = !this.#organize?.isEnabled();
                if (this.#dragInert) return;
                const sequence = seq ?? drag.get_last_updated_sequence();
                if (sequence)
                    drag.set_sequence_state(sequence, Gtk.EventSequenceState.CLAIMED);
                this.#organize.begin(this);
            });
            drag.connect('drag-update', (_g, _x, y) => {
                if (this.#dragInert) return;
                this.#dragLastY = y;
                this.#organize.update(this, y);
            });
            drag.connect('drag-end', (_g, _x, y) => {
                if (this.#dragInert) return;
                this.#dragInert = true;
                this.#organize.end(this, y ?? this.#dragLastY);
            });
            this.add_controller(drag);

            const motion = new Gtk.EventControllerMotion();
            motion.connect('enter', () => {
                if (this.#organize?.isEnabled())
                    setPointerCursor(this, 'all-scroll');
            });
            motion.connect('leave', () => {
                setPointerCursor(this, null);
            });
            this.add_controller(motion);
        }

        this.set_child(row);

        this.#unsubs.push(
            bus.on('forecast-updated', (id, data) => {
                if (this.#disposed || id !== this.city.id) return;
                this.#hydrate(data);
            }),
            bus.on('forecast-status', id => {
                if (this.#disposed || id !== this.city.id) return;
                const st = this.#bus.forecasts?.getState?.(this.city.id);
                if (!st?.data) this.#relabel();
            }),
            bus.on('forecasts-invalidated', () => {
                if (!this.#disposed) this.#relabel();
            }),
            bus.on('units-changed', () => {
                if (!this.#disposed) this.#relabel();
            }),
            bus.on('env-changed', () => {
                if (!this.#disposed) this.#refreshTime();
            }),
            bus.on('locale-props', () => {
                if (!this.#disposed) this.#refreshTime();
            }),
            bus.on('config-changed', kind => {
                if (this.#disposed) return;
                if (kind === 'animateIcons' || kind === 'animate')
                    this.#glyph.queue_draw();
                if (kind === 'hourFormat')
                    this.#refreshTime();
            }),
        );

        const cached = bus.forecasts?.getState?.(city.id);
        if (cached?.data) this.#hydrate(cached.data);
        else this.#relabel();
    }

    get alertLevel() {
        return this.#alertLevel;
    }

    get alertTooltip() {
        return this.#alertTooltip;
    }

    get tempText() {
        return this.#tempLabel.label;
    }

    get timeText() {
        return this.#timeLabel.label;
    }

    dispose() {
        this.#disposed = true;
        this.#stopTicker();
        for (const off of this.#unsubs.splice(0))
            off();
    }

    setOrganizeMode(on) {
        on = Boolean(on);
        this.#organizing = on;
        this.#trailing.set_visible(!on);
        this.#alertDot.set_visible(!on && this.#alertLevel > 0);

        if (this.pinned) {
            this.#pinnedLabel?.set_visible(on);
            return;
        }

        this.#handleLabel?.set_visible(on);
        this.#organizeControls?.set_visible(on);
        this.#upBtn?.set_visible(on);
        this.#downBtn?.set_visible(on);
        this.#removePill?.set_visible(on);
        if (!on) {
            this.setDragging(false);
            this.set_tooltip_text(null);
        }
        setPointerCursor(this, on && this.#organize?.isEnabled() ? 'all-scroll' : null);
    }

    updateReorderState({ index, total, filterActive }) {
        if (this.pinned) return;
        const disabledByFilter = Boolean(filterActive);
        const filterTip = _('Clear filter to reorder cities');

        this.#upBtn?.set_sensitive(!disabledByFilter && index > 0);
        this.#downBtn?.set_sensitive(!disabledByFilter && index >= 0 && index < total - 1);
        this.#upBtn?.set_tooltip_text(disabledByFilter
            ? filterTip
            : fmt(_('Move {city} up (Alt+Up)'), { city: this.city.name }));
        this.#downBtn?.set_tooltip_text(disabledByFilter
            ? filterTip
            : fmt(_('Move {city} down (Alt+Down)'), { city: this.city.name }));
        this.set_tooltip_text(this.#organizing && disabledByFilter ? filterTip : null);

        if (this.#organizing)
            setPointerCursor(this, disabledByFilter ? null : 'all-scroll');
    }

    setDragging(on) {
        this.set_opacity(on ? 0.35 : 1);
    }

    dragLabel() {
        const temp = this.#tempLabel.label;
        return temp && temp !== EM_DASH ? `${this.city.name}  ${temp}` : this.city.name;
    }

    #isH12() {
        const hf = this.#bus.config?.hourFormat;
        if (hf === '12h') return true;
        if (hf === '24h') return false;
        return Boolean(this.#bus.env?.h12 ?? this.#bus.locale?.h12 ?? false);
    }

    #hydrate(data) {
        const s = sceneFor(data.current?.code ?? null, data.current?.isDay);
        this.#glyphState = { scene: s.scene, night: s.night, variant: s.variant ?? null };
        this.#glyph.queue_draw();
        this.#relabel();
    }

    #relabel() {
        const state = this.#bus.forecasts?.getState?.(this.city.id);
        const data = state?.data ?? null;
        this.#tempLabel.label = data
            ? fmtTemp(data.current?.temp, this.#bus.config?.units)
            : EM_DASH;
        this.#refreshTime();
    }

    #refreshTime() {
        const state = this.#bus.forecasts?.getState?.(this.city.id);
        const data = state?.data ?? null;
        if (data) {
            const tzRef = data.tz ?? data;
            this.#timeLabel.label = fmtClock(cityWallMs(tzRef, clock.now()), this.#isH12());
        } else {
            this.#timeLabel.label = '';
        }
        this.#refreshAlerts(data);
    }

    #refreshAlerts(data) {
        for (const cls of ALERT_DOT_CLASSES)
            this.#alertDot.remove_css_class(cls);

        if (!data) {
            this.#alertLevel = 0;
            this.#alertTooltip = '';
            this.#alertDot.set_tooltip_text(null);
            this.#alertDot.set_visible(false);
            return;
        }

        const tzRef = data.tz ?? data;
        const nowIso = tzRef ? cityNowIso(tzRef, clock.now()) : null;
        const alerts = Array.isArray(data.alerts) ? data.alerts : [];
        const level = maxAlertLevel(alerts, nowIso);
        const active = activeAlerts(alerts, nowIso);

        if (level >= 1 && level <= 3) {
            const top = active
                .filter(a => Number.isFinite(a?.level) && a.level === level)
                .map(a => a.event || a.headline)
                .filter(Boolean);
            const primary = top[0] || _(SEVERITY_FALLBACK[level]);
            const extra = Math.max(0, active.length - 1);
            const tip = extra > 0
                ? fmt(ngettext('{event} (+{n} more)', '{event} (+{n} more)', extra),
                    { event: primary, n: extra })
                : primary;

            this.#alertLevel = level;
            this.#alertTooltip = tip;
            this.#alertDot.add_css_class(`adv-dot-s${level}`);
            this.#alertDot.set_tooltip_text(tip);
            setAccessibleLabel(this.#alertDot, tip);
            this.#alertDot.set_visible(!this.#organizing);
        } else {
            this.#alertLevel = 0;
            this.#alertTooltip = '';
            this.#alertDot.set_tooltip_text(null);
            this.#alertDot.set_visible(false);
        }
    }

    #stopTicker() {
        if (this.#ticker) {
            clock.clearInterval(this.#ticker);
            this.#ticker = 0;
        }
    }

    vfunc_map() {
        super.vfunc_map();
        if (!this.#ticker) {
            this.#ticker = clock.setInterval(20_000, () => {
                this.#refreshTime();
            });
            this.#refreshTime();
        }
    }

    vfunc_unmap() {
        this.#stopTicker();
        super.vfunc_unmap();
    }
});

export const SidebarView = GObject.registerClass({
    gTypeName: 'WSidebarView',
    Signals: {
        'city-activated': { param_types: [GObject.TYPE_STRING] },
        'organize-changed': { param_types: [GObject.TYPE_BOOLEAN] },
    },
}, class SidebarView extends Gtk.Box {
    #bus;
    #sidebarToolbar;
    #closeBtn;
    #filterBtn;
    #refreshBtn;
    #appMenuButton;
    #searchBar;
    #searchEntry;
    #sidebarList;
    #noMatchLabel;
    #listOverlay;
    #dropBar;
    #ghost;
    #ghostLabel;
    #addBtn;
    #doneBtn;
    #pinnedRow = null;
    #rows = new Map();
    #organizeAction = null;
    #filterAction = null;
    #moveUpAction = null;
    #moveDownAction = null;
    #organizeExitAction = null;
    #organizeMode = false;
    #collapsed = false;
    #closeAllowed = true;
    #filterOpen = false;
    #filterUserOverride = null; // null = follow default (>=6 cities or organize)
    #filterText = '';
    #dragState = null;
    #suspendSelectionSignal = false;
    #justSelectedId = null;
    #justSelectedIdle = 0;
    #unsubs = [];
    #disposed = false;

    constructor(bus, { menuModel = null } = {}) {
        super({
            orientation: Gtk.Orientation.VERTICAL,
            css_classes: ['sidebar-shell'],
        });
        this.#bus = bus;
        if (!bus.undo)
            bus.undo = new UndoController(bus);

        this.#sidebarToolbar = new Adw.HeaderBar({
            css_classes: ['sidebar-toolbar'],
            show_start_title_buttons: false,
            show_end_title_buttons: false,
        });
        this.#sidebarToolbar.set_title_widget(new Gtk.Label({
            label: _('WeatherGlass'),
            ellipsize: Pango.EllipsizeMode.END,
            css_classes: ['title'],
        }));

        // Packed end-most first so LTR order is: Filter | Refresh | Menu | [Close (narrow)]
        this.#closeBtn = new Gtk.Button({
            icon_name: 'window-close-symbolic',
            valign: Gtk.Align.CENTER,
            width_request: 44,
            height_request: 44,
            tooltip_text: _('Close (Ctrl+W)'),
            action_name: 'win.close',
            css_classes: ['flat', 'circular', 'sidebar-close'],
            visible: false,
        });
        setAccessibleLabel(this.#closeBtn, _('Close (Ctrl+W)'));
        this.#sidebarToolbar.pack_end(this.#closeBtn);

        this.#appMenuButton = new Gtk.MenuButton({
            icon_name: 'open-menu-symbolic',
            tooltip_text: _('Main menu'),
        });
        setAccessibleLabel(this.#appMenuButton, _('Main menu'));
        if (menuModel)
            this.#appMenuButton.set_menu_model(menuModel);
        this.#sidebarToolbar.pack_end(this.#appMenuButton);

        this.#refreshBtn = new Gtk.Button({
            icon_name: 'view-refresh-symbolic',
            tooltip_text: _('Refresh all (Ctrl+R)'),
            action_name: 'win.refresh',
        });
        setAccessibleLabel(this.#refreshBtn, _('Refresh all (Ctrl+R)'));
        this.#sidebarToolbar.pack_end(this.#refreshBtn);

        this.#filterBtn = new Gtk.ToggleButton({
            icon_name: 'system-search-symbolic',
            tooltip_text: _('Filter cities (Ctrl+F)'),
            action_name: 'win.filter',
        });
        setAccessibleLabel(this.#filterBtn, _('Filter cities'));
        this.#sidebarToolbar.pack_end(this.#filterBtn);

        this.append(this.#sidebarToolbar);

        // Quick Filter: Gtk.SearchBar + Gtk.SearchEntry.
        // Connect stop-search BEFORE set_child so Escape clears non-empty text
        // before closing the bar on a second Escape.
        this.#searchBar = new Gtk.SearchBar({
            css_classes: ['sidebar-filter'],
            show_close_button: false,
        });
        this.#searchEntry = new Gtk.SearchEntry({
            hexpand: true,
            placeholder_text: _('Filter cities'),
        });
        setAccessibleLabel(this.#searchEntry, _('Filter cities'));
        this.#searchEntry.connect('stop-search', () => {
            if (this.#searchEntry.text.length > 0) {
                this.#searchEntry.set_text('');
                GObject.signal_stop_emission_by_name(this.#searchEntry, 'stop-search');
            } else {
                this.#setFilterOpen(false, { user: true });
                this.#sidebarList.grab_focus();
            }
        });
        const entryKeys = new Gtk.EventControllerKey({
            propagation_phase: Gtk.PropagationPhase.CAPTURE,
        });
        entryKeys.connect('key-pressed', (_ctrl, keyval) => {
            if (keyval !== Gdk.KEY_Escape) return false;
            if (this.#searchEntry.text.length > 0) {
                this.#searchEntry.set_text('');
            } else {
                this.#setFilterOpen(false, { user: true });
                this.#sidebarList.grab_focus();
            }
            return true;
        });
        this.#searchEntry.add_controller(entryKeys);
        this.#searchEntry.connect('changed', () => this.#onFilterChanged());
        this.#searchBar.set_child(this.#searchEntry);
        this.#searchBar.connect('notify::search-mode-enabled', () => {
            const open = this.#searchBar.get_search_mode();
            if (open === this.#filterOpen) return;
            this.#filterOpen = open;
            if (!open && this.#searchEntry.text.length > 0)
                this.#searchEntry.set_text('');
            this.#syncFilterActionState();
        });
        this.append(this.#searchBar);

        this.#sidebarList = new Gtk.ListBox({ vexpand: true });
        this.#sidebarList.set_selection_mode(Gtk.SelectionMode.SINGLE);
        this.#sidebarList.add_css_class('navigation-sidebar');
        this.#sidebarList.set_filter_func(row => this.#matchesFilter(row));
        this.#sidebarList.set_header_func((row, before) => {
            if (before?.pinned) {
                if (!(row.get_header() instanceof Gtk.Separator)) {
                    row.set_header(new Gtk.Separator({
                        orientation: Gtk.Orientation.HORIZONTAL,
                        css_classes: ['sidebar-pinned-sep'],
                    }));
                }
            } else if (row.get_header()) {
                row.set_header(null);
            }
        });
        this.#noMatchLabel = new Gtk.Label({
            label: _('No matching cities'),
            css_classes: ['dim-label', 'caption'],
            margin_top: 24,
            margin_bottom: 24,
            halign: Gtk.Align.CENTER,
            valign: Gtk.Align.START,
            visible: false,
        });
        this.#sidebarList.set_placeholder(this.#noMatchLabel);

        this.#sidebarList.connect('row-selected', (_l, row) => {
            if (!row?.city || this.#suspendSelectionSignal) return;
            this.#clearJustSelected();
            this.#justSelectedId = row.city.id;
            // Clear on the next main-loop turn so only a synchronous
            // row-selected -> row-activated click pair is deduplicated,
            // never a later Enter/click after arrow-key selection + Alt+Left.
            this.#justSelectedIdle = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this.#justSelectedIdle = 0;
                this.#justSelectedId = null;
                return GLib.SOURCE_REMOVE;
            });
            this.#bus.config.setActiveCity(row.city.id);
            this.emit('city-activated', row.city.id);
        });
        this.#sidebarList.connect('row-activated', (_l, row) => {
            if (!row?.city || this.#suspendSelectionSignal) return;
            if (this.#justSelectedId === row.city.id) {
                this.#clearJustSelected();
                return;
            }
            this.#clearJustSelected();
            this.#bus.config.setActiveCity(row.city.id);
            this.emit('city-activated', row.city.id);
        });

        const listScroll = new Gtk.ScrolledWindow({ vexpand: true });
        listScroll.set_policy(Gtk.PolicyType.NEVER, Gtk.PolicyType.AUTOMATIC);
        listScroll.set_child(this.#sidebarList);

        // Organize drag rides an overlay OUTSIDE the scroller: the ghost/drop
        // bar float over the viewport while the row tree stays untouched.
        this.#listOverlay = new Gtk.Overlay({ vexpand: true });
        this.#listOverlay.set_child(listScroll);
        this.#dropBar = new Gtk.Box({
            css_classes: ['city-dropbar'],
            halign: Gtk.Align.FILL,
            valign: Gtk.Align.START,
            height_request: 2,
            can_target: false,
            visible: false,
        });
        this.#listOverlay.add_overlay(this.#dropBar);
        this.#ghost = new Gtk.Box({
            css_classes: ['city-drag-ghost'],
            halign: Gtk.Align.START,
            valign: Gtk.Align.START,
            can_target: false,
            visible: false,
        });
        this.#ghostLabel = new Gtk.Label({ label: '', valign: Gtk.Align.CENTER });
        this.#ghost.append(this.#ghostLabel);
        this.#listOverlay.add_overlay(this.#ghost);
        this.append(this.#listOverlay);

        const sidebarBottom = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 6,
            margin_top: 6, margin_bottom: 8,
            margin_start: 8, margin_end: 8,
            css_classes: ['sidebar-footer'],
        });
        this.#addBtn = new Gtk.Button({
            label: _('+ Add City'),
            hexpand: true,
            action_name: 'win.add-city',
            css_classes: ['flat', 'sidebar-add'],
        });
        sidebarBottom.append(this.#addBtn);

        this.#doneBtn = new Gtk.Button({
            label: _('Done'),
            hexpand: true,
            action_name: 'win.organize-exit',
            css_classes: ['sidebar-done'],
            visible: false,
        });
        sidebarBottom.append(this.#doneBtn);
        this.append(sidebarBottom);

        this.#installLocalShortcuts();

        if (typeof bus.on === 'function') {
            this.#unsubs.push(
                bus.on('location-changed', () => {
                    if (!this.#disposed) this.#syncPinnedRow();
                }),
                bus.on('cities-changed', () => {
                    if (!this.#disposed) this.sync();
                }),
            );
        }
    }

    get organizing() {
        return this.#organizeMode;
    }

    get filterText() {
        return this.#filterText;
    }

    #clearJustSelected() {
        this.#justSelectedId = null;
        if (this.#justSelectedIdle) {
            GLib.Source.remove(this.#justSelectedIdle);
            this.#justSelectedIdle = 0;
        }
    }

    clearPendingActivation() {
        this.#clearJustSelected();
    }

    dispose() {
        if (this.#disposed) return;
        this.#disposed = true;
        this.#clearJustSelected();
        this.#dragState = null;
        for (const off of this.#unsubs.splice(0))
            off();
        if (this.#pinnedRow) {
            this.#pinnedRow.dispose();
            this.#pinnedRow.parent?.remove(this.#pinnedRow);
            this.#pinnedRow = null;
        }
        for (const row of this.#rows.values()) {
            row.dispose();
            row.parent?.remove(row);
        }
        this.#rows.clear();
    }

    /** Register sidebar-owned actions on `window` (design-doc.md §4.10 & §4.12). */
    installActions(window) {
        this.#organizeAction = new Gio.SimpleAction({
            name: 'organize',
            state: new GLib.Variant('b', this.#organizeMode),
        });
        this.#organizeAction.connect('activate', a =>
            this.#setOrganizeMode(!a.state.get_boolean()));
        window.add_action(this.#organizeAction);

        this.#organizeExitAction = new Gio.SimpleAction({
            name: 'organize-exit',
            enabled: this.#organizeMode,
        });
        this.#organizeExitAction.connect('activate', () =>
            this.#setOrganizeMode(false));
        window.add_action(this.#organizeExitAction);

        this.#filterAction = new Gio.SimpleAction({
            name: 'filter',
            state: new GLib.Variant('b', this.#filterOpen),
        });
        this.#filterAction.connect('activate', a => {
            const next = !a.state.get_boolean();
            this.#setFilterOpen(next, { user: true, focus: next });
        });
        window.add_action(this.#filterAction);

        this.#moveUpAction = new Gio.SimpleAction({
            name: 'move-city-up',
            enabled: false,
        });
        this.#moveUpAction.connect('activate', () => this.#moveTargetCity(-1));
        window.add_action(this.#moveUpAction);

        this.#moveDownAction = new Gio.SimpleAction({
            name: 'move-city-down',
            enabled: false,
        });
        this.#moveDownAction.connect('activate', () => this.#moveTargetCity(1));
        window.add_action(this.#moveDownAction);

        this.#updateActionStates();
    }

    #syncCloseButton() {
        this.#closeBtn?.set_visible(this.#collapsed && this.#closeAllowed);
    }

    setCollapsed(collapsed) {
        this.#collapsed = Boolean(collapsed);
        if (this.#collapsed)
            this.add_css_class('narrow');
        else
            this.remove_css_class('narrow');
        this.#syncCloseButton();
    }

    setCloseAllowed(allowed) {
        this.#closeAllowed = Boolean(allowed);
        this.#syncCloseButton();
    }

    selectCity(id) {
        this.#suspendSelectionSignal = true;
        this.#sidebarList.select_row(id ? this.rowFor(id) : null);
        this.#suspendSelectionSignal = false;
    }

    rowFor(id) {
        if (!id) return null;
        if (id === MY_LOCATION_ID) return this.#pinnedRow;
        return this.#rows.get(id) ?? null;
    }

    sync() {
        this.#syncPinnedRow({ rebuild: false });

        const cities = this.#bus.config.cities;
        const focusedRow = this.#focusedCityRow();
        const focusedId = focusedRow && !focusedRow.pinned ? focusedRow.city.id : null;
        const selectedId = this.#sidebarList.get_selected_row()?.city?.id ?? null;

        for (const city of cities) {
            const existing = this.#rows.get(city.id);
            if (!existing) {
                const row = new CityRow(this.#bus, city, this.#organizeController());
                this.#sidebarList.append(row);
                this.#rows.set(city.id, row);
            } else {
                existing.city = city;
            }
        }
        for (const [id, row] of [...this.#rows]) {
            if (cities.some(c => c.id === id)) continue;
            row.dispose();
            row.parent?.remove(row);
            this.#rows.delete(id);
        }

        const offset = this.#pinnedRow ? 1 : 0;
        let reordered = false;
        cities.forEach((c, i) => {
            const row = this.#rows.get(c.id);
            const targetIdx = offset + i;
            if (row && this.#rowIndexOf(row) !== targetIdx) {
                // Reinsert from unparented: insert() on a live row reorders
                // siblings but leaves its old allocation behind as whitespace.
                this.#sidebarList.remove(row);
                this.#sidebarList.insert(row, targetIdx);
                reordered = true;
            }
        });

        for (const row of this.#rows.values())
            row.setOrganizeMode(this.#organizeMode);
        this.#pinnedRow?.setOrganizeMode(this.#organizeMode);
        this.#updateReorderStates();

        if (!cities.length && this.#organizeMode)
            this.#setOrganizeMode(false);

        if (reordered) {
            if (selectedId)
                this.selectCity(selectedId);
            if (focusedId)
                this.#rows.get(focusedId)?.grab_focus();
        }

        this.#syncDefaultFilterVisibility();
        this.#sidebarList.invalidate_filter();
        this.#sidebarList.invalidate_headers();
        this.#updateNoMatchPlaceholder();
        this.#updateActionStates();
    }

    #syncPinnedRow({ rebuild = true } = {}) {
        const locCity = this.#bus.location?.city?.() ?? null;
        const wasSelected = this.#pinnedRow !== null
            && this.#sidebarList.get_selected_row() === this.#pinnedRow;

        if (!locCity) {
            if (this.#pinnedRow) {
                this.#pinnedRow.dispose();
                this.#pinnedRow.parent?.remove(this.#pinnedRow);
                this.#pinnedRow = null;
                this.#sidebarList.invalidate_headers();
                this.#updateNoMatchPlaceholder();
            }
            return;
        }

        if (this.#pinnedRow && !rebuild) {
            // Ensure pinned row remains index 0 if already present.
            if (this.#rowIndexOf(this.#pinnedRow) !== 0) {
                this.#sidebarList.remove(this.#pinnedRow);
                this.#sidebarList.prepend(this.#pinnedRow);
            }
            this.#pinnedRow.setOrganizeMode(this.#organizeMode);
            this.#sidebarList.invalidate_headers();
            return;
        }

        if (this.#pinnedRow) {
            this.#pinnedRow.dispose();
            this.#pinnedRow.parent?.remove(this.#pinnedRow);
            this.#pinnedRow = null;
        }

        const pinned = new CityRow(this.#bus, { ...locCity, pinned: true }, null);
        pinned.setOrganizeMode(this.#organizeMode);
        this.#pinnedRow = pinned;
        this.#sidebarList.prepend(pinned);
        if (wasSelected || this.#bus.config?.activeCityId === MY_LOCATION_ID)
            this.selectCity(MY_LOCATION_ID);

        this.#sidebarList.invalidate_filter();
        this.#sidebarList.invalidate_headers();
        this.#updateNoMatchPlaceholder();
    }

    #installLocalShortcuts() {
        const controller = new Gtk.ShortcutController();
        controller.set_scope(Gtk.ShortcutScope.LOCAL);
        controller.add_shortcut(new Gtk.Shortcut({
            trigger: Gtk.ShortcutTrigger.parse_string('Escape'),
            action: Gtk.NamedAction.new('win.organize-exit'),
        }));
        this.add_controller(controller);
    }

    #matchesFilter(row) {
        if (!this.#filterText) return true;
        const q = this.#filterText.toLowerCase();
        const city = row?.city;
        if (!city) return false;
        const fields = [city.name, city.admin1, city.country, city.countryCode];
        if (row.pinned) {
            if (!city.name) fields.push(_('My location'));
            fields.push(_('Current location'));
        }
        return fields.some(f => typeof f === 'string' && f.toLowerCase().includes(q));
    }

    #onFilterChanged() {
        this.#filterText = this.#searchEntry.text.trim();
        this.#sidebarList.invalidate_filter();
        this.#sidebarList.invalidate_headers();
        this.#updateNoMatchPlaceholder();
        this.#updateReorderStates();
        this.#updateActionStates();
    }

    #updateNoMatchPlaceholder() {
        if (!this.#filterText) {
            this.#noMatchLabel.set_visible(false);
            return;
        }
        let matches = 0;
        if (this.#pinnedRow && this.#matchesFilter(this.#pinnedRow))
            matches++;
        for (const row of this.#rows.values()) {
            if (this.#matchesFilter(row)) {
                matches++;
                break;
            }
        }
        this.#noMatchLabel.set_visible(matches === 0);
    }

    #setFilterOpen(open, { user = false, focus = false } = {}) {
        open = Boolean(open);
        if (user)
            this.#filterUserOverride = open;
        this.#filterOpen = open;
        if (!open && this.#searchEntry.text.length > 0)
            this.#searchEntry.set_text('');
        if (this.#searchBar.get_search_mode() !== open)
            this.#searchBar.set_search_mode(open);
        this.#syncFilterActionState();
        if (open && focus)
            this.#searchEntry.grab_focus();
    }

    #syncFilterActionState() {
        if (this.#filterAction
            && this.#filterAction.state.get_boolean() !== this.#filterOpen) {
            this.#filterAction.state = new GLib.Variant('b', this.#filterOpen);
        }
    }

    #syncDefaultFilterVisibility() {
        const count = this.#bus.config.cities.length;
        const shouldShowByDefault = this.#organizeMode || count >= FILTER_DEFAULT_THRESHOLD;
        if (this.#organizeMode) {
            if (!this.#filterOpen && this.#filterUserOverride !== false)
                this.#setFilterOpen(true);
            return;
        }
        if (this.#filterUserOverride !== null) {
            // Reset override once default catches up so later transitions behave naturally.
            if (this.#filterUserOverride === shouldShowByDefault)
                this.#filterUserOverride = null;
            return;
        }
        if (this.#filterText) return;
        if (this.#filterOpen !== shouldShowByDefault)
            this.#setFilterOpen(shouldShowByDefault);
    }

    #focusedCityRow() {
        const root = this.get_root?.();
        let w = root?.get_focus?.() ?? null;
        while (w && w !== this.#sidebarList) {
            if (w instanceof CityRow) return w;
            w = w.get_parent?.() ?? null;
        }
        return null;
    }

    #moveTargetCity(delta) {
        if (!this.#organizeMode || this.#filterText) return false;
        const focused = this.#focusedCityRow();
        const selected = this.#sidebarList.get_selected_row();
        const target = focused
            ?? (selected instanceof CityRow ? selected : null)
            ?? this.rowFor(this.#bus.config.activeCityId);
        if (!target || target.pinned) return false;
        return this.#moveRow(target, delta);
    }

    #moveRow(row, delta) {
        if (!this.#organizeMode || this.#filterText || !row || row.pinned)
            return false;
        const id = row.city.id;
        const moved = this.#bus.config.moveCity(id, delta);
        if (!moved) return false;
        this.sync();
        const movedRow = this.#rows.get(id);
        if (movedRow)
            movedRow.grab_focus();
        this.#updateActionStates();
        return true;
    }

    #updateReorderStates() {
        const cities = this.#bus.config.cities;
        const total = cities.length;
        const filterActive = this.#filterText.length > 0;
        cities.forEach((c, index) => {
            this.#rows.get(c.id)?.updateReorderState({ index, total, filterActive });
        });
    }

    #updateActionStates() {
        const hasCities = this.#bus.config.cities.length > 0;
        const canReorder = this.#organizeMode && !this.#filterText && hasCities;
        this.#organizeAction?.set_enabled(hasCities);
        this.#organizeExitAction?.set_enabled(this.#organizeMode);
        this.#moveUpAction?.set_enabled(canReorder);
        this.#moveDownAction?.set_enabled(canReorder);
    }

    #rowIndexOf(row) {
        let i = 0;
        for (let c = this.#sidebarList.get_first_child(); c; c = c.get_next_sibling()) {
            if (c === row) return i;
            i++;
        }
        return -1;
    }

    #setOrganizeMode(on) {
        on = !!on;
        const changed = this.#organizeMode !== on;
        this.#organizeMode = on;
        if (this.#organizeAction
            && this.#organizeAction.state.get_boolean() !== on)
            this.#organizeAction.state = new GLib.Variant('b', on);
        if (this.#appMenuButton) {
            const innerBtn = this.#appMenuButton.get_first_child?.();
            if (on) {
                this.#appMenuButton.add_css_class('organize-active');
                innerBtn?.add_css_class?.('organize-active');
            } else {
                this.#appMenuButton.remove_css_class('organize-active');
                innerBtn?.remove_css_class?.('organize-active');
            }
        }
        this.#addBtn.set_visible(!on);
        this.#doneBtn.set_visible(on);

        if (on) {
            // Entering Organize always surfaces the filter bar (unless the user
            // explicitly closes it afterwards via Escape/toggle).
            this.#filterUserOverride = null;
            this.#setFilterOpen(true);
        } else {
            this.#ghost?.set_visible(false);
            this.#dropBar?.set_visible(false);
            this.#dragState?.row.setDragging(false);
            this.#dragState = null;
            this.#filterUserOverride = null;
            this.#syncDefaultFilterVisibility();
        }

        for (const row of this.#rows.values())
            row.setOrganizeMode(on);
        this.#pinnedRow?.setOrganizeMode(on);
        this.#updateReorderStates();
        this.#updateActionStates();
        if (changed)
            this.emit('organize-changed', on);
    }

    #organizeController() {
        return {
            isEnabled: () => this.#organizeMode && !this.#filterText,
            begin: row => this.#beginCityDrag(row),
            update: (row, dy) => this.#updateCityDrag(row, dy),
            end: (row, dy) => this.#endCityDrag(row, dy),
            move: (row, delta) => this.#moveRow(row, delta),
        };
    }

    #beginCityDrag(row) {
        if (!this.#organizeMode || this.#filterText || row.pinned) return;
        const cities = this.#bus.config.cities;
        const from = cities.findIndex(c => c.id === row.city.id);
        if (from < 0) return;
        const rowH = row.get_height() >= 24 ? row.get_height() : 48;
        const translated = row.translate_coordinates(this.#listOverlay, 0, 0);
        const startY = translated?.[0] ? translated[2] : from * rowH;
        this.#dragState = { row, from, to: from, rowH, startY };
        row.setDragging(true);
        this.#ghostLabel.label = row.dragLabel();
        this.#ghost.set_size_request(-1, Math.max(rowH - 6, 24));
        this.#ghost.set_margin_top(Math.max(0, Math.round(startY)));
        this.#ghost.set_visible(true);
        this.#positionDropBar(from, from);
    }

    #dragTarget(dy) {
        const state = this.#dragState;
        const count = this.#bus.config.cities.length;
        const steps = Math.sign(dy) * Math.floor(Math.abs(dy) / state.rowH);
        return Math.max(0, Math.min(count - 1, state.from + steps));
    }

    #positionDropBar(from, to) {
        const cities = this.#bus.config.cities;
        const target = this.#rows.get(cities[to]?.id);
        if (!target) {
            this.#dropBar.set_visible(false);
            return;
        }
        const translated = target.translate_coordinates(this.#listOverlay, 0, 0);
        if (!translated?.[0]) {
            this.#dropBar.set_visible(false);
            return;
        }
        this.#dropBar.set_margin_top(Math.round(
            translated[2] + (to > from ? target.get_height() : 0)));
        this.#dropBar.set_visible(true);
    }

    #updateCityDrag(row, dy) {
        const state = this.#dragState;
        if (!state || state.row !== row) return;
        state.to = this.#dragTarget(dy);
        this.#ghost.set_margin_top(Math.max(0,
            Math.round(state.startY + dy - state.rowH / 3)));
        this.#positionDropBar(state.from, state.to);
    }

    #endCityDrag(row, dy) {
        const state = this.#dragState;
        this.#ghost.set_visible(false);
        this.#dropBar.set_visible(false);
        row.setDragging(false);
        this.#dragState = null;
        if (!state || state.row !== row || this.#filterText) return;
        const to = Math.max(0, Math.min(
            this.#bus.config.cities.length - 1,
            state.from + Math.sign(dy) * Math.floor(Math.abs(dy) / state.rowH)));
        if (to !== state.from)
            this.#bus.config.moveCityTo(row.city.id, to);
    }
});
