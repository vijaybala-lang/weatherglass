/* tests/aqi.test.mjs -- Unit locks for extension/aqi.js: EPA AQI tables,
 * truncation, gas/PM unit normalization, AirNow parsing & body classification,
 * OpenAQ v3 station ranking/join/builder, freshness, and secret redaction.
 */
import {file, test, eq, ok, near, report} from './harness.mjs';
import {
    AQI_POLLUTANTS, AQI_CATEGORIES, AQI_STALE_MS, AQI_MAX_AGE_MS,
    aqiCategoryIndex, aqiCoordBucket, aqiSubIndex, normalizeConcentration,
    parseAirNow, classifyAirNowBody,
    rankOpenAqStations, joinOpenAqLatest, buildOpenAqReading,
    withFreshness, redactSecrets, cleanText, AQI_FUTURE_SKEW_MS, AQI_MAX_VALUE,
} from '../aqi.js';
import {
    PINNED_NOW_MS, CANARY_KEYS, LOCATIONS, FIXTURES,
    AN_SEA_2P, AN_3P_MIXED, AN_ALL_MISSING, AN_EMPTY, AN_TIE,
    AN_STALE_5H, AN_OLD_31H, AN_BEYOND, AN_XML_ERR,
    OQ_LOC_BERLIN, OQ_LATEST_1004, OQ_LATEST_1004_DEAD,
    OQ_LATEST_1003, OQ_US, OQ_EMPTY,
} from './aqi-fixtures.mjs';

file('aqi');

/* -- (a) EPA Table 6 / 40 CFR 58 Appendix G reference vectors ---------- */

test('PM2.5 EPA 2024 breakpoints, single Hazardous segment, and beyond-500 extrapolation', () => {
    const vectors = [
        [0, 0, 1],
        [7.6, 42, 1],
        [9.0, 50, 1],
        [9.1, 51, 2],
        [12.0, 56, 2],
        [12.1, 57, 2],
        [21.4, 74, 2],
        [35.4, 100, 2],
        [35.5, 101, 3],
        [35.9, 102, 3],
        [46.5, 128, 3],
        [55.4, 150, 3],
        [55.5, 151, 4],
        [85.0, 172, 4],
        [125.4, 200, 4],
        [125.5, 201, 5],
        [160.5, 236, 5],
        [225.4, 300, 5],
        [225.5, 301, 6],
        [250.0, 350, 6],
        [275.0, 400, 6],
        [287.4, 424, 6],
        [325.4, 500, 6],
        [344.2, 537, 6],
        [500.4, 849, 6],
    ];
    for (const [conc, expectedAqi, expectedCat] of vectors) {
        const aqi = aqiSubIndex('PM2.5', conc);
        eq(aqi, expectedAqi, `PM2.5 ${conc} ug/m3: `);
        eq(aqiCategoryIndex(aqi), expectedCat, `PM2.5 ${conc} category: `);
    }
});

test('PM2.5 AQI-500 anchor is 325.4 ug/m3 (EPA May 2024 Footnote 4, not pre-2024 500.4)', () => {
    eq(aqiSubIndex('PM2.5', 325.4), 500, 'PM2.5 325.4 ug/m3: ');
    eq(aqiSubIndex('PM2.5', 344.2), 537, 'PM2.5 344.2 ug/m3: ');
    eq(aqiSubIndex('PM2.5', 500.4), 849, 'PM2.5 500.4 ug/m3: ');
});

test('PM10 EPA breakpoints, single Hazardous segment, and beyond-500 extrapolation', () => {
    const vectors = [
        [0, 0, 1],
        [12, 11, 1],
        [38, 35, 1],
        [54, 50, 1],
        [55, 51, 2],
        [154, 100, 2],
        [155, 101, 3],
        [254, 150, 3],
        [255, 151, 4],
        [354, 200, 4],
        [355, 201, 5],
        [424, 300, 5],
        [425, 301, 6],
        [504, 389, 6],
        [604, 500, 6],
        [700, 607, 6],
    ];
    for (const [conc, expectedAqi, expectedCat] of vectors) {
        const aqi = aqiSubIndex('PM10', conc);
        eq(aqi, expectedAqi, `PM10 ${conc} ug/m3: `);
        eq(aqiCategoryIndex(aqi), expectedCat, `PM10 ${conc} category: `);
    }
});

test('O3 snapshot rules: 8-h table, monotonic 0.201-0.404 hold at 300, 1-h Hazardous and beyond-500', () => {
    const vectors = [
        [0, 0, 1],
        [0.031, 29, 1],
        [0.054, 50, 1],
        [0.055, 51, 2],
        [0.070, 100, 2],
        [0.071, 101, 3],
        [0.07853333, 126, 3],
        [0.085, 150, 3],
        [0.086, 151, 4],
        [0.105, 200, 4],
        [0.106, 201, 5],
        [0.124, 220, 5],
        [0.125, 221, 5],
        [0.162, 260, 5],
        [0.164, 262, 5],
        [0.165, 263, 5],
        [0.200, 300, 5],
        [0.201, 300, 5],
        [0.300, 300, 5],
        [0.404, 300, 5],
        [0.405, 301, 6],
        [0.504, 400, 6],
        [0.604, 500, 6],
        [0.704, 600, 6],
    ];
    for (const [conc, expectedAqi, expectedCat] of vectors) {
        const aqi = aqiSubIndex('O3', conc);
        eq(aqi, expectedAqi, `O3 ${conc} ppm: `);
        eq(aqiCategoryIndex(aqi), expectedCat, `O3 ${conc} category: `);
    }
});

test('CO EPA breakpoints and beyond-500 extrapolation', () => {
    const vectors = [
        [0, 0, 1],
        [0.3, 3, 1],
        [4.4, 50, 1],
        [4.5, 51, 2],
        [8.4, 90, 2],
        [9.4, 100, 2],
        [9.5, 101, 3],
        [12.4, 150, 3],
        [12.5, 151, 4],
        [15.4, 200, 4],
        [15.5, 201, 5],
        [30.4, 300, 5],
        [30.5, 301, 6],
        [40.4, 400, 6],
        [50.4, 500, 6],
        [60.0, 596, 6],
    ];
    for (const [conc, expectedAqi, expectedCat] of vectors) {
        const aqi = aqiSubIndex('CO', conc);
        eq(aqi, expectedAqi, `CO ${conc} ppm: `);
        eq(aqiCategoryIndex(aqi), expectedCat, `CO ${conc} category: `);
    }
});

test('NO2 EPA breakpoints and beyond-500 extrapolation', () => {
    const vectors = [
        [0, 0, 1],
        [21, 20, 1],
        [53, 50, 1],
        [54, 51, 2],
        [100, 100, 2],
        [101, 101, 3],
        [360, 150, 3],
        [361, 151, 4],
        [649, 200, 4],
        [650, 201, 5],
        [1249, 300, 5],
        [1250, 301, 6],
        [1650, 401, 6],
        [2049, 500, 6],
        [2449, 600, 6],
    ];
    for (const [conc, expectedAqi, expectedCat] of vectors) {
        const aqi = aqiSubIndex('NO2', conc);
        eq(aqi, expectedAqi, `NO2 ${conc} ppb: `);
        eq(aqiCategoryIndex(aqi), expectedCat, `NO2 ${conc} category: `);
    }
});

test('SO2 Footnote 3 snapshot cap at 200 and explicit 24h averaging rows', () => {
    const snapshotVectors = [
        [0, 0, 1],
        [35, 50, 1],
        [36, 51, 2],
        [75, 100, 2],
        [76, 101, 3],
        [185, 150, 3],
        [186, 151, 4],
        [304, 200, 4],
        [305, 200, 4],
        [604, 200, 4],
        [900, 200, 4],
    ];
    for (const [conc, expectedAqi, expectedCat] of snapshotVectors) {
        const aqi = aqiSubIndex('SO2', conc);
        eq(aqi, expectedAqi, `SO2 snapshot ${conc} ppb: `);
        eq(aqiCategoryIndex(aqi), expectedCat, `SO2 snapshot ${conc} category: `);
    }

    eq(aqiSubIndex('SO2', 304, {averaging: '24h'}), null, 'SO2 24h below 305 is undefined: ');
    eq(aqiSubIndex('SO2', 305, {averaging: '24h'}), 201, 'SO2 24h 305 ppb: ');
    eq(aqiSubIndex('SO2', 604, {averaging: '24h'}), 300, 'SO2 24h 604 ppb: ');
    eq(aqiSubIndex('SO2', 605, {averaging: '24h'}), 301, 'SO2 24h 605 ppb: ');
    eq(aqiSubIndex('SO2', 1004, {averaging: '24h'}), 500, 'SO2 24h 1004 ppb: ');
    eq(aqiSubIndex('SO2', 1204, {averaging: '24h'}), 600, 'SO2 24h 1204 ppb extrapolation: ');
});

test('property sweep: all 6 pollutants are monotonic, gap-free, integer, and continuous across tiers', () => {
    const sweeps = [
        ['PM2.5', 10, 3254, 500],
        ['PM10', 1, 604, 500],
        ['O3', 1000, 604, 500],
        ['CO', 10, 504, 500],
        ['SO2', 1, 304, 200],
        ['NO2', 1, 2049, 500],
    ];
    for (const [code, scale, maxQ, expectedMax] of sweeps) {
        let prev = -1;
        for (let q = 0; q <= maxQ; q++) {
            const val = q / scale;
            const aqi = aqiSubIndex(code, val);
            ok(Number.isInteger(aqi) && aqi >= 0 && aqi <= expectedMax,
                `${code} q=${q} gave ${aqi}`);
            ok(aqi >= prev, `${code} decreased at q=${q}: ${aqi} < ${prev}`);
            prev = aqi;
            // Sub-quantum midpoint never hits a gap and never rounds up past q.
            const mid = aqiSubIndex(code, (q + 0.5) / scale);
            eq(mid, aqi, `${code} sub-quantum (${q}+0.5)/${scale}: `);
        }
        eq(prev, expectedMax, `${code} ceiling: `);
    }
});

/* -- (b) Truncation never rounds up ------------------------------------ */

test('truncation never rounds concentrations up before table lookup', () => {
    eq(aqiSubIndex('PM2.5', 9.09), 50, 'PM2.5 9.09 truncates to 9.0: ');
    eq(aqiSubIndex('PM2.5', 35.49), 100, 'PM2.5 35.49 truncates to 35.4: ');
    eq(aqiSubIndex('PM2.5', 0.04), 0, 'PM2.5 0.04 truncates to 0.0: ');
    eq(aqiSubIndex('PM2.5', 55.49), 150, 'PM2.5 55.49 truncates to 55.4: ');
    eq(aqiSubIndex('PM10', 54.9), 50, 'PM10 54.9 truncates to 54: ');
    eq(aqiSubIndex('PM10', 154.9), 100, 'PM10 154.9 truncates to 154: ');
    eq(aqiSubIndex('O3', 0.0549), 50, 'O3 0.0549 truncates to 0.054: ');
    eq(aqiSubIndex('O3', 0.07853333), 126, 'O3 0.07853333 truncates to 0.078: ');
    eq(aqiSubIndex('CO', 4.49), 50, 'CO 4.49 truncates to 4.4: ');
    eq(aqiSubIndex('SO2', 35.9), 50, 'SO2 35.9 truncates to 35: ');
    eq(aqiSubIndex('NO2', 53.9), 50, 'NO2 53.9 truncates to 53: ');
});

/* -- (c) Unit normalization -------------------------------------------- */

test('unit spellings: micro sign (U+00B5), Greek mu (U+03BC), ug/m3, mg/m3, ppm and ppb', () => {
    // PM accepts both micro spellings and ASCII ug/m3, normalized to display µg/m³.
    for (const unit of ['\u00b5g/m\u00b3', '\u03bcg/m\u00b3', 'ug/m3', 'UG / M3']) {
        const pm25 = normalizeConcentration('PM2.5', 21.4, unit);
        ok(pm25 !== null, `PM2.5 should accept ${unit}`);
        eq(pm25.value, 21.4);
        eq(pm25.display.value, 21.4);
        eq(pm25.display.unit, '\u00b5g/m\u00b3');
        eq(aqiSubIndex('PM2.5', pm25.value), 74);
    }

    // Gas conversions at 25 C / 1 atm (24.45 L/mol).
    const gasVectors = [
        ['O3', 100, '\u00b5g/m\u00b3', 46, 50.94, 'ppb'],
        ['O3', 100, '\u03bcg/m\u00b3', 46, 50.94, 'ppb'],
        ['O3', 100, 'ug/m3', 46, 50.94, 'ppb'],
        ['O3', 120, '\u00b5g/m\u00b3', 71, 61.13, 'ppb'],
        ['O3', 180, '\u00b5g/m\u00b3', 164, 91.69, 'ppb'],
        ['O3', 240, '\u00b5g/m\u00b3', 218, 122.25, 'ppb'],
        ['NO2', 40, '\u00b5g/m\u00b3', 20, 21.26, 'ppb'],
        ['NO2', 40, '\u03bcg/m\u00b3', 20, 21.26, 'ppb'],
        ['NO2', 40, 'ug/m3', 20, 21.26, 'ppb'],
        ['NO2', 100, '\u00b5g/m\u00b3', 50, 53.14, 'ppb'],
        ['NO2', 102, '\u00b5g/m\u00b3', 51, 54.20, 'ppb'],
        ['NO2', 200, '\u00b5g/m\u00b3', 102, 106.28, 'ppb'],
        ['SO2', 20, '\u00b5g/m\u00b3', 10, 7.63, 'ppb'],
        ['SO2', 100, '\u00b5g/m\u00b3', 54, 38.17, 'ppb'],
        ['SO2', 350, '\u00b5g/m\u00b3', 127, 133.59, 'ppb'],
        ['CO', 1000, '\u00b5g/m\u00b3', 9, 0.873, 'ppm'],
        ['CO', 5000, '\u00b5g/m\u00b3', 49, 4.365, 'ppm'],
        ['CO', 5, 'mg/m\u00b3', 49, 4.365, 'ppm'],
        ['CO', 5, 'mg/m3', 49, 4.365, 'ppm'],
        ['CO', 10, 'mg/m\u00b3', 93, 8.729, 'ppm'],
        ['CO', 0.4, 'mg/m\u00b3', 3, 0.349, 'ppm'],
    ];
    for (const [code, val, unit, expectedAqi, expectedDisp, expectedDispUnit] of gasVectors) {
        const norm = normalizeConcentration(code, val, unit);
        ok(norm !== null, `${code} ${val} ${unit} must normalize`);
        eq(norm.display.unit, expectedDispUnit, `${code} display unit: `);
        near(norm.display.value, expectedDisp, 0.02, `${code} ${val} ${unit} display: `);
        eq(aqiSubIndex(code, norm.value), expectedAqi, `${code} ${val} ${unit} AQI: `);
    }

    // ppm and ppb for every gas.
    const ppmPpb = [
        ['O3', 78, 'ppb', 126, 78, 'ppb'],
        ['O3', 0.061, 'ppm', 71, 61, 'ppb'],
        ['NO2', 54, 'ppb', 51, 54, 'ppb'],
        ['NO2', 0.054, 'ppm', 51, 54, 'ppb'],
        ['NO2', 0.0023, 'ppm', 2, 2.3, 'ppb'],
        ['SO2', 20, 'ppb', 29, 20, 'ppb'],
        ['SO2', 0.02, 'ppm', 29, 20, 'ppb'],
        ['CO', 800, 'ppb', 9, 0.8, 'ppm'],
        ['CO', 8.4, 'ppm', 90, 8.4, 'ppm'],
    ];
    for (const [code, val, unit, expectedAqi, expectedDisp, expectedDispUnit] of ppmPpb) {
        const norm = normalizeConcentration(code, val, unit);
        ok(norm !== null, `${code} ${val} ${unit} must normalize`);
        eq(norm.display.unit, expectedDispUnit);
        near(norm.display.value, expectedDisp, 1e-6);
        eq(aqiSubIndex(code, norm.value), expectedAqi, `${code} ${val} ${unit} AQI: `);
    }

    // Unknown units and incompatible PM units return null.
    for (const badUnit of ['particles/cm\u00b3', '%', 'c', '', null, undefined, 'ppmv-unknown']) {
        eq(normalizeConcentration('O3', 100, badUnit), null, `O3 unit ${badUnit}: `);
        eq(normalizeConcentration('PM2.5', 10, badUnit), null, `PM2.5 unit ${badUnit}: `);
    }
    for (const badPmUnit of ['ppm', 'ppb', 'mg/m3', 'mg/m\u00b3']) {
        eq(normalizeConcentration('PM2.5', 10, badPmUnit), null, `PM2.5 in ${badPmUnit}: `);
        eq(normalizeConcentration('PM10', 10, badPmUnit), null, `PM10 in ${badPmUnit}: `);
    }
    for (const badCode of ['temperature', 'relativehumidity', 'no', 'nox', 'bc', 'pm1', null])
        eq(normalizeConcentration(badCode, 10, 'ug/m3'), null, `unknown code ${badCode}: `);
});

/* -- (d) AirNow parsing, classification and freshness ------------------ */

test('AirNow AN-SEA-2P: trailing space in DateObserved, max wins, FR-8 contract', () => {
    const res = parseAirNow(AN_SEA_2P, {nowMs: PINNED_NOW_MS, longitude: LOCATIONS.seattle.lon});
    ok(res !== null);
    eq(res.providerId, 'airnow');
    eq(res.aqi, 42);
    eq(res.categoryIndex, 1);
    eq(res.categoryLabel, 'Good');
    eq(res.dominantPollutant, 'PM2.5');
    eq(res.pollutants.length, 2);
    eq(res.pollutants[0].code, 'PM2.5');
    eq(res.pollutants[0].label, 'PM2.5');
    eq(res.pollutants[0].aqi, 42);
    eq(res.pollutants[0].value, null);
    eq(res.pollutants[0].unit, null);
    eq(res.pollutants[1].code, 'O3');
    eq(res.pollutants[1].aqi, 31);
    eq(res.stationName, 'Seattle-Bellevue-Kent Valley');
    eq(res.distanceKm, null);
    eq(res.observedAtIso, '2026-11-27T13:00');
    eq(res.observedEpochMs, Date.parse('2026-11-27T21:00:00Z'));
    eq(res.isStale, false);
    eq(res.isEstimated, false);
    eq(res.isPreliminary, true);
    eq(res.sourceName, 'AirNow');
    eq(res.upstreamProvider, null);
    eq(res.licenseName, null);
    eq(res.sourceUrl, 'https://www.airnow.gov/');
});

test('AirNow drops -1 and non-numeric AQI; all-missing and empty return null', () => {
    const mixed = parseAirNow(AN_3P_MIXED, {nowMs: PINNED_NOW_MS, longitude: -117.43});
    ok(mixed !== null);
    eq(mixed.aqi, 152);
    eq(mixed.dominantPollutant, 'PM2.5');
    eq(mixed.categoryIndex, 4);
    eq(mixed.categoryLabel, 'Unhealthy');
    eq(mixed.pollutants.length, 2);
    eq(mixed.pollutants[0].code, 'PM2.5');
    eq(mixed.pollutants[1].code, 'O3');

    // Non-numeric AQI values are dropped, never coerced.
    const malformed = [
        {...AN_SEA_2P[0], AQI: '42'},
        {...AN_SEA_2P[0], ParameterName: 'PM2.5', AQI: null},
        {...AN_SEA_2P[0], ParameterName: 'PM10', AQI: NaN},
        {...AN_SEA_2P[0], ParameterName: 'NO2', AQI: Infinity},
        {...AN_SEA_2P[0], ParameterName: 'SO2', AQI: undefined},
    ];
    eq(parseAirNow(malformed, {nowMs: PINNED_NOW_MS, longitude: LOCATIONS.seattle.lon}), null);

    eq(parseAirNow(AN_ALL_MISSING, {nowMs: PINNED_NOW_MS, longitude: LOCATIONS.seattle.lon}), null);
    eq(parseAirNow(AN_EMPTY, {nowMs: PINNED_NOW_MS, longitude: LOCATIONS.seattle.lon}), null);
    eq(parseAirNow(null, {nowMs: PINNED_NOW_MS, longitude: 0}), null);
    eq(parseAirNow({WebServiceError: [{Message: 'err'}]}, {nowMs: PINNED_NOW_MS, longitude: 0}), null);
});

test('AirNow ties are deterministic across record swaps, deduplicates params, ignores server Category', () => {
    const a = parseAirNow(AN_TIE, {nowMs: PINNED_NOW_MS, longitude: LOCATIONS.seattle.lon});
    const b = parseAirNow([...AN_TIE].reverse(), {nowMs: PINNED_NOW_MS, longitude: LOCATIONS.seattle.lon});
    ok(a !== null && b !== null);
    eq(a.aqi, 75);
    eq(a.categoryIndex, 2);
    eq(a.dominantPollutant, 'PM2.5');
    eq(JSON.stringify(a), JSON.stringify(b), 'swapped tie records must yield identical objects: ');

    // OZONE alias, duplicate PM2.5 keeping max, NO2/SO2/CO support, Category mismatch ignored.
    const extra = [
        {...AN_SEA_2P[0], ParameterName: 'OZONE', AQI: 60},
        {...AN_SEA_2P[1], ParameterName: 'PM2.5', AQI: 40},
        {...AN_SEA_2P[1], ParameterName: 'PM2.5', AQI: 152, Category: {Number: 7, Name: 'Unavailable'}},
        {...AN_SEA_2P[0], ParameterName: 'NO2', AQI: 90},
        {...AN_SEA_2P[0], ParameterName: 'UNKNOWN_X', AQI: 999},
    ];
    const parsed = parseAirNow(extra, {nowMs: PINNED_NOW_MS, longitude: LOCATIONS.seattle.lon});
    eq(parsed.aqi, 152);
    eq(parsed.categoryIndex, 4);
    eq(parsed.categoryLabel, 'Unhealthy');
    eq(parsed.pollutants.length, 3);
    eq(parsed.pollutants.map(p => `${p.code}:${p.aqi}`).join(','), 'PM2.5:152,NO2:90,O3:60');
});

test('AirNow AN-BEYOND, AN-STALE-5H, AN-OLD-31H, withFreshness, and LocalTimeZone fallback', () => {
    const beyond = parseAirNow(AN_BEYOND, {nowMs: PINNED_NOW_MS, longitude: LOCATIONS.seattle.lon});
    ok(beyond !== null);
    eq(beyond.aqi, 512);
    eq(beyond.categoryIndex, 6);
    eq(beyond.categoryLabel, 'Hazardous');

    const staleRaw = parseAirNow(AN_STALE_5H, {nowMs: PINNED_NOW_MS, longitude: LOCATIONS.seattle.lon});
    ok(staleRaw !== null);
    eq(staleRaw.aqi, 42);
    eq(staleRaw.isStale, true);
    const staleFresh = withFreshness({...staleRaw, isStale: false}, PINNED_NOW_MS);
    ok(staleFresh !== null);
    eq(staleFresh.isStale, true);

    // 31 h old reading is discarded.
    eq(parseAirNow(AN_OLD_31H, {nowMs: PINNED_NOW_MS, longitude: LOCATIONS.seattle.lon}), null);

    // withFreshness exact boundaries (3 h stale, 24 h expiry, non-mutating).
    const base = parseAirNow(AN_SEA_2P, {nowMs: PINNED_NOW_MS, longitude: LOCATIONS.seattle.lon});
    const t0 = base.observedEpochMs;
    const at2h59 = withFreshness(base, t0 + AQI_STALE_MS - 1);
    eq(at2h59.isStale, false);
    const at3h = withFreshness(base, t0 + AQI_STALE_MS);
    eq(at3h.isStale, true);
    eq(base.isStale, false, 'withFreshness must not mutate input: ');
    const at23h59 = withFreshness(base, t0 + AQI_MAX_AGE_MS - 1);
    ok(at23h59 !== null && at23h59.isStale === true, '23h59m59.999s must stay valid and stale');
    eq(withFreshness(base, t0 + AQI_MAX_AGE_MS), null, 'exact 24h must expire: ');
    eq(withFreshness(base, t0 + AQI_MAX_AGE_MS + 1), null);
    eq(withFreshness(null, PINNED_NOW_MS), null);

    // Unknown LocalTimeZone falls back to Math.round(longitude / 15).
    const unknownTz = AN_SEA_2P.map(r => ({...r, LocalTimeZone: 'XYZ'}));
    const fallback = parseAirNow(unknownTz, {nowMs: PINNED_NOW_MS, longitude: LOCATIONS.seattle.lon});
    ok(fallback !== null);
    eq(fallback.observedAtIso, '2026-11-27T13:00');
    eq(fallback.observedEpochMs, Date.parse('2026-11-27T21:00:00Z'));

    // Hour 0 and hour 23 parse cleanly across US timezones.
    const midnightEst = [{...AN_SEA_2P[1], DateObserved: '2026-11-27', HourObserved: 0, LocalTimeZone: 'EST'}];
    const mRes = parseAirNow(midnightEst, {nowMs: PINNED_NOW_MS, longitude: -74.0});
    ok(mRes !== null);
    eq(mRes.observedAtIso, '2026-11-27T00:00');
    eq(mRes.observedEpochMs, Date.parse('2026-11-27T05:00:00Z'));

    const lateHst = [{...AN_SEA_2P[1], DateObserved: '2026-11-26 ', HourObserved: 23, LocalTimeZone: 'HST'}];
    const hRes = parseAirNow(lateHst, {nowMs: PINNED_NOW_MS, longitude: -157.8});
    ok(hRes !== null);
    eq(hRes.observedAtIso, '2026-11-26T23:00');
    eq(hRes.observedEpochMs, Date.parse('2026-11-27T09:00:00Z'));
});

test('classifyAirNowBody classifies auth, rate-limit, and unknown/HTML bodies', () => {
    eq(classifyAirNowBody(AN_XML_ERR), 'auth');
    eq(classifyAirNowBody('{"WebServiceError":[{"Message":"API key is not active"}]}'), 'auth');
    eq(classifyAirNowBody('<WebServiceError><Message>Hourly limit exceeded</Message></WebServiceError>'), 'rate-limit');
    eq(classifyAirNowBody('Too many requests: rate limit reached'), 'rate-limit');
    eq(classifyAirNowBody('<html><body>503 Service Unavailable</body></html>'), null);
    eq(classifyAirNowBody(''), null);
    eq(classifyAirNowBody(null), null);
    eq(classifyAirNowBody('[]'), null);
});

/* -- (e) OpenAQ v3 station ranking, join and reading builder ----------- */

test('OpenAQ OQ-LOC-BERLIN ranking exclusions and probe order [1004, 1003]', () => {
    const ranked = rankOpenAqStations(OQ_LOC_BERLIN, {
        nowMs: PINNED_NOW_MS,
        latitude: LOCATIONS.berlin.lat,
        longitude: LOCATIONS.berlin.lon,
    });
    // Excludes 1001 (stale), 1002 (mobile while stationary exists), 1005 (weather-only).
    eq(JSON.stringify(ranked.map(s => s.id)), JSON.stringify([1004, 1003, 1006]));
    eq(JSON.stringify(ranked.slice(0, 2).map(s => s.id)), JSON.stringify([1004, 1003]));

    // Mobile station 1002 is used when no stationary station qualifies.
    const mobileOnly = {
        results: OQ_LOC_BERLIN.results.filter(s => s.id === 1001 || s.id === 1002),
    };
    eq(JSON.stringify(rankOpenAqStations(mobileOnly, {
        nowMs: PINNED_NOW_MS,
        latitude: LOCATIONS.berlin.lat,
        longitude: LOCATIONS.berlin.lon,
    }).map(s => s.id)), JSON.stringify([1002]));

    // Empty / stale-only / malformed payloads yield [].
    eq(rankOpenAqStations(OQ_EMPTY, {nowMs: PINNED_NOW_MS, latitude: 52.52, longitude: 13.405}).length, 0);
    eq(rankOpenAqStations({results: null}, {nowMs: PINNED_NOW_MS}).length, 0);
    eq(rankOpenAqStations({}, {nowMs: PINNED_NOW_MS}).length, 0);

    // Haversine fallback when response omits distance.
    const noDist = {
        results: OQ_LOC_BERLIN.results
            .filter(s => s.id === 1004)
            .map(s => ({...s, distance: null})),
    };
    const fallbackStations = rankOpenAqStations(noDist, {
        nowMs: PINNED_NOW_MS,
        latitude: LOCATIONS.berlin.lat,
        longitude: LOCATIONS.berlin.lon,
    });
    eq(fallbackStations.length, 1);
    ok(Number.isFinite(fallbackStations[0].distanceM) && fallbackStations[0].distanceM > 500 &&
        fallbackStations[0].distanceM < 2000,
        `expected ~1180 m haversine distance, got ${fallbackStations[0].distanceM}`);

    // Hostile non-numeric station id is dropped in rankOpenAqStations and rejected in buildOpenAqReading.
    const hostile = {
        results: [{...OQ_LOC_BERLIN.results[3], id: '1004/../../evil'}],
    };
    eq(rankOpenAqStations(hostile, {nowMs: PINNED_NOW_MS, latitude: 52.52, longitude: 13.405}).length, 0);
    eq(buildOpenAqReading(
        {id: '1004/../../evil', name: 'Bad', distanceM: 100, upstreamProvider: null, licenseName: null},
        [{code: 'PM2.5', value: 10, unit: '\u00b5g/m\u00b3', observedMs: PINNED_NOW_MS, localIso: '2026-11-27T22:00'}],
    ), null);
});

test('OpenAQ OQ-LATEST-1004, OQ-LATEST-1004-DEAD, OQ-LATEST-1003, and OQ-US', () => {
    const ranked = rankOpenAqStations(OQ_LOC_BERLIN, {
        nowMs: PINNED_NOW_MS,
        latitude: LOCATIONS.berlin.lat,
        longitude: LOCATIONS.berlin.lon,
    });
    const st1004 = ranked[0];
    const st1003 = ranked[1];

    // Sensor join ignores temperature (9005) and unknown sensor IDs.
    const withUnknown = {
        results: [
            ...OQ_LATEST_1004.results,
            {
                datetime: {utc: '2026-11-27T21:00:00Z', local: '2026-11-27T22:00:00+01:00'},
                value: 999,
                sensorsId: 424242,
                locationsId: 1004,
            },
        ],
    };
    const readings1004 = joinOpenAqLatest(withUnknown, st1004, {nowMs: PINNED_NOW_MS});
    eq(readings1004.length, 4, 'temperature 9005 and unknown 424242 must be ignored: ');

    const res1004 = buildOpenAqReading(st1004, readings1004);
    ok(res1004 !== null);
    eq(res1004.providerId, 'openaq');
    eq(res1004.aqi, 74);
    eq(res1004.categoryIndex, 2);
    eq(res1004.categoryLabel, 'Moderate');
    eq(res1004.dominantPollutant, 'PM2.5');
    eq(res1004.stationName, 'Berlin Mitte (Br\u00fcckenstra\u00dfe)');
    eq(res1004.distanceKm, 4.8);
    eq(res1004.observedAtIso, '2026-11-27T22:00');
    eq(res1004.observedEpochMs, Date.parse('2026-11-27T21:00:00Z'));
    eq(res1004.isStale, false);
    eq(res1004.isEstimated, true);
    eq(res1004.isPreliminary, false);
    eq(res1004.sourceName, 'OpenAQ');
    eq(res1004.upstreamProvider, 'EEA Germany');
    eq(res1004.licenseName, 'CC BY 4.0');
    eq(res1004.sourceUrl, 'https://explore.openaq.org/locations/1004');
    eq(res1004.pollutants.map(p => `${p.code}:${p.aqi}`).join(','), 'PM2.5:74,O3:46,PM10:35,NO2:20');
    eq(res1004.pollutants[0].unit, '\u00b5g/m\u00b3');
    eq(res1004.pollutants[1].unit, 'ppb');

    // Dead readings yield an empty list and buildOpenAqReading returns null.
    const dead = joinOpenAqLatest(OQ_LATEST_1004_DEAD, st1004, {nowMs: PINNED_NOW_MS});
    eq(dead.length, 0);
    eq(buildOpenAqReading(st1004, dead), null);

    // OQ-LATEST-1003 -> 128 with licenseName null.
    const readings1003 = joinOpenAqLatest(OQ_LATEST_1003, st1003, {nowMs: PINNED_NOW_MS});
    const res1003 = buildOpenAqReading(st1003, readings1003);
    ok(res1003 !== null);
    eq(res1003.aqi, 128);
    eq(res1003.categoryIndex, 3);
    eq(res1003.categoryLabel, 'Unhealthy for Sensitive Groups');
    eq(res1003.dominantPollutant, 'PM2.5');
    eq(res1003.stationName, 'Community Sensor Kreuzberg');
    eq(res1003.distanceKm, 1.2);
    eq(res1003.upstreamProvider, 'Community');
    eq(res1003.licenseName, null);
    eq(res1003.sourceUrl, 'https://explore.openaq.org/locations/1003');

    // OQ-US -> 29 with O3 dominant and AirNow / US Public Domain attribution.
    const usRanked = rankOpenAqStations(OQ_US.locations, {
        nowMs: PINNED_NOW_MS,
        latitude: LOCATIONS.washington_dc.lat,
        longitude: LOCATIONS.washington_dc.lon,
    });
    eq(usRanked.length, 1);
    const usReadings = joinOpenAqLatest(OQ_US.latest, usRanked[0], {nowMs: PINNED_NOW_MS});
    const resUs = buildOpenAqReading(usRanked[0], usReadings);
    ok(resUs !== null);
    eq(resUs.aqi, 29);
    eq(resUs.categoryIndex, 1);
    eq(resUs.categoryLabel, 'Good');
    eq(resUs.dominantPollutant, 'O3');
    eq(resUs.pollutants.map(p => `${p.code}:${p.aqi}`).join(','), 'O3:29,PM2.5:24,CO:3,NO2:2,SO2:1');
    eq(resUs.upstreamProvider, 'AirNow');
    eq(resUs.licenseName, 'US Public Domain');
    eq(resUs.sourceUrl, 'https://explore.openaq.org/locations/2178');
});

test('EPA worked multi-pollutant example and deterministic tie-breaking', () => {
    const station = {
        id: 42,
        name: 'Worked Example Station',
        distanceM: 1000,
        upstreamProvider: 'EPA',
        licenseName: null,
    };
    const readings = [
        {code: 'CO', value: 8.4, unit: 'ppm', observedMs: PINNED_NOW_MS, localIso: '2026-11-27T22:00'},
        {code: 'PM2.5', value: 35.9, unit: '\u00b5g/m\u00b3', observedMs: PINNED_NOW_MS, localIso: '2026-11-27T22:00'},
        {code: 'O3', value: 0.07853333, unit: 'ppm', observedMs: PINNED_NOW_MS, localIso: '2026-11-27T22:00'},
    ];
    const worked = buildOpenAqReading(station, readings);
    eq(worked.aqi, 126);
    eq(worked.dominantPollutant, 'O3');
    eq(worked.pollutants.map(p => `${p.code}:${p.aqi}`).join(','), 'O3:126,PM2.5:102,CO:90');

    // Equal sub-indices (PM2.5 9.0 -> 50, O3 0.054 -> 50) pick PM2.5 regardless of order.
    const tieA = buildOpenAqReading(station, [
        {code: 'O3', value: 0.054, unit: 'ppm', observedMs: PINNED_NOW_MS, localIso: '2026-11-27T22:00'},
        {code: 'PM2.5', value: 9.0, unit: '\u00b5g/m\u00b3', observedMs: PINNED_NOW_MS, localIso: '2026-11-27T22:00'},
    ]);
    const tieB = buildOpenAqReading(station, [
        {code: 'PM2.5', value: 9.0, unit: '\u00b5g/m\u00b3', observedMs: PINNED_NOW_MS, localIso: '2026-11-27T22:00'},
        {code: 'O3', value: 0.054, unit: 'ppm', observedMs: PINNED_NOW_MS, localIso: '2026-11-27T22:00'},
    ]);
    eq(tieA.dominantPollutant, 'PM2.5');
    eq(JSON.stringify(tieA), JSON.stringify(tieB));
});

/* -- (f) Negative, NaN, Infinity and non-numeric inputs return null ---- */

test('negative, NaN, Infinity and non-numeric inputs return null everywhere', () => {
    const invalidValues = [-999, -0.1, NaN, Infinity, -Infinity, null, undefined, '12', {}];
    for (const code of AQI_POLLUTANTS) {
        for (const bad of invalidValues) {
            eq(aqiSubIndex(code, bad), null, `aqiSubIndex(${code}, ${String(bad)}): `);
            eq(normalizeConcentration(code, bad, code.startsWith('PM') ? 'ug/m3' : 'ppm'), null,
                `normalizeConcentration(${code}, ${String(bad)}): `);
        }
    }
    eq(aqiSubIndex('UNKNOWN', 10), null);
    eq(aqiSubIndex(null, 10), null);
});

/* -- (g) Secret redaction ---------------------------------------------- */

test('redactSecrets scrubs both canary keys and any API_KEY value', () => {
    const anKey = CANARY_KEYS.airnow;
    const oqKey = CANARY_KEYS.openaq;
    const sample =
        `GET https://www.airnowapi.org/aq/?format=application/json&API_KEY=${anKey}&distance=25 ` +
        `X-API-Key: ${oqKey} api_key=someOtherSecret123`;
    const scrubbed = redactSecrets(sample, [anKey, oqKey]);
    ok(!scrubbed.includes(anKey), 'AirNow canary must be removed');
    ok(!scrubbed.includes(oqKey), 'OpenAQ canary must be removed');
    ok(!scrubbed.includes('someOtherSecret123'), 'any API_KEY value must be removed');
    ok(scrubbed.includes('API_KEY=REDACTED') && scrubbed.includes('api_key=REDACTED'));

    // Also verify all 15 named fixtures are exported in FIXTURES.
    const expectedFixtures = [
        'AN-SEA-2P', 'AN-3P-MIXED', 'AN-ALL-MISSING', 'AN-EMPTY', 'AN-TIE',
        'AN-STALE-5H', 'AN-OLD-31H', 'AN-BEYOND', 'AN-XML-ERR',
        'OQ-LOC-BERLIN', 'OQ-LATEST-1004', 'OQ-LATEST-1004-DEAD',
        'OQ-LATEST-1003', 'OQ-US', 'OQ-EMPTY',
    ];
    for (const key of expectedFixtures)
        ok(FIXTURES[key] !== undefined, `missing fixture ${key}`);
    eq(AQI_CATEGORIES.length, 6);
});

test('B-1 exact 24 h boundary expires consistently across parsers and withFreshness, and aqiCoordBucket rounds to 3 decimals', () => {
    const anBase = parseAirNow(AN_SEA_2P, {nowMs: PINNED_NOW_MS, longitude: LOCATIONS.seattle.lon});
    const tAn = anBase.observedEpochMs;
    ok(parseAirNow(AN_SEA_2P, {nowMs: tAn + AQI_MAX_AGE_MS - 1, longitude: LOCATIONS.seattle.lon}) !== null,
        'parseAirNow accepts age = 24h - 1ms');
    eq(parseAirNow(AN_SEA_2P, {nowMs: tAn + AQI_MAX_AGE_MS, longitude: LOCATIONS.seattle.lon}), null,
        'parseAirNow expires age = exact 24h: ');

    const st1004Raw = OQ_LOC_BERLIN.results.find(s => s.id === 1004);
    const tLoc = Date.parse(st1004Raw.datetimeLast.utc);
    eq(rankOpenAqStations({results: [st1004Raw]}, {
        nowMs: tLoc + AQI_MAX_AGE_MS - 1,
        latitude: LOCATIONS.berlin.lat,
        longitude: LOCATIONS.berlin.lon,
    }).length, 1, 'rankOpenAqStations accepts age = 24h - 1ms: ');
    eq(rankOpenAqStations({results: [st1004Raw]}, {
        nowMs: tLoc + AQI_MAX_AGE_MS,
        latitude: LOCATIONS.berlin.lat,
        longitude: LOCATIONS.berlin.lon,
    }).length, 0, 'rankOpenAqStations expires age = exact 24h: ');

    const [st1004] = rankOpenAqStations({results: [st1004Raw]}, {
        nowMs: PINNED_NOW_MS,
        latitude: LOCATIONS.berlin.lat,
        longitude: LOCATIONS.berlin.lon,
    });
    const tLatest = Date.parse(OQ_LATEST_1004.results[0].datetime.utc);
    ok(joinOpenAqLatest(OQ_LATEST_1004, st1004, {nowMs: tLatest + AQI_MAX_AGE_MS - 1}).length > 0,
        'joinOpenAqLatest accepts age = 24h - 1ms');
    eq(joinOpenAqLatest(OQ_LATEST_1004, st1004, {nowMs: tLatest + AQI_MAX_AGE_MS}).length, 0,
        'joinOpenAqLatest expires age = exact 24h: ');

    eq(aqiCoordBucket(37.7749, -122.4194), '37.775,-122.419');
    eq(aqiCoordBucket(37.77494, -122.41944), '37.775,-122.419');
    eq(aqiCoordBucket(35.6762, 139.6503), '35.676,139.650');
    eq(aqiCoordBucket(NaN, -122.4), null);
    eq(aqiCoordBucket(37.77, undefined), null);
    eq(aqiCoordBucket(null, null), null);
});

/* -- Security review F-3 / F-4 locks ------------------------------------ */

const HOUR = 3600 * 1000;
const clone = v => JSON.parse(JSON.stringify(v));  // GJS has no structuredClone
const UNSAFE_CHARS_RE = /[\u0000-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/;
const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
// The measured F-3 probe: 5,007 chars with a right-to-left override and a newline.
const HOSTILE = `‮Evil${'A'.repeat(5000)}\nline2`;

function assertCleanLabel(text, label) {
    ok(typeof text === 'string', `${label}: not a string`);
    ok(Array.from(text).length <= 80, `${label}: ${Array.from(text).length} code points`);
    ok(!UNSAFE_CHARS_RE.test(text), `${label}: control or bidi character survived`);
    ok(!LONE_SURROGATE_RE.test(text), `${label}: split surrogate pair`);
}

function berlinStation(mutate = () => {}) {
    const raw = clone(OQ_LOC_BERLIN);
    raw.results.forEach(mutate);
    return rankOpenAqStations(raw, {nowMs: PINNED_NOW_MS, latitude: LOCATIONS.berlin.lat,
        longitude: LOCATIONS.berlin.lon}).find(st => st.id === 1004);
}

test('F-3 cleanText: one line, no control/bidi characters, at most 80 code points, never splits a pair', () => {
    const out = cleanText(HOSTILE);
    assertCleanLabel(out, 'hostile');
    ok(out.startsWith('EvilAAA'), `unexpected head ${out.slice(0, 10)}`);
    ok(out.endsWith('…'), 'a cut must end in an ellipsis');

    const emoji = cleanText(`${'a'.repeat(78)}\u{1F600}${'b'.repeat(10)}`);
    assertCleanLabel(emoji, 'emoji at the cut');
    eq(emoji, `${'a'.repeat(78)}\u{1F600}…`);

    eq(cleanText('Berlin Mitte'), 'Berlin Mitte');
    eq(cleanText('  Kent\tValley \r\n North  '), 'Kent Valley North');
    eq(cleanText('⁧שלום⁩'), 'שלום');
    eq(cleanText('x'.repeat(80)), 'x'.repeat(80));
    eq(cleanText(null), '');
    eq(cleanText(42), '');
});

test('F-3 OpenAQ station, provider and license text and AirNow ReportingArea reach the reading cleaned', () => {
    const station = berlinStation(loc => {
        loc.name = HOSTILE;
        loc.provider = {id: 1, name: HOSTILE};
        loc.licenses = [{id: 1, name: `\u0085${HOSTILE}`}];
    });
    ok(station, 'station 1004 must still rank');
    for (const field of ['name', 'upstreamProvider', 'licenseName'])
        assertCleanLabel(station[field], `station.${field}`);

    const reading = buildOpenAqReading(station,
        joinOpenAqLatest(OQ_LATEST_1004, station, {nowMs: PINNED_NOW_MS}));
    ok(reading, 'reading must build');
    for (const field of ['stationName', 'upstreamProvider', 'licenseName'])
        assertCleanLabel(reading[field], `reading.${field}`);

    // buildOpenAqReading cleans on its own too (stations can come from a cache).
    const direct = buildOpenAqReading({...station, name: HOSTILE, licenseName: '‮\n'},
        joinOpenAqLatest(OQ_LATEST_1004, station, {nowMs: PINNED_NOW_MS}));
    assertCleanLabel(direct.stationName, 'direct stationName');
    eq(direct.licenseName, null, 'a license that cleans to nothing is null');

    const airnow = clone(AN_SEA_2P).map(r => ({...r, ReportingArea: HOSTILE}));
    assertCleanLabel(parseAirNow(airnow, {nowMs: PINNED_NOW_MS}).stationName, 'AirNow ReportingArea');
});

test('F-4 future-dated readings are dropped beyond 1 h of clock skew and never stay fresh', () => {
    eq(AQI_FUTURE_SKEW_MS, HOUR);

    // AirNow: a PM2.5 row dated two days ahead must not win over today's O3 row.
    const an = clone(AN_SEA_2P);
    an[1].DateObserved = '2026-11-29';
    const anReading = parseAirNow(an, {nowMs: PINNED_NOW_MS});
    eq(anReading.dominantPollutant, 'O3');
    eq(anReading.aqi, 31);
    eq(anReading.pollutants.length, 1);

    // OpenAQ: +2 h is dropped, +30 min (clock skew) is kept.
    const station = berlinStation();
    const latest = clone(OQ_LATEST_1004);
    latest.results[0].datetime.utc = new Date(PINNED_NOW_MS + 2 * HOUR).toISOString();
    latest.results[1].datetime.utc = new Date(PINNED_NOW_MS + HOUR / 2).toISOString();
    const joined = joinOpenAqLatest(latest, station, {nowMs: PINNED_NOW_MS});
    const sids = Object.keys(station.sensors).map(Number);
    eq(joined.length, OQ_LATEST_1004.results.filter(r => sids.includes(r.sensorsId)).length - 1,
        'only the +2 h row is dropped');
    ok(joined.some(r => r.observedMs === PINNED_NOW_MS + HOUR / 2), '+30 min row kept');

    // withFreshness: the measured case, dated two days ahead, read 40 h after fetch.
    const base = parseAirNow(AN_SEA_2P, {nowMs: PINNED_NOW_MS});
    const ahead = {...base, observedEpochMs: PINNED_NOW_MS + 48 * HOUR};
    eq(withFreshness(ahead, PINNED_NOW_MS), null, 'two days ahead at fetch');
    eq(withFreshness(ahead, PINNED_NOW_MS + 40 * HOUR), null, 'still 8 h ahead 40 h later');
    const skewed = withFreshness({...base, observedEpochMs: PINNED_NOW_MS + HOUR / 2}, PINNED_NOW_MS);
    ok(skewed && skewed.isStale === false, '+30 min skew is accepted as fresh');
});

test('F-4 AQI above AQI_MAX_VALUE is rejected for AirNow and computed OpenAQ readings', () => {
    eq(AQI_MAX_VALUE, 2000);
    const an = clone(AN_SEA_2P);
    for (const bad of [1e300, 2001]) {
        an[1].AQI = bad;
        const r = parseAirNow(an, {nowMs: PINNED_NOW_MS});
        eq(r.aqi, 31, `AQI ${bad} must be skipped:`);
        eq(r.pollutants.some(p => p.aqi > AQI_MAX_VALUE), false);
    }
    an[1].AQI = 2000;
    eq(parseAirNow(an, {nowMs: PINNED_NOW_MS}).aqi, 2000, 'the bound itself is kept');

    // OpenAQ: lookupRows extrapolates past 500, so a broken PM2.5 feed must not
    // become an absurd Hazardous reading; the other pollutants still build one.
    const station = berlinStation();
    const pmSid = Number(Object.keys(station.sensors).find(sid => station.sensors[sid].code === 'PM2.5'));
    ok(Number.isSafeInteger(pmSid), 'station 1004 has a PM2.5 sensor');
    const latest = clone(OQ_LATEST_1004);
    const pmRow = latest.results.find(r => r.sensorsId === pmSid);
    pmRow.value = 1e6;
    const reading = buildOpenAqReading(station, joinOpenAqLatest(latest, station, {nowMs: PINNED_NOW_MS}));
    ok(reading, 'other pollutants still build a reading');
    ok(reading.aqi <= AQI_MAX_VALUE, `aqi ${reading.aqi}`);
    eq(reading.pollutants.some(p => p.code === 'PM2.5'), false, 'PM2.5 row dropped');

    const pmOnly = {...latest, results: [pmRow]};
    eq(buildOpenAqReading(station, joinOpenAqLatest(pmOnly, station, {nowMs: PINNED_NOW_MS})), null);
});

report('aqi');
