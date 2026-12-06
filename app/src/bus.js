// bus.js — minimal in-process event bus and structured stderr logging.

export function logw(msg) {
    printerr(`WeatherGlass: ${msg}`);
}

export function logerr(e, label = 'error') {
    const msg = e?.message ?? e;
    printerr(`WeatherGlass: ${label}: ${e?.name}: ${msg}\n${e?.stack ?? ''}`);
}

export class Bus {
    #handlers = new Map();

    on(event, fn) {
        if (!this.#handlers.has(event)) this.#handlers.set(event, new Set());
        this.#handlers.get(event).add(fn);
        return () => this.off(event, fn);
    }

    off(event, fn) {
        this.#handlers.get(event)?.delete(fn);
    }

    emit(event, ...args) {
        for (const fn of [...(this.#handlers.get(event) ?? [])]) {
            try {
                fn(...args);
            } catch (e) {
                logerr(e, `bus handler for "${event}"`);
            }
        }
    }
}
