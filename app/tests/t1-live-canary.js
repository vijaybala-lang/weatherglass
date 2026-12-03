// t1-live-canary.js — Report-only live-provider boot canary (never part of the
// offline gate; excluded by app-t1.sh unless invoked with --live).
// Boots the real WeatherGlassApp against live public providers in an isolated
// XDG sandbox and reports outcome and latency without failing on offline hosts.

import GLib from 'gi://GLib?version=2.0';
import { WeatherGlassApp } from '../src/application.js';
import { section, check, finish } from './lib/harness.js';
import { waitForMapped, waitFor, waitFrames } from './lib/ui-driver.js';

section('T1 Live Canary (report-only; never part of offline gate)');

const app = new WeatherGlassApp();
let report = { ok: false, provider: null, city: null, elapsedMs: 0, error: null };

app.connect('activate', () => {
    const startUs = GLib.get_monotonic_time();
    (async () => {
        try {
            const win = app.window;
            await waitForMapped(win, 10_000);
            const activeId = app.bus.config.activeCityId;
            await waitFor(() => {
                const st = app.bus.forecasts.getState(activeId);
                return Boolean(st && !st.fetching && (st.data || st.error));
            }, { timeoutMs: 20_000, pollMs: 100, label: 'live canary active city' });
            await waitFrames(win, 2);
            const st = app.bus.forecasts.getState(activeId);
            report = {
                ok: Boolean(st?.data),
                provider: st?.data?.meta?.servedProvider ?? app.bus.config.provider,
                city: app.bus.config.activeCity()?.name ?? activeId,
                elapsedMs: Math.round((GLib.get_monotonic_time() - startUs) / 1000),
                error: st?.error ? String(st.error.message ?? st.error) : null,
            };
        } catch (err) {
            report.error = String(err?.message ?? err);
            report.elapsedMs = Math.round((GLib.get_monotonic_time() - startUs) / 1000);
        } finally {
            printerr(`LIVE CANARY REPORT: ${JSON.stringify(report)}`);
            app.quit();
        }
    })();
});

app.run([]);

// Report-only: always record the outcome cleanly without blocking offline gates.
check('live canary completed boot and produced report',
    report.elapsedMs >= 0,
    JSON.stringify(report));
finish('T1 LIVE CANARY');
