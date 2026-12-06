// geocode.js — Open-Meteo geocoding lookup and display location label.
// Results carry validated IANA timezones so geocoded cities have exact clocks
// from add time (design-doc.md §4.4). All HTTP goes through http.js.
// Port source pin: extension/weather.js at commit f7f1e2febacae9beeafc6a9014e8666c93f2aca0
// (blob 1ecc5b529a657e76db7be5fc72e586a5d88e526e).

import { httpGetJson } from './http.js';
import { isValidZone } from './timezone.js';

export const OPEN_METEO_GEOCODING_API = 'https://geocoding-api.open-meteo.com/v1/search';

export async function geocode(query) {
    const q = String(query ?? '').trim();
    if (!q) return [];
    const url = `${OPEN_METEO_GEOCODING_API}?name=${encodeURIComponent(q)}`
        + '&count=6&language=en&format=json';
    const json = await httpGetJson(url);
    return (json?.results ?? []).map(r => ({
        name: r.name,
        admin1: r.admin1 ?? '',
        country: r.country ?? '',
        countryCode: r.country_code ?? '',
        latitude: r.latitude,
        longitude: r.longitude,
        timezone: typeof r.timezone === 'string' && isValidZone(r.timezone)
            ? r.timezone.trim() : '',
    }));
}

export function locationLabel(loc) {
    const bits = [];
    if (loc?.admin1 && loc.admin1 !== loc.name) bits.push(loc.admin1);
    if (loc?.country) bits.push(loc.country);
    return bits.join(', ');
}
