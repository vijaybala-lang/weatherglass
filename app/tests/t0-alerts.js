// t0-alerts.js — T0 verification for the four-source weather advisory layer:
// NOAA NWS, MET Norway, ECCC GeoMet Canada, and MeteoAlarm Atom/CAP,
// IANA timezone conversion via isoInstantToCityNaive, activeAlerts/maxAlertLevel
// with an injected TestClock, and fault isolation (one or all failing advisory
// sources leave the forecast intact).

import GLib from 'gi://GLib?version=2.0';
import { section, check, finish } from './lib/harness.js';
import { FixtureTransport } from './lib/fixture-transport.js';
import { TestClock } from './lib/fake-clock.js';
import { setTransport, resetTransport } from '../src/http.js';
import { setClock, resetClock } from '../src/clock.js';
import { cityNowIso, isoInstantToCityNaive } from '../src/timezone.js';
import {
    parseNwsAlerts, parseMetAlerts, parseEcccAlerts, parseCapAlerts,
    alertMatchesPoint, activeAlerts, maxAlertLevel, fetchAlerts, ALERT_SOURCES,
} from '../src/alerts.js';
import { validateForecast } from '../src/providers/contract.js';
import { fetchCityForecast } from '../src/providers/index.js';

const HERE = GLib.filename_from_uri(import.meta.url)[0].replace(/[^/]+$/, '');
const FIX_DIR = `${HERE}fixtures/providers`;
const DEFAULT_DIR = `${HERE}fixtures/default`;

function readText(relPath) {
    const [ok, bytes] = GLib.file_get_contents(`${FIX_DIR}/${relPath}`);
    if (!ok) throw new Error(`Unable to read fixture: ${relPath}`);
    return new TextDecoder().decode(bytes);
}

function readJson(relPath) {
    return JSON.parse(readText(relPath));
}

const MANIFEST = readJson('MANIFEST.json');
const PINNED_MS = MANIFEST.pinnedNowMs;

// ---------------------------------------------------------------------------
section('Four advisory sources: parsing and IANA zone conversion');

{
    const tc = new TestClock(PINNED_MS);
    setClock(tc);

    check('ALERT_SOURCES spans all 4 sources',
        ALERT_SOURCES.map(s => s.id).join(',') === 'noaa-nws,met-norway,eccc-canada,meteoalarm');

    // 1. NOAA NWS (America/Los_Angeles)
    const rawNws = readJson('advisories/nws.json');
    const nwsParsed = parseNwsAlerts(rawNws, { timezone: 'America/Los_Angeles' });
    check('NWS parses active + expired alert and prefers ends over expires',
        nwsParsed.length === 2
        && nwsParsed[0].event === 'Coastal Flood Advisory'
        && nwsParsed[0].level === 1
        && nwsParsed[0].endsAt === isoInstantToCityNaive(rawNws.features[0].properties.ends, 'America/Los_Angeles')
        && nwsParsed[1].level === 3);

    // NWS UTC/offset stamp conversion into a city with a different offset
    const nwsUtcRaw = {
        features: [{
            properties: {
                id: 'nws-z-1', status: 'Actual', messageType: 'Alert', category: 'Met',
                event: 'Dense Fog Advisory', severity: 'Minor',
                onset: '2026-11-28T09:00:00Z',
                ends: '2026-11-28T15:00:00Z',
                sent: '2026-11-28T08:00:00Z',
                areaDesc: 'San Francisco', senderName: 'NWS', description: 'Fog.',
            },
        }],
    };
    const nwsZ = parseNwsAlerts(nwsUtcRaw, { timezone: 'America/Los_Angeles' });
    check('NWS converts Z/offset stamps via isoInstantToCityNaive',
        nwsZ[0].startsAt === '2026-11-28T01:00' && nwsZ[0].endsAt === '2026-11-28T07:00',
        JSON.stringify(nwsZ[0]));

    // 2. MET Norway (Europe/Oslo +01:00 and fractional Asia/Kathmandu +05:45)
    const rawMet = readJson('advisories/met-norway.json');
    const metOslo = parseMetAlerts(rawMet, 'Europe/Oslo');
    const metKtm = parseMetAlerts(rawMet, 'Asia/Kathmandu');
    check('MET Norway converts UTC stamps via IANA zone and honours native risk colour',
        metOslo.length === 2
        && metOslo[0].level === 2
        && metOslo[0].startsAt === isoInstantToCityNaive(
            rawMet.features[0].properties.title.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/)[0], 'Europe/Oslo')
        && metKtm[0].startsAt.endsWith(':55'),
        `oslo=${metOslo[0]?.startsAt} ktm=${metKtm[0]?.startsAt}`);

    // 3. ECCC GeoMet Canada (America/Toronto -05:00)
    const rawEccc = readJson('advisories/eccc.json');
    const ecccToronto = parseEcccAlerts(rawEccc, {
        latitude: 43.6532, longitude: -79.3832, timezone: 'America/Toronto',
    });
    check('ECCC point-in-polygon filters Montreal out and converts UTC to America/Toronto',
        ecccToronto.length === 2
        && ecccToronto[0].id === 'eccc-toronto-active-1'
        && ecccToronto[0].level === 2
        && ecccToronto[0].startsAt === isoInstantToCityNaive(
            rawEccc.features[0].properties.validity_datetime, 'America/Toronto')
        && !ecccToronto.some(a => a.id.includes('montreal')));

    // 4. MeteoAlarm Atom + CAP (Europe/Berlin +01:00)
    const rawAtom = readText('advisories/meteoalarm.xml');
    const rawCap = readText('advisories/meteoalarm-cap.xml');
    const atomBerlin = parseCapAlerts(rawAtom, { timezone: 'Europe/Berlin' });
    const capBerlin = parseCapAlerts(rawCap, { timezone: 'Europe/Berlin' });
    check('MeteoAlarm Atom + CAP convert UTC stamps to Europe/Berlin and match Berlin polygon/name',
        atomBerlin.length === 2
        && alertMatchesPoint(atomBerlin[0], { placeNames: ['Berlin'] })
        && capBerlin.length === 1
        && capBerlin[0].level === 1
        && alertMatchesPoint(capBerlin[0], { latitude: 52.52, longitude: 13.405 })
        && !alertMatchesPoint(capBerlin[0], { latitude: 48.135, longitude: 11.582 })
        && capBerlin[0].startsAt.slice(0, 10) === '2026-11-28');

    // CAP with non-UTC offset (+02:00) converted to Europe/London (+00:00)
    const capOffsetXml = '<alert><identifier>cap-off</identifier><status>Actual</status><msgType>Alert</msgType>'
        + '<sent>2026-11-28T10:00:00+02:00</sent><info><language>en</language><category>Met</category>'
        + '<event>Wind</event><severity>Moderate</severity>'
        + '<onset>2026-11-28T10:00:00+02:00</onset><expires>2026-11-28T16:00:00+02:00</expires>'
        + '<area><areaDesc>London</areaDesc></area></info></alert>';
    const capLondon = parseCapAlerts(capOffsetXml, { timezone: 'Europe/London' });
    check('CAP converts non-UTC offset stamps (+02:00 -> Europe/London 08:00..14:00)',
        capLondon[0].startsAt === '2026-11-28T08:00' && capLondon[0].endsAt === '2026-11-28T14:00',
        JSON.stringify(capLondon[0]));

    resetClock();
}

// ---------------------------------------------------------------------------
section('activeAlerts & maxAlertLevel with injected TestClock');

{
    const tc = new TestClock(PINNED_MS);
    setClock(tc);

    const rawNws = readJson('advisories/nws.json');
    const nwsAlerts = parseNwsAlerts(rawNws, { timezone: 'America/Los_Angeles' });
    const sfTz = { iana: 'America/Los_Angeles', utcOffsetSec: -28800, source: 'config' };

    const nowSf = cityNowIso(sfTz);
    const active0 = activeAlerts(nwsAlerts, nowSf);
    check('At pinned instant: active alert kept, higher-level expired alert dropped',
        active0.length === 1
        && active0[0].id === 'urn:oid:2.49.0.1.840.0.sf.active.1'
        && maxAlertLevel(nwsAlerts, nowSf) === 1
        && maxAlertLevel(nwsAlerts, sfTz) === 1);

    // Advance TestClock to exact expiry (+12 h) -> endsAt === nowIso -> expired!
    tc.advance(12 * 3600e3);
    const nowAfter = cityNowIso(sfTz);
    check('Advancing TestClock past endsAt expires active alert and drops maxAlertLevel to 0',
        activeAlerts(nwsAlerts, nowAfter).length === 0
        && maxAlertLevel(nwsAlerts, nowAfter) === 0
        && maxAlertLevel(nwsAlerts, sfTz) === 0);

    // Open-ended alert (endsAt === null) remains active after clock advance
    const openEnded = [{ id: 'open-1', level: 2, startsAt: '2026-11-28T00:00', endsAt: null }];
    check('Alert with endsAt=null remains active across clock advance',
        activeAlerts(openEnded, sfTz).length === 1 && maxAlertLevel(openEnded, sfTz) === 2);

    resetClock();
}

// ---------------------------------------------------------------------------
section('End-to-end fetchAlerts & fetchCityForecast fault isolation');

{
    const tc = new TestClock(PINNED_MS);
    setClock(tc);

    // End-to-end MeteoAlarm Atom + CAP fetch for Berlin filters expired entry before CAP link fetch
    {
        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'api.weather.gov/alerts/active', status: 400, body: '{"title":"Point out of bounds"}' },
                { match: 'api.met.no/weatherapi/metalerts', file: `${DEFAULT_DIR}/alerts-met-empty.json` },
                { match: 'feeds.meteoalarm.org/feeds/meteoalarm-legacy-atom-germany', file: `${FIX_DIR}/advisories/meteoalarm.xml` },
                { match: 'feeds.meteoalarm.org/api/v1/warnings/feeds-germany/berlin-active-1.xml', file: `${FIX_DIR}/advisories/meteoalarm-cap.xml` },
            ],
        });
        setTransport(ft);
        const res = await fetchAlerts(52.52, 13.405, 'Europe/Berlin', {
            countryCode: 'DE', placeNames: ['Berlin'],
        });
        check('fetchAlerts(Berlin): enriches active MeteoAlarm alert with CAP XML and drops expired',
            res.alertsCoverage === 'ok'
            && res.alerts.length === 1
            && res.alerts[0].sender === 'Deutscher Wetterdienst'
            && res.alerts[0].description.includes('65 km/h')
            && res.alerts[0].instruction.includes('branches')
            && !('_polygons' in res.alerts[0]));
    }

    // End-to-end ECCC fetch for Toronto
    {
        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'api.weather.gov/alerts/active', status: 400, body: '{}' },
                { match: 'api.met.no/weatherapi/metalerts', file: `${DEFAULT_DIR}/alerts-met-empty.json` },
                { match: 'geo.weather.gc.ca/geomet', file: `${FIX_DIR}/advisories/eccc.json` },
            ],
        });
        setTransport(ft);
        const res = await fetchAlerts(43.6532, -79.3832, 'America/Toronto', { countryCode: 'CA' });
        check('fetchAlerts(Toronto): keeps active ECCC alert and drops expired',
            res.alertsCoverage === 'ok'
            && res.alerts.length === 1
            && res.alerts[0].id === 'eccc-toronto-active-1'
            && res.alerts[0].source === 'ECCC GeoMet');
    }

    // One failing advisory source (MET 500) + NWS active -> forecast intact, alertsCoverage ok
    {
        const sfCity = {
            id: 'sf', name: 'San Francisco', admin1: 'California', countryCode: 'US',
            latitude: 37.7749, longitude: -122.4194, timezone: 'America/Los_Angeles',
        };
        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'api.open-meteo.com/v1/forecast', file: `${FIX_DIR}/open-meteo/best_match-san-francisco.json` },
                { match: 'api.weather.gov/alerts/active', file: `${FIX_DIR}/advisories/nws.json` },
                { match: 'api.met.no/weatherapi/metalerts', status: 500, body: 'MET outage' },
            ],
        });
        setTransport(ft);
        const res = await fetchCityForecast(sfCity, { provider: 'open-meteo' });
        check('One failing advisory source leaves forecast intact and returns surviving alerts',
            validateForecast(res.data).length === 0
            && res.data.alertsCoverage === 'ok'
            && res.data.alerts.length === 1
            && res.data.alerts[0].event === 'Coastal Flood Advisory');
    }

    // ALL advisory sources failing (500 + timeout) -> forecast STILL intact, alertsCoverage failed
    {
        const osloCity = {
            id: 'oslo', name: 'Oslo', countryCode: 'NO',
            latitude: 59.9139, longitude: 10.7522, timezone: 'Europe/Oslo',
        };
        const ft = new FixtureTransport({
            clock: tc,
            routes: [
                { match: 'api.met.no/weatherapi/locationforecast/2.0/complete', file: `${FIX_DIR}/met-norway/oslo.json` },
                { match: 'api.weather.gov/alerts/active', error: 'timeout' },
                { match: 'api.met.no/weatherapi/metalerts', status: 503, body: 'unavailable' },
                { match: 'feeds.meteoalarm.org/', error: 'network' },
            ],
        });
        setTransport(ft);
        const res = await fetchCityForecast(osloCity, { provider: 'met-norway' });
        check('All advisory sources failing leaves forecast intact with alertsCoverage=failed',
            validateForecast(res.data).length === 0
            && res.data.alerts.length === 0
            && res.data.alertsCoverage === 'failed'
            && res.data.current.temp !== null);
    }

    resetTransport();
    resetClock();
}

finish('ALERTS');
