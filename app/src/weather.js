// weather.js — backwards-compatibility re-export facade.
// New code MUST import directly from the specific module (http.js, clock.js,
// bus.js, timezone.js, almanac.js, wmo.js, format.js, alerts.js, geocode.js,
// providers/index.js). No new exports are added here.

import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import Gdk from 'gi://Gdk?version=4.0';
import { clock } from './clock.js';
import { fetchCityForecast } from './providers/index.js';
import { FORECAST_DAYS } from './providers/open-meteo.js';

export { HTTP_TIMEOUT_SEC, USER_AGENT } from './http.js';
export { Bus, logw, logerr } from './bus.js';
export { NOW_BACKFILL_HOURS, cityWallMs, daySlice } from './timezone.js';
export {
    SYNODIC_MONTH_DAYS, NEW_MOON_EPOCH, sunGeometry, sunShade, moonPhase,
} from './almanac.js';
export {
    WMO, wmoInfo, variantForCode, sceneFor, deriveScene, precipIntensity,
    WINDY_THRESHOLD_KMH, effectiveScene,
} from './wmo.js';
export {
    fmtTemp, fmtWind, fmtPressure, fmtVisibility, fmtPrecipRate,
    fmtPrecipTotal, fmtDuration, compass, uvBand, fmtClock, fmtDayStamp,
    fmtLocalIso, shortHourLabel, dayName, relTime,
} from './format.js';
export {
    NOAA_NWS_API, MET_ALERTS_API, parseNwsAlerts, parseMetAlerts,
    pointInPolygon, parseEcccAlerts, parseCapAlerts, alertMatchesPoint,
    mergeAlerts, alertOverlapsDay, alertsForDay, alertUrl, ALERT_SOURCES,
} from './alerts.js';
export { OPEN_METEO_GEOCODING_API, geocode, locationLabel } from './geocode.js';
export {
    OPEN_METEO_FORECAST_API, FORECAST_DAYS, forecastUrl, normalize,
} from './providers/open-meteo.js';

const BRAND_ID = 'dev.vijaybala.weatherglassapp';

export function brandTexture(px = 128) {
    try {
        const env = GLib.getenv('WEATHERGLASS_DATADIR');
        const dir = env
            ? Gio.File.new_for_path(env).get_child('icons')
            : Gio.File.new_for_uri(import.meta.url).get_parent()
                .get_parent().get_child('data').get_child('icons');
        const f = dir.get_child(`${BRAND_ID}-${px}.png`);
        return f.query_exists(null) ? Gdk.Texture.from_filename(f.get_path()) : null;
    } catch {
        return null;
    }
}

export async function fetchForecast(lat, lon, days = FORECAST_DAYS, alertCtx = {}) {
    const city = {
        latitude: lat,
        longitude: lon,
        countryCode: alertCtx?.countryCode ?? '',
        name: alertCtx?.placeNames?.[0] ?? '',
        admin1: alertCtx?.placeNames?.[1] ?? '',
    };
    const { data } = await fetchCityForecast(city, { days });
    return data;
}

export function sleepSeconds(sec) {
    return clock.sleep(Math.max(1, Math.round(sec)) * 1000);
}
