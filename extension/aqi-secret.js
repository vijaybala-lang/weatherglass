/* aqi-secret.js -- Async libsecret keyring wrapper (AqiSecretStore) for air
 * quality API keys.
 * Shell-free module (no St/Clutter/Gtk/Adw/Shell imports); reusable by app/ in v2.
 */

import Gio from 'gi://Gio';

const SCHEMA_NAME = 'dev.vijaybala.weatherglass.AirQualityKey';
const APPLICATION_ID = 'weatherglass@vijaybala.dev';
const PROVIDER_NAMES = {
    airnow: 'AirNow',
    openaq: 'OpenAQ',
};

function attributesFor(providerId) {
    return {
        application: APPLICATION_ID,
        provider: providerId,
    };
}

function labelFor(providerId) {
    const name = PROVIDER_NAMES[providerId] || providerId;
    return `Weatherglass ${name} API key`;
}

export class AqiSecretStore {
    constructor({loadSecret = () => import('gi://Secret?version=1').then(m => m.default)} = {}) {
        this._loadSecret = loadSecret;
        this._secret = null;
        this._schema = null;
        this._loading = null;
        this._pending = new Set();
    }

    async _ensureSecret() {
        if (this._secret && this._schema)
            return {secret: this._secret, schema: this._schema};
        if (!this._loading) {
            this._loading = Promise.resolve()
                .then(() => this._loadSecret())
                .then(secret => {
                    const schema = new secret.Schema(
                        SCHEMA_NAME,
                        secret.SchemaFlags.NONE,
                        {
                            application: secret.SchemaAttributeType.STRING,
                            provider: secret.SchemaAttributeType.STRING,
                        },
                    );
                    this._secret = secret;
                    this._schema = schema;
                    return {secret, schema};
                }, err => {
                    this._loading = null;
                    throw err;
                });
        }
        return this._loading;
    }

    async _exec(invoke, finish) {
        const cancellable = new Gio.Cancellable();
        this._pending.add(cancellable);
        try {
            const {secret, schema} = await this._ensureSecret();
            if (cancellable.is_cancelled())
                throw new Error('cancelled');
            return await new Promise((resolve, reject) => {
                invoke(secret, schema, cancellable, (_source, result) => {
                    try {
                        resolve(finish(secret, result));
                    } catch (err) {
                        reject(err);
                    }
                });
            });
        } finally {
            this._pending.delete(cancellable);
        }
    }

    async lookup(providerId, {interactive = false} = {}) {
        try {
            const attrs = attributesFor(providerId);
            const items = await this._exec(
                (secret, schema, cancellable, cb) => {
                    const flags = interactive
                        ? secret.SearchFlags.LOAD_SECRETS | secret.SearchFlags.UNLOCK
                        : secret.SearchFlags.LOAD_SECRETS;
                    secret.password_search(schema, attrs, flags, cancellable, cb);
                },
                (secret, result) => secret.password_search_finish(result),
            );
            if (!items || items.length === 0)
                return {status: 'missing', key: null};
            const item = items[0];
            if (item.get_locked())
                return {status: 'locked', key: null};
            const value = item.get_secret();
            if (!value)
                return {status: 'unavailable', key: null};
            const key = value.get_text();
            if (key === null || key === undefined)
                return {status: 'unavailable', key: null};
            return {status: 'ok', key};
        } catch {
            // Secret typelib unavailable, keyring service absent, D-Bus error, or cancelled
            return {status: 'unavailable', key: null};
        }
    }

    async store(providerId, key) {
        try {
            const attrs = attributesFor(providerId);
            const label = labelFor(providerId);
            const stored = await this._exec(
                (secret, schema, cancellable, cb) => {
                    secret.password_store(
                        schema,
                        attrs,
                        secret.COLLECTION_DEFAULT,
                        label,
                        key,
                        cancellable,
                        cb,
                    );
                },
                (secret, result) => secret.password_store_finish(result),
            );
            return {status: stored ? 'ok' : 'unavailable'};
        } catch {
            // Secret typelib unavailable, keyring locked/uninitialised, service absent, or cancelled
            return {status: 'unavailable'};
        }
    }

    async clear(providerId) {
        try {
            const attrs = attributesFor(providerId);
            const removed = await this._exec(
                (secret, schema, cancellable, cb) => {
                    secret.password_clear(schema, attrs, cancellable, cb);
                },
                (secret, result) => secret.password_clear_finish(result),
            );
            return {status: removed ? 'ok' : 'missing'};
        } catch {
            // Secret typelib unavailable, keyring locked/uninitialised, service absent, or cancelled
            return {status: 'unavailable'};
        }
    }

    cancel() {
        for (const cancellable of this._pending)
            cancellable.cancel();
        this._pending.clear();
    }
}
