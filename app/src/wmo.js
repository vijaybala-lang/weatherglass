// wmo.js — WMO 4677 weather code table and scene derivation.
// scene ∈ sun moon partly cloud fog wind rain sleet snow hail storm.

import { _, N_ } from './i18n.js';

const W = (desc, scene) => ({ desc, scene });

export const WMO = {
    0: W(N_('Clear sky'), 'sun'),
    1: W(N_('Mainly clear'), 'sun'),
    2: W(N_('Partly cloudy'), 'partly'),
    3: W(N_('Overcast'), 'cloud'),
    45: W(N_('Fog'), 'fog'),
    48: W(N_('Depositing rime fog'), 'fog'),
    51: W(N_('Light drizzle'), 'rain'),
    53: W(N_('Drizzle'), 'rain'),
    55: W(N_('Dense drizzle'), 'rain'),
    56: W(N_('Light freezing drizzle'), 'sleet'),
    57: W(N_('Dense freezing drizzle'), 'sleet'),
    61: W(N_('Light rain'), 'rain'),
    63: W(N_('Rain'), 'rain'),
    65: W(N_('Heavy rain'), 'rain'),
    66: W(N_('Light freezing rain'), 'sleet'),
    67: W(N_('Heavy freezing rain'), 'sleet'),
    71: W(N_('Light snow'), 'snow'),
    73: W(N_('Snow'), 'snow'),
    75: W(N_('Heavy snow'), 'snow'),
    77: W(N_('Snow grains'), 'snow'),
    80: W(N_('Light showers'), 'rain'),
    81: W(N_('Showers'), 'rain'),
    82: W(N_('Violent showers'), 'rain'),
    85: W(N_('Snow showers'), 'snow'),
    86: W(N_('Heavy snow showers'), 'snow'),
    95: W(N_('Thunderstorm'), 'storm'),
    96: W(N_('Thunderstorm with hail'), 'hail'),
    99: W(N_('Thunderstorm with heavy hail'), 'hail'),
};

// Precipitation severity tiers (particle density for the painter).
const CODE_PRECIP_INTENSITY = {
    51: 1, 53: 2, 55: 3, 56: 3, 57: 4, 61: 1, 63: 2, 65: 3, 66: 3, 67: 4,
    71: 1, 73: 2, 75: 3, 77: 1, 80: 1, 81: 2, 82: 3, 85: 2, 86: 3, 95: 5, 96: 6, 99: 6,
};

// Per-code glyph variants kept in lockstep with extension/weather.js variantForCode.
const CODE_VARIANT = {
    1: 'mainly', 48: 'rime',
    51: 'drizzle', 53: 'drizzle', 55: 'drizzle',
    56: 'freezinglight', 66: 'freezinglight', 67: 'freezingheavy',
    77: 'grains',
    80: 'showers', 81: 'showers', 82: 'showers',
    85: 'showers', 86: 'showers',
    96: 'stormhail', 99: 'stormhailheavy',
};

export function wmoInfo(code) {
    const entry = code != null ? WMO[code] : null;
    if (!entry) return { desc: _('Unknown'), scene: 'cloud' };
    return { desc: _(entry.desc), scene: entry.scene };
}

export function variantForCode(code) {
    return code != null && WMO[code] ? (CODE_VARIANT[code] ?? null) : 'unknown';
}

export function sceneFor(code, isDay = true) {
    const { desc, scene } = wmoInfo(code);
    const night = !isDay;
    const variant = variantForCode(code);
    if (scene === 'sun' && night) return { desc, scene: 'moon', night: true, variant };
    return { desc, scene, night, variant };
}

// Raw physics wins when Open-Meteo omits 45/48/95/96/99.
export function deriveScene(current) {
    const { code, cape, visibility, precip } = current ?? {};
    const liquid = code != null && code >= 51 && code <= 82
        && ![56, 57, 66, 67].includes(code);
    if (code === 96 || code === 99 || ((cape ?? 0) >= 2500 && liquid))
        return {
            desc: _('Thunderstorm with hail'), scene: 'hail', night: !current?.isDay,
            variant: code === 99 ? 'stormhailheavy' : 'stormhail',
        };
    if (code === 95 || ((cape ?? 0) >= 1200 && liquid))
        return { desc: _('Thunderstorm'), scene: 'storm', night: !current?.isDay, variant: null };
    if ((visibility ?? Infinity) < 1000 && !(precip > 0))
        return { desc: _('Fog'), scene: 'fog', night: !current?.isDay, variant: null };
    return sceneFor(code, current?.isDay);
}

export function precipIntensity(code) {
    return code != null ? (CODE_PRECIP_INTENSITY[code] ?? 0) : 0;
}

// Calm scenes give way to the windy scene above this wind speed.
export const WINDY_THRESHOLD_KMH = 30;
const CALM_SCENES = new Set(['sun', 'moon', 'partly', 'cloud', 'fog']);

export function effectiveScene(current, windyKmh = WINDY_THRESHOLD_KMH) {
    const s = deriveScene(current);
    if (windyKmh > 0 && (current?.wind ?? 0) >= windyKmh && CALM_SCENES.has(s.scene))
        return { ...s, scene: 'wind' };
    return s;
}
