// store.js — Config v2 JSON-backed settings + multi-city store for WeatherGlass.
// Stored at $XDG_CONFIG_HOME/weatherglass/config.json (or an explicit path via
// the S3 test seam). Pure schema helpers (migrate, sanitize, cityKey) are
// exported alongside frozen ENUMS, RANGES and DEFAULTS tables.

import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import { logw, logerr } from './weather.js';

const APP_DIR = 'weatherglass';
const FILE_NAME = 'config.json';
const SAVE_DEBOUNCE_MS = 400;
const MY_LOCATION_ID = '@me';

export const CONFIG_VERSION = 2;

export const ENUMS = Object.freeze({
    units: Object.freeze(['metric', 'imperial']),
    hourFormat: Object.freeze(['auto', '12h', '24h']),
    refreshMinutes: Object.freeze([5, 10, 15, 30, 60]),
    backdropStyle: Object.freeze(['animated', 'solid', 'accent']),
    skyFloorScene: Object.freeze(['auto', 'hills', 'beach', 'chalet', 'koi', 'frogs']),
    hourlyView: Object.freeze(['chart', 'rich-pills', 'gauge-pills']),
    conditionStrip: Object.freeze(['icons', 'pills', 'off']),
    textEmphasis: Object.freeze(['normal', 'bold', 'large', 'both']),
    provider: Object.freeze(['open-meteo', 'met-norway', 'noaa-nws']),
    omModel: Object.freeze([
        'best_match',
        'ecmwf_ifs',
        'ecmwf_ifs025',
        'icon_seamless',
        'gfs_seamless',
        'gem_global',
        'jma_seamless',
        'ukmo_global_deterministic_10km',
    ]),
});

export const RANGES = Object.freeze({
    windyThresholdKmh: Object.freeze({ min: 0, max: 120 }),
});

export const WINDOW_BOUNDS = Object.freeze({
    width: Object.freeze({ min: 360, max: 8192 }),
    height: Object.freeze({ min: 480, max: 8192 }),
});

export const DEFAULTS = Object.freeze({
    autoLocation: false,
    units: 'metric',
    hourFormat: 'auto',
    refreshMinutes: 15,
    windyThresholdKmh: 30,
    backdropStyle: 'animated',
    animateSky: true,
    animateIcons: true,
    skyFloor: false,
    skyFloorScene: 'auto',
    hourlyView: 'chart',
    conditionStrip: 'icons',
    textEmphasis: 'normal',
    textEmboss: true,
    provider: 'open-meteo',
    omModel: 'best_match',
    window: Object.freeze({
        width: 1040,
        height: 740,
        maximized: false,
    }),
});

export const DEFAULT_CITIES = Object.freeze([
    Object.freeze({
        name: 'Bengaluru', admin1: 'Karnataka', country: 'India', countryCode: 'IN',
        latitude: 12.9716, longitude: 77.5946, timezone: 'Asia/Kolkata',
    }),
    Object.freeze({
        name: 'San Francisco', admin1: 'California', country: 'United States', countryCode: 'US',
        latitude: 37.7749, longitude: -122.4194, timezone: 'America/Los_Angeles',
    }),
    Object.freeze({
        name: 'London', admin1: 'England', country: 'United Kingdom', countryCode: 'GB',
        latitude: 51.5072, longitude: -0.1276, timezone: 'Europe/London',
    }),
    Object.freeze({
        name: 'Tokyo', admin1: 'Tokyo', country: 'Japan', countryCode: 'JP',
        latitude: 35.6895, longitude: 139.6917, timezone: 'Asia/Tokyo',
    }),
]);

const textEncoder = new TextEncoder();
const textDecoderStrict = new TextDecoder('utf-8', { fatal: true });

function defaultNow() {
    return Math.floor(GLib.get_real_time() / 1000);
}

function defaultUuid() {
    return GLib.uuid_string_random();
}

function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function clampInt(val, { min, max }, fallback) {
    if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
    return Math.min(max, Math.max(min, Math.round(val)));
}

function utcStamp(wallMs) {
    const sec = Math.floor((typeof wallMs === 'number' && Number.isFinite(wallMs)
        ? wallMs : defaultNow()) / 1000);
    const dt = GLib.DateTime.new_from_unix_utc(sec);
    return dt ? dt.format('%Y%m%dT%H%M%SZ') : '00000000T000000Z';
}

function cloneDefaultScalars() {
    const out = {};
    for (const [key, defVal] of Object.entries(DEFAULTS))
        out[key] = key === 'window' ? { ...defVal } : defVal;
    return out;
}

function defaultConfig(uuid = defaultUuid) {
    const cities = DEFAULT_CITIES.map(c => ({ id: uuid(), ...c }));
    return {
        version: CONFIG_VERSION,
        cities,
        activeCityId: cities[0]?.id ?? '',
        ...cloneDefaultScalars(),
    };
}

function sanitizeWindow(rawWin) {
    const def = DEFAULTS.window;
    if (!isPlainObject(rawWin)) return { ...def };
    return {
        width: clampInt(rawWin.width, WINDOW_BOUNDS.width, def.width),
        height: clampInt(rawWin.height, WINDOW_BOUNDS.height, def.height),
        maximized: typeof rawWin.maximized === 'boolean' ? rawWin.maximized : def.maximized,
    };
}

function isValidLatLon(lat, lon) {
    return typeof lat === 'number' && Number.isFinite(lat) && lat >= -90 && lat <= 90
        && typeof lon === 'number' && Number.isFinite(lon) && lon >= -180 && lon <= 180;
}

function nextUniqueId(uuid, seenIds) {
    for (let i = 0; i < 64; i++) {
        const candidate = String(uuid());
        if (candidate && candidate !== MY_LOCATION_ID && !seenIds.has(candidate))
            return candidate;
    }
    let fallback;
    do {
        fallback = GLib.uuid_string_random();
    } while (seenIds.has(fallback) || fallback === MY_LOCATION_ID);
    return fallback;
}

function sanitizeCityEntry(raw, uuid, seenIds, seenKeys) {
    if (!isPlainObject(raw)) return null;
    if (typeof raw.name !== 'string') return null;
    const name = raw.name.trim();
    if (!name) return null;
    if (!isValidLatLon(raw.latitude, raw.longitude)) return null;

    const key = cityKey(raw.latitude, raw.longitude);
    if (!key || seenKeys.has(key)) return null;
    seenKeys.add(key);

    let id = typeof raw.id === 'string' ? raw.id : '';
    if (!id || id === MY_LOCATION_ID || seenIds.has(id))
        id = nextUniqueId(uuid, seenIds);
    seenIds.add(id);

    return {
        id,
        name,
        admin1: typeof raw.admin1 === 'string' ? raw.admin1 : '',
        country: typeof raw.country === 'string' ? raw.country : '',
        countryCode: typeof raw.countryCode === 'string' ? raw.countryCode : '',
        latitude: raw.latitude,
        longitude: raw.longitude,
        timezone: typeof raw.timezone === 'string' ? raw.timezone : '',
    };
}

// Coordinate-rounded duplicate identity (3 decimal places, ~110 m).
export function cityKey(latitude, longitude) {
    if (typeof latitude !== 'number' || !Number.isFinite(latitude)
        || typeof longitude !== 'number' || !Number.isFinite(longitude))
        return '';
    const rLat = Math.round(latitude * 1000) || 0;
    const rLon = Math.round(longitude * 1000) || 0;
    return `${rLat},${rLon}`;
}

// Pure v1 -> v2 migration. Never mutates `raw` and never throws.
export function migrate(raw) {
    if (!isPlainObject(raw))
        return { version: CONFIG_VERSION, ...cloneDefaultScalars() };

    if (typeof raw.version === 'number' && Number.isFinite(raw.version)
        && raw.version >= CONFIG_VERSION) {
        const out = { ...raw };
        if (Array.isArray(raw.cities))
            out.cities = raw.cities.map(c => (isPlainObject(c) ? { ...c } : c));
        if (isPlainObject(raw.window))
            out.window = { ...raw.window };
        return out;
    }

    const out = { ...raw, version: CONFIG_VERSION };
    if (out.backdropStyle === undefined)
        out.backdropStyle = raw.sky === false ? 'accent' : 'animated';
    if (out.animateSky === undefined)
        out.animateSky = raw.animate === false ? false : true;
    if (out.animateIcons === undefined)
        out.animateIcons = raw.animate === false ? false : true;
    delete out.sky;
    delete out.animate;

    for (const [key, defVal] of Object.entries(DEFAULTS)) {
        if (out[key] === undefined)
            out[key] = key === 'window' ? { ...defVal } : defVal;
    }

    if (Array.isArray(raw.cities)) {
        out.cities = raw.cities.map(c => (isPlainObject(c)
            ? { ...c, timezone: typeof c.timezone === 'string' ? c.timezone : '' }
            : c));
    }
    return out;
}

// Total, never-throws, table-driven config sanitizer.
export function sanitize(raw, { uuid = defaultUuid } = {}) {
    const genUuid = typeof uuid === 'function' ? uuid : defaultUuid;
    try {
        if (!isPlainObject(raw)) return defaultConfig(genUuid);

        const src = (raw.version === 1 || raw.version === undefined) ? migrate(raw) : raw;
        const cfg = defaultConfig(genUuid);
        cfg.version = CONFIG_VERSION;

        for (const [key, defVal] of Object.entries(DEFAULTS)) {
            const val = src[key];
            if (key === 'window') {
                cfg.window = sanitizeWindow(val);
            } else if (key in ENUMS) {
                cfg[key] = ENUMS[key].includes(val) ? val : defVal;
            } else if (key in RANGES) {
                cfg[key] = clampInt(val, RANGES[key], defVal);
            } else if (typeof defVal === 'boolean') {
                cfg[key] = typeof val === 'boolean' ? val : defVal;
            } else {
                cfg[key] = typeof val === typeof defVal ? val : defVal;
            }
        }

        if (Array.isArray(src.cities)) {
            const seenIds = new Set();
            const seenKeys = new Set();
            const cities = [];
            for (const entry of src.cities) {
                const clean = sanitizeCityEntry(entry, genUuid, seenIds, seenKeys);
                if (clean) cities.push(clean);
            }
            cfg.cities = cities;
        }

        const rawActive = src.activeCityId;
        if (rawActive === MY_LOCATION_ID && cfg.autoLocation) {
            cfg.activeCityId = MY_LOCATION_ID;
        } else if (typeof rawActive === 'string' && cfg.cities.some(c => c.id === rawActive)) {
            cfg.activeCityId = rawActive;
        } else {
            cfg.activeCityId = cfg.cities[0]?.id ?? '';
        }

        return cfg;
    } catch {
        return defaultConfig(genUuid);
    }
}

export class Config {
    #file;
    #bus;
    #cfg;
    #now;
    #uuid;
    #dirty = false;
    #dirtyTimer = 0;
    #loadNotice = null;
    #saveError = null;
    #saveFailedEmitted = false;
    #v1BackupBytes = null;

    constructor(bus, { path = null, now = defaultNow, uuid = defaultUuid } = {}) {
        this.#bus = bus;
        this.#now = typeof now === 'function' ? now : defaultNow;
        this.#uuid = typeof uuid === 'function' ? uuid : defaultUuid;

        if (typeof path === 'string' && path.length > 0) {
            this.#file = Gio.File.new_for_path(path);
            const parent = this.#file.get_parent();
            if (parent) GLib.mkdir_with_parents(parent.get_path(), 0o700);
        } else {
            const confRoot = GLib.getenv('XDG_CONFIG_HOME')
                || GLib.build_filenamev([GLib.get_home_dir(), '.config']);
            const dirPath = GLib.build_filenamev([confRoot, APP_DIR]);
            GLib.mkdir_with_parents(dirPath, 0o700);
            this.#file = Gio.File.new_for_path(dirPath).get_child(FILE_NAME);
        }

        this.#cfg = this.#loadOrSeed();

        // Coalesce rapid mutations into one disk write.
        this.#bus?.on?.('config-changed', () => {
            if (this.#dirty) this.#scheduleSave();
        });
        if (this.#dirty) this.#scheduleSave();
    }

    #loadOrSeed() {
        const path = this.#file.get_path();
        if (!GLib.file_test(path, GLib.FileTest.EXISTS)) {
            const seeded = defaultConfig(this.#uuid);
            this.#writeNow(seeded);
            return seeded;
        }

        let rawBytes;
        let parsed;
        try {
            const [ok, contents] = GLib.file_get_contents(path);
            if (!ok) throw new Error('unable to read config file');
            rawBytes = contents;
            const decoded = textDecoderStrict.decode(contents);
            parsed = JSON.parse(decoded);
            if (!isPlainObject(parsed))
                throw new Error('config root must be a JSON object');
        } catch (e) {
            const backupPath = `${path}.corrupt.${utcStamp(this.#now())}`;
            try {
                this.#file.move(Gio.File.new_for_path(backupPath),
                    Gio.FileCopyFlags.OVERWRITE, null, null);
            } catch (moveErr) {
                logerr(moveErr, 'backing up corrupt config');
            }
            this.#loadNotice = { kind: 'corrupt-backup', backupPath };
            logw(`config unreadable (${e.message}); backed up to ${backupPath} and seeded defaults`);
            const seeded = defaultConfig(this.#uuid);
            this.#writeNow(seeded);
            return seeded;
        }

        if (typeof parsed.version === 'number' && Number.isFinite(parsed.version)
            && parsed.version > CONFIG_VERSION) {
            const vTag = Number.isInteger(parsed.version)
                ? String(parsed.version) : String(Math.trunc(parsed.version));
            const bakPath = `${path}.v${vTag}.bak`;
            try {
                this.#file.copy(Gio.File.new_for_path(bakPath),
                    Gio.FileCopyFlags.OVERWRITE, null, null);
            } catch (copyErr) {
                logerr(copyErr, 'backing up future config');
            }
            return sanitize(parsed, { uuid: this.#uuid });
        }

        if (parsed.version === 1 || parsed.version === undefined) {
            this.#v1BackupBytes = rawBytes;
            this.#dirty = true;
            return sanitize(migrate(parsed), { uuid: this.#uuid });
        }

        return sanitize(parsed, { uuid: this.#uuid });
    }

    // --- Typed getters (PRD 7.1) ---------------------------------------------
    get version() { return CONFIG_VERSION; }
    get cities() { return this.#cfg.cities.map(c => ({ ...c })); }
    get activeCityId() { return this.#cfg.activeCityId; }
    get autoLocation() { return this.#cfg.autoLocation; }
    get units() { return this.#cfg.units; }
    get hourFormat() { return this.#cfg.hourFormat; }
    get refreshMinutes() { return this.#cfg.refreshMinutes; }
    get refreshChoices() { return [...ENUMS.refreshMinutes]; }
    get windyThresholdKmh() { return this.#cfg.windyThresholdKmh; }
    get backdropStyle() { return this.#cfg.backdropStyle; }
    get animateSky() { return this.#cfg.animateSky; }
    get animateIcons() { return this.#cfg.animateIcons; }
    get skyFloor() { return this.#cfg.skyFloor; }
    get skyFloorScene() { return this.#cfg.skyFloorScene; }
    get hourlyView() { return this.#cfg.hourlyView; }
    get conditionStrip() { return this.#cfg.conditionStrip; }
    get textEmphasis() { return this.#cfg.textEmphasis; }
    get textEmboss() { return this.#cfg.textEmboss; }
    get provider() { return this.#cfg.provider; }
    get omModel() { return this.#cfg.omModel; }
    get window() { return { ...this.#cfg.window }; }
    get loadNotice() { return this.#loadNotice ? { ...this.#loadNotice } : null; }
    get saveError() { return this.#saveError; }

    // --- Deprecated v1 compatibility wrappers (removed in integration) -------
    get sky() { return this.#cfg.backdropStyle !== 'accent'; }
    get animate() { return this.#cfg.animateSky || this.#cfg.animateIcons; }

    setSky(on) {
        return this.set('backdropStyle', on ? 'animated' : 'accent');
    }

    setAnimate(on) {
        on = !!on;
        if (this.#cfg.animateSky === on && this.#cfg.animateIcons === on) return false;
        this.#cfg.animateSky = on;
        this.#cfg.animateIcons = on;
        this.#markChanged('animate');
        return true;
    }

    // --- Generic key accessors -----------------------------------------------
    get(key) {
        if (key === 'window') return { ...this.#cfg.window };
        if (key === 'cities') return this.cities;
        if (key === 'activeCityId') return this.#cfg.activeCityId;
        if (key in DEFAULTS) return this.#cfg[key];
        return undefined;
    }

    set(key, value) {
        if (key === 'window') return this.setWindowGeometry(value);
        if (!(key in DEFAULTS)) return false;

        let next;
        if (key in ENUMS) {
            if (!ENUMS[key].includes(value)) return false;
            next = value;
        } else if (key in RANGES) {
            if (typeof value !== 'number' || !Number.isFinite(value)) return false;
            next = clampInt(value, RANGES[key], this.#cfg[key]);
        } else if (typeof DEFAULTS[key] === 'boolean') {
            if (typeof value !== 'boolean') return false;
            next = value;
        } else {
            if (typeof value !== typeof DEFAULTS[key]) return false;
            next = value;
        }

        if (this.#cfg[key] === next) return false;
        this.#cfg[key] = next;

        if (key === 'autoLocation' && next === false
            && this.#cfg.activeCityId === MY_LOCATION_ID) {
            this.#cfg.activeCityId = this.#cfg.cities[0]?.id ?? '';
        }

        this.#dirty = true;
        if (key === 'units') this.#bus?.emit?.('units-changed', next);
        this.#emitConfigChanged(key);
        return true;
    }

    setUnits(units) {
        return this.set('units', units);
    }

    setRefreshMinutes(mins) {
        return this.set('refreshMinutes', Number(mins));
    }

    setWindowGeometry(geom) {
        if (!isPlainObject(geom)) return false;
        const cur = this.#cfg.window;
        const width = (typeof geom.width === 'number' && Number.isFinite(geom.width))
            ? clampInt(geom.width, WINDOW_BOUNDS.width, cur.width)
            : cur.width;
        const height = (typeof geom.height === 'number' && Number.isFinite(geom.height))
            ? clampInt(geom.height, WINDOW_BOUNDS.height, cur.height)
            : cur.height;
        const maximized = typeof geom.maximized === 'boolean'
            ? geom.maximized
            : cur.maximized;

        if (width === cur.width && height === cur.height && maximized === cur.maximized)
            return false;

        this.#cfg.window = { width, height, maximized };
        this.#markChanged('window');
        return true;
    }

    // --- City lookups and mutations ------------------------------------------
    cityById(id) {
        const hit = this.#cfg.cities.find(c => c.id === id);
        return hit ? { ...hit } : null;
    }

    activeCity() {
        return this.cityById(this.#cfg.activeCityId);
    }

    findCityByCoords(latitude, longitude) {
        const key = cityKey(latitude, longitude);
        if (!key) return null;
        const hit = this.#cfg.cities.find(c => cityKey(c.latitude, c.longitude) === key);
        return hit ? { ...hit } : null;
    }

    setActiveCity(id) {
        if (this.#cfg.activeCityId === id) return false;
        const valid = (id === MY_LOCATION_ID && this.#cfg.autoLocation)
            || this.#cfg.cities.some(c => c.id === id);
        if (!valid) return false;
        this.#cfg.activeCityId = id;
        this.#markChanged('active-city');
        return true;
    }

    // Accepts a geocoder result or { name, latitude, longitude, timezone?, ... }.
    addCity(loc) {
        if (!isPlainObject(loc)) return null;
        const lat = typeof loc.latitude === 'number' ? loc.latitude : NaN;
        const lon = typeof loc.longitude === 'number' ? loc.longitude : NaN;
        if (!isValidLatLon(lat, lon)) return null;

        const existing = this.findCityByCoords(lat, lon);
        if (existing)
            return { id: existing.id, created: false, city: existing };

        const seenIds = new Set(this.#cfg.cities.map(c => c.id));
        const name = (typeof loc.name === 'string' && loc.name.trim())
            ? loc.name.trim()
            : `${lat.toFixed(2)}, ${lon.toFixed(2)}`;
        const city = {
            id: nextUniqueId(this.#uuid, seenIds),
            name,
            admin1: typeof loc.admin1 === 'string' ? loc.admin1 : '',
            country: typeof loc.country === 'string' ? loc.country : '',
            countryCode: typeof loc.countryCode === 'string' ? loc.countryCode : '',
            latitude: lat,
            longitude: lon,
            timezone: typeof loc.timezone === 'string' ? loc.timezone : '',
        };
        this.#cfg.cities.push(city);
        this.#cfg.activeCityId = city.id;
        this.#dirty = true;
        this.#bus?.emit?.('cities-changed', { added: city.id });
        this.#emitConfigChanged('active-city');
        return { id: city.id, created: true, city: { ...city } };
    }

    removeCity(id) {
        const index = this.#cfg.cities.findIndex(c => c.id === id);
        if (index < 0) return null;
        const [removed] = this.#cfg.cities.splice(index, 1);
        const wasActive = this.#cfg.activeCityId === id;
        if (wasActive)
            this.#cfg.activeCityId = this.#cfg.cities[Math.max(0, index - 1)]?.id ?? '';
        this.#dirty = true;
        this.#bus?.emit?.('cities-changed', { removed: id });
        this.#emitConfigChanged(wasActive ? 'active-city' : 'cities');
        return { city: { ...removed }, index, wasActive };
    }

    restoreCity(city, index, { activate = false } = {}) {
        if (!isPlainObject(city)) return null;
        if (!isValidLatLon(city.latitude, city.longitude)) return null;
        const name = typeof city.name === 'string' ? city.name.trim() : '';
        if (!name) return null;

        if (this.findCityByCoords(city.latitude, city.longitude)) return null;

        const seenIds = new Set(this.#cfg.cities.map(c => c.id));
        let id = typeof city.id === 'string' ? city.id : '';
        if (!id || id === MY_LOCATION_ID || seenIds.has(id))
            id = nextUniqueId(this.#uuid, seenIds);

        const restored = {
            id,
            name,
            admin1: typeof city.admin1 === 'string' ? city.admin1 : '',
            country: typeof city.country === 'string' ? city.country : '',
            countryCode: typeof city.countryCode === 'string' ? city.countryCode : '',
            latitude: city.latitude,
            longitude: city.longitude,
            timezone: typeof city.timezone === 'string' ? city.timezone : '',
        };

        const targetIdx = typeof index === 'number' && Number.isFinite(index)
            ? Math.max(0, Math.min(this.#cfg.cities.length, Math.trunc(index)))
            : this.#cfg.cities.length;
        this.#cfg.cities.splice(targetIdx, 0, restored);

        const activeMissing = !this.#cfg.activeCityId
            || (this.#cfg.activeCityId !== MY_LOCATION_ID
                && !this.#cfg.cities.some(c => c.id === this.#cfg.activeCityId));
        const activated = Boolean(activate || activeMissing);
        if (activated) this.#cfg.activeCityId = restored.id;

        this.#dirty = true;
        this.#bus?.emit?.('cities-changed', { restored: restored.id });
        this.#emitConfigChanged(activated ? 'active-city' : 'cities');
        return { ...restored };
    }

    setCityTimezone(id, iana) {
        if (typeof iana !== 'string') return false;
        const tz = iana.trim();
        if (!tz) return false;
        const city = this.#cfg.cities.find(c => c.id === id);
        if (!city || city.timezone === tz) return false;
        city.timezone = tz;
        this.#dirty = true;
        this.#bus?.emit?.('cities-changed', { timezone: id });
        this.#emitConfigChanged('cities');
        return true;
    }

    moveCity(id, delta) {
        const from = this.#cfg.cities.findIndex(c => c.id === id);
        if (from < 0 || typeof delta !== 'number' || !Number.isFinite(delta)) return false;
        return this.moveCityTo(id, from + delta);
    }

    moveCityTo(id, to) {
        const from = this.#cfg.cities.findIndex(c => c.id === id);
        if (from < 0 || typeof to !== 'number' || !Number.isFinite(to)) return false;
        const target = Math.max(0, Math.min(this.#cfg.cities.length - 1, Math.trunc(to)));
        if (from === target) return false;
        const [city] = this.#cfg.cities.splice(from, 1);
        this.#cfg.cities.splice(target, 0, city);
        this.#dirty = true;
        this.#bus?.emit?.('cities-changed', { moved: id });
        this.#emitConfigChanged('city-order');
        return true;
    }

    // --- Persistence ---------------------------------------------------------
    flushSync() {
        if (this.#dirtyTimer) {
            GLib.Source.remove(this.#dirtyTimer);
            this.#dirtyTimer = 0;
        }
        if (!this.#dirty) return;
        this.#dirty = false;
        this.#writeNow(this.#snapshot());
    }

    #markChanged(kind) {
        this.#dirty = true;
        this.#emitConfigChanged(kind);
    }

    #emitConfigChanged(kind) {
        if (this.#bus?.emit) {
            this.#bus.emit('config-changed', kind);
            if (!this.#bus.on && this.#dirty) this.#scheduleSave();
        } else if (this.#dirty) {
            this.#scheduleSave();
        }
    }

    #snapshot() {
        return JSON.parse(JSON.stringify(this.#cfg));
    }

    #scheduleSave() {
        if (this.#dirtyTimer) return;
        const src = GLib.timeout_source_new(SAVE_DEBOUNCE_MS);
        src.set_priority(GLib.PRIORITY_LOW);
        src.set_callback(() => {
            this.#dirtyTimer = 0;
            if (this.#dirty) {
                this.#dirty = false;
                this.#writeNow(this.#snapshot());
            }
            return GLib.SOURCE_REMOVE;
        });
        this.#dirtyTimer = src.attach(null);
    }

    // Atomic: write temp file alongside, rename over. Writes .v1.bak once on
    // the first save after a v1 -> v2 migration.
    #writeNow(cfg) {
        try {
            const parent = this.#file.get_parent();
            const dirPath = parent.get_path();
            const base = this.#file.get_basename();

            if (this.#v1BackupBytes !== null) {
                const bakPath = `${this.#file.get_path()}.v1.bak`;
                if (!GLib.file_test(bakPath, GLib.FileTest.EXISTS)) {
                    const bakFile = Gio.File.new_for_path(bakPath);
                    bakFile.replace_contents(this.#v1BackupBytes,
                        null, false, Gio.FileCreateFlags.NONE, null);
                }
                this.#v1BackupBytes = null;
            }

            const tmpPath = GLib.build_filenamev([dirPath, `.${base}.tmp`]);
            const tmpFile = Gio.File.new_for_path(tmpPath);
            tmpFile.replace_contents(
                textEncoder.encode(JSON.stringify(cfg, null, 2) + '\n'),
                null, false, Gio.FileCreateFlags.NONE, null);
            tmpFile.move(this.#file, Gio.FileCopyFlags.OVERWRITE, null, null);

            this.#saveError = null;
            this.#saveFailedEmitted = false;
            return true;
        } catch (e) {
            this.#saveError = e;
            logerr(e, 'saving config');
            if (!this.#saveFailedEmitted) {
                this.#saveFailedEmitted = true;
                this.#bus?.emit?.('config-save-failed', e);
            }
            return false;
        }
    }
}
