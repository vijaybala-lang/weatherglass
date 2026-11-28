// location.js — LocationService stub with the final public API (design-doc.md §4.8).
// GeoClue2 → IP cascade and reverse geocoding are implemented by the location workstream.

export const MY_LOCATION_ID = '@me';

export class LocationService {
    #bus;
    #state = { status: 'off', fix: null, error: null };

    constructor(bus, {
        geoclue = null,
        desktopId = 'dev.vijaybala.weatherglassapp',
        timeoutSec = 5,
    } = {}) {
        this.#bus = bus;
        void geoclue;
        void desktopId;
        void timeoutSec;
    }

    start() {
        void this.#bus;
    }

    stop() {
        this.#state = { status: 'off', fix: null, error: null };
    }

    get state() {
        return { ...this.#state };
    }

    city() {
        return null;
    }

    async refresh({ force = false } = {}) {
        void force;
        return this.state;
    }
}

export function fixFromIp(_raw) {
    return null;
}

export function cityFromReverseGeocode(_raw) {
    return '';
}

export function geoRetryDelaySec(failures = 0) {
    return Math.min(3600, 60 * Math.pow(2, Math.max(0, Math.trunc(failures))));
}
