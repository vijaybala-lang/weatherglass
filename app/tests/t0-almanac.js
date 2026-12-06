// t0-almanac.js — T0 verification & REGRESSION LOCK for app/src/almanac.js
// (design-doc.md §4.5, §7.3):
//   - REGRESSION LOCK: Tokyo local-noon altitude is positive when fed a UTC
//     instant (at f7f1e2f, citypage.js:203-205 fed cityWallMs, yielding -54.5°).
//   - sunTimes() for Tromsø polar night (Dec 21) and polar day (Jun 21).
//   - sunTimes() for normal & dateline zones, isDayAt(), and clock-seeded moonPhase().

import { section, check, finish } from './lib/harness.js';
import { TestClock } from './lib/fake-clock.js';
import { setClock, resetClock } from '../src/clock.js';
import { setTranslator, resetTranslator } from '../src/i18n.js';
import { cityNaiveToInstant } from '../src/timezone.js';
import {
    sunGeometry, sunShade, sunTimes, isDayAt, moonPhase, NEW_MOON_EPOCH,
} from '../src/almanac.js';

section('REGRESSION LOCK: Tokyo local noon altitude is positive');

{
    const TOKYO_LAT = 35.6895;
    const TOKYO_LON = 139.6917;
    // 2026-11-28T12:00 Asia/Tokyo == 2026-11-28T03:00:00Z
    const tokyoNoonUtc = cityNaiveToInstant('2026-11-28T12:00', 'Asia/Tokyo');
    const tokyoMidnightUtc = cityNaiveToInstant('2026-11-28T00:00', 'Asia/Tokyo');

    check('Tokyo local noon converts to 2026-11-28T03:00:00Z',
        tokyoNoonUtc === Date.UTC(2026, 10, 28, 3, 0));

    const noonGeo = sunGeometry(TOKYO_LAT, TOKYO_LON, tokyoNoonUtc);
    check('REGRESSION LOCK: Tokyo local-noon sunGeometry altitude is positive (~32.6°)',
        noonGeo.altitude > 30 && noonGeo.altitude < 36,
        `altitude=${noonGeo.altitude.toFixed(2)}°`);

    const noonShade = sunShade('tokyo-noon-lock', TOKYO_LAT, TOKYO_LON, tokyoNoonUtc);
    check('Tokyo local-noon sunShade has high solar climb and zero horizon glow',
        noonShade.solar !== null && noonShade.solar > 0.9 && noonShade.glow === 0,
        JSON.stringify(noonShade));

    check('isDayAt is true at Tokyo local noon and false at Tokyo local midnight',
        isDayAt(TOKYO_LAT, TOKYO_LON, tokyoNoonUtc) === true
        && isDayAt(TOKYO_LAT, TOKYO_LON, tokyoMidnightUtc) === false);

    // Confirm default clock path in sunShade / isDayAt
    const tc = new TestClock(tokyoNoonUtc);
    setClock(tc);
    const defaultShade = sunShade('tokyo-noon-default', TOKYO_LAT, TOKYO_LON);
    check('sunShade & isDayAt default to clock.now() UTC instant',
        defaultShade.solar > 0.9 && isDayAt(TOKYO_LAT, TOKYO_LON) === true);
    resetClock();
}

section('Tromsø polar night, polar day, and equinox');

{
    const TROMSO_LAT = 69.6492;
    const TROMSO_LON = 18.9553;
    const ZONE = 'Europe/Oslo';

    const polarNight = sunTimes(TROMSO_LAT, TROMSO_LON, '2026-12-21', ZONE);
    check('Tromsø 2026-12-21 is polar-night (sunrise/sunset null, daylightSec 0)',
        polarNight.sunSource === 'polar-night'
        && polarNight.sunrise === null
        && polarNight.sunset === null
        && polarNight.daylightSec === 0,
        JSON.stringify(polarNight));

    const polarDay = sunTimes(TROMSO_LAT, TROMSO_LON, '2026-06-21', ZONE);
    check('Tromsø 2026-06-21 is polar-day (sunrise/sunset null, daylightSec 86400)',
        polarDay.sunSource === 'polar-day'
        && polarDay.sunrise === null
        && polarDay.sunset === null
        && polarDay.daylightSec === 86400,
        JSON.stringify(polarDay));

    const equinox = sunTimes(TROMSO_LAT, TROMSO_LON, '2026-03-21', ZONE);
    check('Tromsø 2026-03-21 equinox is almanac with valid sunrise < sunset',
        equinox.sunSource === 'almanac'
        && equinox.sunrise?.startsWith('2026-03-21T')
        && equinox.sunset?.startsWith('2026-03-21T')
        && equinox.sunrise < equinox.sunset
        && equinox.daylightSec > 40_000 && equinox.daylightSec < 48_000,
        JSON.stringify(equinox));
}

section('sunTimes across diverse longitudes & dateline');

{
    const cases = [
        ['Tokyo', 35.6895, 139.6917, '2026-11-28', 'Asia/Tokyo'],
        ['San Francisco', 37.7749, -122.4194, '2026-11-28', 'America/Los_Angeles'],
        ['Kathmandu (+05:45)', 27.7172, 85.3240, '2026-11-28', 'Asia/Kathmandu'],
        ['Auckland (+13:00 dateline)', -36.8485, 174.7633, '2026-11-28', 'Pacific/Auckland'],
        ['Kiritimati (+14:00 dateline)', 1.8721, -157.4278, '2026-11-28', 'Pacific/Kiritimati'],
        ['Attu Island (-10:00 east lon)', 52.84, 173.17, '2026-11-28', 'America/Adak'],
        ['Uelen (+12:00 west lon)', 66.16, -169.8, '2026-06-01', 'Asia/Anadyr'],
    ];
    for (const [label, lat, lon, dateIso, iana] of cases) {
        const st = sunTimes(lat, lon, dateIso, iana);
        check(`sunTimes(${label}) returns same-date almanac sunrise < sunset`,
            st.sunSource === 'almanac'
            && st.sunrise?.startsWith(`${dateIso}T`)
            && st.sunset?.startsWith(`${dateIso}T`)
            && st.sunrise < st.sunset
            && st.daylightSec > 25_000 && st.daylightSec < 80_000,
            JSON.stringify(st));
    }

    // H3: ±24 h UTC day shift guarantees solar midpoint stays within ±12 h of local noon
    // even when noonUtc is 12:00Z and equation-of-time pushes solarMid > noonUtc + 12 h
    // (where a ±12 h shift would stay on the same UTC dayStart).
    {
        const dateIso = '2026-02-11';
        const st = sunTimes(0, -180, dateIso, 'UTC');
        const noonUtc = cityNaiveToInstant(`${dateIso}T12:00`, 'UTC');
        const srMs = cityNaiveToInstant(st.sunrise, 'UTC');
        const ssMs = cityNaiveToInstant(st.sunset, 'UTC');
        const midDiffH = Math.abs(((srMs + ssMs) / 2 - noonUtc) / 3600e3);
        check('sunTimes ±24 h dateline shift keeps solar midpoint within 12 h of local noon',
            st.sunSource === 'almanac' && midDiffH <= 12.01,
            `midDiffH=${midDiffH.toFixed(3)} ${JSON.stringify(st)}`);
    }

    const bad = sunTimes(35.6895, 139.6917, '2026-11-28', 'Invalid/Zone');
    check('sunTimes with invalid zone returns null times safely',
        bad.sunrise === null && bad.sunset === null && bad.daylightSec === null);
}

section('moonPhase uses injected clock and i18n');

{
    const tc = new TestClock(NEW_MOON_EPOCH);
    setClock(tc);
    const mp = moonPhase();
    check('moonPhase() defaults to clock.now() -> New moon at epoch',
        mp.name === 'New moon' && mp.illum < 0.01);

    setTranslator(s => `<${s}>`);
    check('moonPhase() translates phase name via i18n',
        moonPhase().name === '<New moon>');
    resetTranslator();
    resetClock();
}

finish('ALMANAC');
