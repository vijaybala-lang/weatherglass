// tests/offline-app.js — Launches the real WeatherGlassApp on the default
// fixture set with a pinned clock (no live network traffic).
// Used by QA sessions (`scripts/qa/app-session.sh`) for deterministic
// screenshots and recordings across widths and themes.

import GLib from 'gi://GLib?version=2.0';
import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import { mark } from '../src/startup.js';
import { WeatherGlassApp } from '../src/application.js';
import { setTransport } from '../src/http.js';
import { setClock } from '../src/clock.js';
import { FixtureTransport, defaultFixtureRoutes } from './lib/fixture-transport.js';
import { TestClock } from './lib/fake-clock.js';
import { installPseudoLocale } from './lib/pseudo-locale.js';
import {
    DEFAULT_PINNED_NOW_MS, waitForMapped, waitForForecasts, resizeWindow, screenshotWidget,
} from './lib/ui-driver.js';

mark('process-start');

const envNow = Number(GLib.getenv('WEATHERGLASS_NOW_MS'));
const nowMs = Number.isFinite(envNow) && envNow > 0 ? envNow : DEFAULT_PINNED_NOW_MS;

const testClock = new TestClock(nowMs, { timers: 'real' });
setClock(testClock);

const transport = new FixtureTransport({
    routes: defaultFixtureRoutes(),
    clock: testClock,
});
setTransport(transport);

if (GLib.getenv('WEATHERGLASS_PSEUDO_LOCALE') === '1')
    installPseudoLocale();

const OfflineWeatherGlassApp = GObject.registerClass({ gTypeName: 'WGOfflineApp' },
class OfflineWeatherGlassApp extends WeatherGlassApp {
    #configured = false;

    _startUi() {
        if (GLib.getenv('WEATHERGLASS_RTL') === '1')
            Gtk.Widget.set_default_direction(Gtk.TextDirection.RTL);
        super._startUi();
    }

    vfunc_activate() {
        super.vfunc_activate();
        if (this.#configured) return;
        this.#configured = true;

        const reqW = Number(GLib.getenv('WEATHERGLASS_WIDTH'));
        const reqH = Number(GLib.getenv('WEATHERGLASS_HEIGHT'));
        const shotPath = GLib.getenv('WEATHERGLASS_SCREENSHOT');
        const quitAfterShot = GLib.getenv('WEATHERGLASS_QUIT_AFTER_SHOT') === '1';

        if (!(reqW > 0 || reqH > 0 || shotPath))
            return;

        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            (async () => {
                await waitForMapped(this.window);
                await waitForForecasts(this.bus);
                if (reqW > 0 || reqH > 0) {
                    const [curW, curH] = this.window.get_default_size();
                    await resizeWindow(
                        this.window,
                        reqW > 0 ? reqW : (curW || 1040),
                        reqH > 0 ? reqH : (curH || 740));
                }
                if (shotPath) {
                    const res = screenshotWidget(this.window, shotPath);
                    printerr(`offline-app screenshot: ${JSON.stringify(res)}`);
                }
                if (quitAfterShot)
                    this.quit();
            })().catch(e => {
                printerr(`offline-app error: ${e?.stack ?? e}`);
                if (quitAfterShot) this.quit();
            });
            return GLib.SOURCE_REMOVE;
        });
    }
});

const app = new OfflineWeatherGlassApp();
app.run(null);
