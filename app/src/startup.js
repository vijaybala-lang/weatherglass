// startup.js — S6 startup milestone marks (process-start, window-mapped,
// first-content). Emits 'startup-mark' on the attached bus and optionally
// writes `WG-MARK <name> <monoUs> <json>` to stderr when
// WEATHERGLASS_STARTUP_MARKS=1.

import GLib from 'gi://GLib?version=2.0';
import { clock } from './clock.js';

let _marks = [];
let _bus = null;

export function setStartupBus(bus) {
    _bus = bus ?? null;
}

export function mark(name, detail = {}) {
    const cleanDetail = detail && typeof detail === 'object' ? { ...detail } : {};
    const monoUs = clock.monoUs();
    const entry = { ...cleanDetail, name: String(name), monoUs };
    _marks.push(entry);
    if (GLib.getenv('WEATHERGLASS_STARTUP_MARKS') === '1')
        printerr(`WG-MARK ${entry.name} ${monoUs} ${JSON.stringify(cleanDetail)}`);
    if (_bus)
        _bus.emit('startup-mark', entry.name, cleanDetail);
    return { ...entry };
}

export function marks() {
    return _marks.map(m => ({ ...m }));
}

export function resetMarks() {
    _marks = [];
}
