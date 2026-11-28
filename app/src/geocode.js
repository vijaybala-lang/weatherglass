// geocode.js — Open-Meteo geocoding lookup and display location label.
// All HTTP goes through http.js.

import { httpGetJson } from './http.js';

export const OPEN_METEO_GEOCODING_API = 'https://geocoding-api.open-meteo.com/v1/search';

export async function geocode(query) {
    const url = `${OPEN_METEO_GEOCODING_API}?name=${encodeURIComponent(query)}`
        + '&count=6&language=en&format=json';
    const json = await httpGetJson(url);
    return (json.results ?? []).map(r => ({
        name: r.name,
        admin1: r.admin1 ?? '',
        country: r.country ?? '',
        countryCode: r.country_code ?? '',
        latitude: r.latitude,
        longitude: r.longitude,
        timezone: typeof r.timezone === 'string' ? r.timezone : '',
    }));
}

export function locationLabel(loc) {
    const bits = [];
    if (loc?.admin1 && loc.admin1 !== loc.name) bits.push(loc.admin1);
    if (loc?.country) bits.push(loc.country);
    return bits.join(', ');
}
