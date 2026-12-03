// t0-chart.js — hermetic T0 tests for S5 chart geometry, hourAtX (edges,
// midpoints, short slices, RTL), readoutPillRect clamping at 390 and 1040,
// defaultCursorHour, readoutModel, morphPair, ease, hourlyPillsMetrics, and
// zero-raster crosshair painting.

import Cairo from 'gi://cairo?version=1.0';
import { section, check, finish } from './lib/harness.js';
import {
    chartGeometry, hourAtX, defaultCursorHour, readoutModel, readoutPillRect,
    paintCrosshair, morphPair, ease, ChartRaster, CHART_SERIES,
} from '../src/chart.js';
import {
    SOLID_SCRIM_DARK, SOLID_SCRIM_LIGHT, CHART_SERIES_RGB,
} from '../src/tokens.js';
import { hourlyPillsMetrics, paintHourlyPills } from '../src/hourly-pills.js';
import { daySlice } from '../src/timezone.js';

function makeHourly(days = 3, startMinute = 0) {
    const time = [], temp = [], precipProb = [], wind = [], windDeg = [], code = [], isDay = [];
    const mm = String(startMinute).padStart(2, '0');
    for (let d = 0; d < days; d++) {
        for (let h = 0; h < 24; h++) {
            time.push(`2026-10-${String(14 + d).padStart(2, '0')}T${String(h).padStart(2, '0')}:${mm}`);
            temp.push(15 + h * 0.5 + d);
            precipProb.push((h * 5) % 100);
            wind.push(10 + (h % 8) * 2);
            windDeg.push((h * 15) % 360);
            code.push(h % 2 === 0 ? 2 : 61);
            isDay.push(h >= 6 && h <= 18 ? 1 : 0);
        }
    }
    return { time, temp, precipProb, wind, windDeg, code, isDay };
}

const hourly = makeHourly(3);
const daily = [{ date: '2026-10-14' }, { date: '2026-10-15' }, { date: '2026-10-16' }];
const cityWall = Date.UTC(2026, 9, 14, 10, 0);
const todaySlice = daySlice(hourly, daily, 0, cityWall);
const tomorrowSlice = daySlice(hourly, daily, 1, cityWall);

// --- 1. chartGeometry & hourAtX ---------------------------------------------
section('hourAtX: edges, midpoints, short slices, and RTL');

check('hourAtX returns -1 for null or empty slice',
    hourAtX(100, 400, null, false) === -1
    && hourAtX(100, 400, { time: [] }, false) === -1
    && hourAtX(100, 400, { time: [] }, true) === -1);

const oneSlice = { time: ['2026-10-14T12:00'] };
check('hourAtX returns 0 for 1-element slice in LTR and RTL',
    hourAtX(0, 390, oneSlice, false) === 0
    && hourAtX(390, 390, oneSlice, false) === 0
    && hourAtX(0, 390, oneSlice, true) === 0
    && hourAtX(390, 390, oneSlice, true) === 0);

for (const w of [390, 1040]) {
    const n = tomorrowSlice.time.length;
    const gLtr = chartGeometry(w, 216, n, { rtl: false });
    const gRtl = chartGeometry(w, 216, n, { rtl: true });

    check(`LTR edges clamp to [0, ${n - 1}] at width ${w}`,
        hourAtX(-50, w, tomorrowSlice, false) === 0
        && hourAtX(0, w, tomorrowSlice, false) === 0
        && hourAtX(gLtr.plotLeft, w, tomorrowSlice, false) === 0
        && hourAtX(gLtr.plotRight, w, tomorrowSlice, false) === n - 1
        && hourAtX(w, w, tomorrowSlice, false) === n - 1
        && hourAtX(w + 50, w, tomorrowSlice, false) === n - 1);

    check(`RTL edges clamp mirrored to [${n - 1}, 0] at width ${w}`,
        hourAtX(-50, w, tomorrowSlice, true) === n - 1
        && hourAtX(0, w, tomorrowSlice, true) === n - 1
        && hourAtX(gRtl.plotLeft, w, tomorrowSlice, true) === n - 1
        && hourAtX(gRtl.plotRight, w, tomorrowSlice, true) === 0
        && hourAtX(w, w, tomorrowSlice, true) === 0
        && hourAtX(w + 50, w, tomorrowSlice, true) === 0);

    let ltrExact = true;
    let rtlExact = true;
    for (let i = 0; i < n; i++) {
        if (hourAtX(gLtr.xOf(i), w, tomorrowSlice, false) !== i) ltrExact = false;
        if (hourAtX(gRtl.xOf(i), w, tomorrowSlice, true) !== i) rtlExact = false;
    }
    check(`hourAtX round-trips every xOf(i) at width ${w} (LTR & RTL)`,
        ltrExact && rtlExact, `ltr=${ltrExact} rtl=${rtlExact}`);
}

{
    const short5 = { time: ['00', '01', '02', '03', '04'].map(h => `2026-10-14T${h}:00`) };
    const g5 = chartGeometry(500, 216, 5, { rtl: false });
    const midX = (g5.plotLeft + g5.plotRight) / 2;
    check('midpoint of 5-point slice maps to index 2 in LTR and RTL',
        hourAtX(midX, 500, short5, false) === 2
        && hourAtX(midX, 500, short5, true) === 2);

    const between01 = (g5.xOf(0) + g5.xOf(1)) / 2;
    check('just left/right of midpoint snaps to nearer neighbor (LTR)',
        hourAtX(between01 - 1, 500, short5, false) === 0
        && hourAtX(between01 + 1, 500, short5, false) === 1);

    const g5Rtl = chartGeometry(500, 216, 5, { rtl: true });
    const between01Rtl = (g5Rtl.xOf(0) + g5Rtl.xOf(1)) / 2;
    check('just left/right of midpoint snaps to nearer neighbor (RTL)',
        hourAtX(between01Rtl + 1, 500, short5, true) === 0
        && hourAtX(between01Rtl - 1, 500, short5, true) === 1);

    const short2 = { time: ['2026-10-14T00:00', '2026-10-14T01:00'] };
    check('2-point short slice splits cleanly at center',
        hourAtX(100, 500, short2, false) === 0
        && hourAtX(400, 500, short2, false) === 1
        && hourAtX(100, 500, short2, true) === 1
        && hourAtX(400, 500, short2, true) === 0);
}

// --- 2. defaultCursorHour ---------------------------------------------------
section('defaultCursorHour: today now+3h and future nearest 12:00');

check('empty slice defaultCursorHour is -1', defaultCursorHour({ time: [] }) === -1);
check('1-element slice defaultCursorHour is 0', defaultCursorHour(oneSlice) === 0);
{
    // todaySlice at 10:00 with 2 h backfill starts at 08:00 (idx 0); now=10:00 (idx 2); now+3h=13:00 (idx 5)
    const idx = defaultCursorHour(todaySlice);
    check('today defaultCursorHour lands on now + 3 h (13:00)',
        todaySlice.time[idx] === '2026-10-14T13:00',
        `idx=${idx} time=${todaySlice.time[idx]}`);
}
{
    const idx = defaultCursorHour(tomorrowSlice);
    check('future day defaultCursorHour lands on 12:00',
        tomorrowSlice.time[idx] === '2026-10-15T12:00',
        `idx=${idx} time=${tomorrowSlice.time[idx]}`);
}
{
    // +05:45 zone slice: 11:45 is 15 min from 12:00 vs 12:45 is 45 min from 12:00
    const kathSlice = daySlice(makeHourly(3, 45), daily, 1, cityWall);
    const idx = defaultCursorHour(kathSlice);
    check('future day with :45 stamps selects nearest to 12:00 (11:45)',
        kathSlice.time[idx] === '2026-10-15T11:45',
        `idx=${idx} time=${kathSlice.time[idx]}`);
}

// --- 3. readoutPillRect clamping --------------------------------------------
section('readoutPillRect: strictly inside [0, width] at 390 and 1040');

for (const width of [390, 1040]) {
    let allInside = true;
    for (const pillW of [120, 240, 360, 420]) {
        for (const xCenter of [-50, 0, 12, width / 2, width - 12, width, width + 50]) {
            const r = readoutPillRect(xCenter, pillW, 28, width, 6);
            if (!(r.x >= 0 && r.x + r.width <= width && r.right <= width && r.width <= width)) {
                allInside = false;
                printerr(`OUT OF BOUNDS w=${width} pillW=${pillW} xCenter=${xCenter} rect=${JSON.stringify(r)}`);
            }
        }
    }
    check(`readoutPillRect always strictly inside [0, ${width}]`, allInside);

    const centered = readoutPillRect(width / 2, 200, 28, width, 6);
    check(`readoutPillRect centers cleanly at width ${width}`,
        Math.abs(centered.x - (width / 2 - 100)) < 1e-6 && centered.width === 200);
}

// --- 4. hourlyPillsMetrics fits 390 for both modes --------------------------
section('hourlyPillsMetrics: fits 390 px for rich-pills and gauge-pills');

for (const mode of ['rich-pills', 'gauge-pills']) {
    const m = hourlyPillsMetrics(390, 24, mode);
    check(`${mode} fits 390 px width cleanly`,
        m.availW > 0
        && m.availW <= 390
        && m.padX * 2 + m.pillW <= 390
        && m.navW * 2 + m.pillW <= 390
        && m.pillW < m.availW
        && m.stepPx > 0
        && m.stepPx < m.availW
        && m.maxScroll > 0
        && m.visibleCount >= 4,
        JSON.stringify(m));

    const shortM = hourlyPillsMetrics(390, 3, mode);
    check(`${mode} with 3 pills has maxScroll === 0`,
        shortM.maxScroll === 0 && shortM.totalW <= shortM.availW,
        JSON.stringify(shortM));

    const narrowM = hourlyPillsMetrics(390, 24, mode, { narrow: true });
    const wideM = hourlyPillsMetrics(744, 24, mode, { narrow: false });
    check(`${mode} responsive stepper gutters clear narrow (44 px) and wide (22 px) steppers`,
        narrowM.navW === 44 && narrowM.padX >= 50
        && wideM.navW === 22 && wideM.padX >= 28
        && narrowM.padX > wideM.padX,
        JSON.stringify({ narrow: { navW: narrowM.navW, padX: narrowM.padX }, wide: { navW: wideM.navW, padX: wideM.padX } }));

    for (const [w, narrow] of [[390, true], [744, false]]) {
        let probe = null;
        const surf = new Cairo.ImageSurface(Cairo.Format.ARGB32, w, narrow ? 174 : 174);
        const cr = new Cairo.Context(surf);
        paintHourlyPills(cr, w, 174, {
            slice: tomorrowSlice,
            mode,
            narrow,
            scrollPx: 0,
            drawNavOverlays: false,
            pillsProbe: info => { probe = info; },
        });
        const expected = hourlyPillsMetrics(w, tomorrowSlice.time.length, mode, { narrow });
        check(`${mode} (${w} px, scroll 0) starts first pill at padX with symmetric clip and right edge fade`,
            probe !== null
            && probe.visiblePills.length > 0
            && probe.visiblePills[0].x === expected.padX
            && probe.clipLeft === expected.padX
            && probe.clipRight === w - expected.padX
            && probe.fadeLeft === false
            && probe.fadeRight === true
            && probe.fadeW === 28,
            JSON.stringify(probe));
    }
}

// --- 5. readoutModel against a slice ----------------------------------------
section('readoutModel: metric/imperial, 12h/24h, narrow, and null safety');

{
    const mWide = readoutModel(tomorrowSlice, 14, { units: 'metric', h12: false, narrow: false });
    check('readoutModel metric 24h wide matches slice[14]',
        mWide.time === '14:00'
        && mWide.conditionText === 'Partly cloudy'
        && mWide.code === 2
        && mWide.isDay === true
        && mWide.temp === '23°'
        && mWide.precipProb === '70%'
        && mWide.wind === '22 km/h'
        && mWide.windDir === 'SSW'
        && mWide.a11yText.includes('14:00')
        && mWide.a11yText.includes('Partly cloudy')
        && mWide.a11yText.includes('23°')
        && mWide.a11yText.includes('70%')
        && mWide.a11yText.includes('22 km/h'),
        JSON.stringify(mWide));

    const mImp12 = readoutModel(tomorrowSlice, 14, { units: 'imperial', h12: true, narrow: false });
    check('readoutModel imperial 12h converts temp & wind and uses PM',
        mImp12.time === '02:00 PM'
        && mImp12.temp === '73°'
        && mImp12.wind === '14 mph'
        && mImp12.a11yText.includes('02:00 PM')
        && mImp12.a11yText.includes('73°')
        && mImp12.a11yText.includes('14 mph'),
        JSON.stringify(mImp12));

    const mNarrow = readoutModel(tomorrowSlice, 14, { units: 'metric', h12: false, narrow: true });
    check('readoutModel narrow sets conditionText to null while keeping a11yText complete',
        mNarrow.conditionText === null
        && mNarrow.a11yText.includes('Partly cloudy')
        && mNarrow.temp === '23°',
        JSON.stringify(mNarrow));

    const nullSlice = {
        time: ['2026-10-15T06:00'],
        temp: [null],
        precipProb: [null],
        wind: [null],
        windDeg: [null],
        code: [null],
        isDay: [1],
    };
    const mNull = readoutModel(nullSlice, 0, { units: 'metric', h12: false, narrow: false });
    check('readoutModel preserves null code (no coercion to 0) and uses em-dash',
        mNull.code === null
        && mNull.conditionText === 'Unknown'
        && mNull.temp === '—'
        && mNull.precipProb === '—'
        && mNull.wind === '—'
        && mNull.windDir === '',
        JSON.stringify(mNull));

    check('readoutModel returns null for out-of-range index',
        readoutModel(tomorrowSlice, -1, {}) === null
        && readoutModel(tomorrowSlice, 999, {}) === null
        && readoutModel(null, 0, {}) === null);
}

// --- 6. morphPair & ease ----------------------------------------------------
section('morphPair and ease');

{
    const eq = morphPair([10, 20, 30], [1, 2, 3]);
    check('morphPair passes equal-length arrays through',
        eq !== null && eq[0].join(',') === '10,20,30' && eq[1].join(',') === '1,2,3');

    const resampled = morphPair([0, 10, 20], [1, 2, 3, 4, 5]);
    check('morphPair resamples mismatched lengths pinning endpoints and interpolating interior',
        resampled !== null
        && resampled[0].length === 5
        && resampled[0][0] === 0
        && resampled[0][1] === 5
        && resampled[0][2] === 10
        && resampled[0][3] === 15
        && resampled[0][4] === 20,
        JSON.stringify(resampled?.[0]));

    const todayToFuture = morphPair(todaySlice.temp, tomorrowSlice.temp);
    check('morphPair aligns rolling Today (26 pts) onto 24 h future slice',
        todayToFuture !== null
        && todayToFuture[0].length === tomorrowSlice.temp.length
        && todayToFuture[0][0] === todaySlice.temp[0]
        && todayToFuture[0].at(-1) === todaySlice.temp.at(-1));

    check('morphPair returns null on empty or single-point mismatched input',
        morphPair([], [1, 2]) === null
        && morphPair([1, 2], []) === null
        && morphPair([1], [1, 2, 3]) === null);

    check('ease(0)=0, ease(0.5)=0.875, ease(1)=1, monotonic',
        ease(0) === 0
        && Math.abs(ease(0.5) - 0.875) < 1e-9
        && ease(1) === 1
        && ease(0.25) < ease(0.5) && ease(0.5) < ease(0.75));
}

// --- 7. paintCrosshair never touches ChartRaster ----------------------------
section('paintCrosshair zero-raster overlay guarantee');

{
    const surf = new Cairo.ImageSurface(Cairo.Format.ARGB32, 600, 216);
    const cr = new Cairo.Context(surf);
    const raster = new ChartRaster();
    const state = { slice: tomorrowSlice, metric: 'temp', units: 'metric', dark: true };
    raster.paint(cr, 600, 216, 1, state);
    const before = raster.rasters;
    for (let i = 0; i < tomorrowSlice.time.length; i++) {
        raster.paint(cr, 600, 216, 1, state);
        paintCrosshair(cr, 600, 216, { ...state, index: i, yBounds: raster.lastYBounds });
    }
    check('24-hour crosshair overlay sweep performs 0 additional rasterizations',
        before === 1 && raster.rasters === 1,
        `before=${before} after=${raster.rasters}`);
}

section('Canvas token deduplication (tokens.js single source of truth)');
{
    check('CHART_SERIES references frozen CHART_SERIES_RGB tuples from tokens.js',
        Object.isFrozen(CHART_SERIES_RGB)
        && CHART_SERIES.temp.rgb === CHART_SERIES_RGB.temp
        && CHART_SERIES.precip.rgb === CHART_SERIES_RGB.precip
        && CHART_SERIES.wind.rgb === CHART_SERIES_RGB.wind);
    check('SOLID_SCRIM_DARK and SOLID_SCRIM_LIGHT are frozen 4-element RGBA tuples in tokens.js',
        Object.isFrozen(SOLID_SCRIM_DARK) && SOLID_SCRIM_DARK.length === 4
        && Object.isFrozen(SOLID_SCRIM_LIGHT) && SOLID_SCRIM_LIGHT.length === 4);
}

finish('T0 CHART');
