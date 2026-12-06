// t0-astro.js — T0 unit tests and REGRESSION LOCK for app/src/astro.js
// (design-doc.md §§4.5, 4.10, 7.3):
// - REGRESSION LOCK: Daylight value is strictly one of the four defined
//   strings and NEVER contains "· –" (f7f1e2f citypage.js:947 defect).
// - Solar arc progress at sunrise, noon, sunset, before/after daylight.
// - Polar day & polar night (verified directly and via almanac sunTimes).
// - Future day has no sun dot and null progress.
// - Headless Cairo renders for solar arc and 32 px Moon glyph across states.

import GLib from 'gi://GLib?version=2.0';
import Cairo from 'gi://cairo?version=1.0';
import { section, check, finish } from './lib/harness.js';
import { solarArcModel, paintSolarArc, paintMoonGraphic } from '../src/astro.js';
import { sunTimes } from '../src/almanac.js';
import { applyInk, INK_DARK, INK_LIGHT } from '../src/ink.js';
import { resolveCanvasFont } from '../src/fontname.js';
import { addFrameSubscriber, removeFrameSubscriber, heartSubscriberCount } from '../src/glyph.js';

const HERE = GLib.filename_from_uri(import.meta.url)[0].replace(/[^/]+$/, '');

const FOUR_VALUE_PATTERNS = [
    /^\d+h \d{2}m · [^—–]+–[^—–]+$/,
    /^Sun stays up all day$/,
    /^Sun stays below the horizon$/,
    /^—$/,
];

function isValidDaylightValue(str) {
    if (typeof str !== 'string') return false;
    if (str.includes('· –') || str.includes('· —')) return false;
    return FOUR_VALUE_PATTERNS.some(re => re.test(str));
}

function renderToBytes(w, h, fn, tag) {
    const surf = new Cairo.ImageSurface(Cairo.Format.ARGB32, w, h);
    const cr = new Cairo.Context(surf);
    cr.setSourceRGBA(0, 0, 0, 0);
    cr.paint();
    fn(cr, w, h);
    surf.flush();
    const fname = `_astro_${tag}.png`;
    surf.writeToPNG(fname);
    const [ok, bytes] = GLib.file_get_contents(fname);
    try { GLib.unlink(fname); } catch { /* ignore */ }
    if (!ok) throw new Error(`Failed reading ${fname}`);
    return bytes;
}

function bytesDiffer(a, b) {
    if (a.length !== b.length) return true;
    for (let i = 0; i < a.length; i++)
        if (a[i] !== b[i]) return true;
    return false;
}

const blankArc = renderToBytes(160, 52, () => {}, 'blank_arc');
const blankMoon = renderToBytes(32, 32, () => {}, 'blank_moon');

// --- 1. REGRESSION LOCK: Daylight value is one of the 4 defined strings ------
section('REGRESSION LOCK: Daylight value never produces "· –"');

const regressionCases = [
    ['provider normal 24h', { sunrise: '2026-11-28T07:01', sunset: '2026-11-28T16:52', sunSource: 'provider', daylightSec: 35460 }, '2026-11-28T12:00', true, false],
    ['almanac normal 12h', { sunrise: '2026-11-28T07:01', sunset: '2026-11-28T16:52', sunSource: 'almanac', daylightSec: null }, '2026-11-28T12:00', true, true],
    ['polar-day', { sunrise: null, sunset: null, sunSource: 'polar-day', daylightSec: 86400 }, '2026-06-21T12:00', true, false],
    ['polar-night', { sunrise: null, sunset: null, sunSource: 'polar-night', daylightSec: 0 }, '2026-12-21T12:00', true, false],
    ['null sunrise & sunset (MET/NWS defensive)', { sunrise: null, sunset: null, sunSource: 'almanac', daylightSec: null }, '2026-11-28T12:00', true, false],
    ['empty-string sunrise & sunset', { sunrise: '', sunset: '', sunSource: 'provider', daylightSec: null }, '2026-11-28T12:00', false, true],
    ['only sunrise present', { sunrise: '2026-11-28T07:00', sunset: null, sunSource: 'provider', daylightSec: 36000 }, '2026-11-28T12:00', true, false],
    ['only sunset present', { sunrise: null, sunset: '2026-11-28T17:00', sunSource: 'provider', daylightSec: 36000 }, '2026-11-28T12:00', true, false],
    ['malformed stamps', { sunrise: 'invalid', sunset: 'invalid', sunSource: 'provider', daylightSec: null }, '2026-11-28T12:00', true, false],
    ['sunset before sunrise', { sunrise: '2026-11-28T18:00', sunset: '2026-11-28T06:00', sunSource: 'provider', daylightSec: null }, '2026-11-28T12:00', true, false],
    ['null day object', null, '2026-11-28T12:00', true, false],
];

for (const [label, day, nowIso, isToday, h12] of regressionCases) {
    const m = solarArcModel(day, nowIso, isToday, { h12 });
    check(`daylight value valid (${label})`,
        isValidDaylightValue(m.valueText),
        `got=${JSON.stringify(m.valueText)}`);
}

// --- 2. Arc progress at sunrise, noon, sunset, before & after ----------------
section('Solar arc progress geometry & Today vs Future');

const equinoxDay = {
    date: '2026-03-20',
    sunrise: '2026-03-20T06:00',
    sunset: '2026-03-20T18:00',
    sunSource: 'provider',
    daylightSec: 43200,
};

const atSunrise = solarArcModel(equinoxDay, '2026-03-20T06:00', true, { h12: false });
check('at sunrise: state=today, progress=0, showSunDot=true',
    atSunrise.state === 'today'
    && atSunrise.progress === 0
    && atSunrise.showSunDot === true
    && atSunrise.sunriseLabel === '06:00'
    && atSunrise.sunsetLabel === '18:00'
    && atSunrise.valueText === '12h 00m · 06:00–18:00',
    JSON.stringify(atSunrise));

const atNoon = solarArcModel(equinoxDay, '2026-03-20T12:00', true, { h12: false });
check('at solar noon: progress=0.5, showSunDot=true, a11y mentions 50%',
    atNoon.state === 'today'
    && Math.abs(atNoon.progress - 0.5) < 1e-9
    && atNoon.showSunDot === true
    && atNoon.a11yText.includes('50'),
    JSON.stringify(atNoon));

const atSunset = solarArcModel(equinoxDay, '2026-03-20T18:00', true, { h12: false });
check('at sunset: progress=1, showSunDot=true, a11y mentions 100%',
    atSunset.state === 'today'
    && atSunset.progress === 1
    && atSunset.showSunDot === true
    && atSunset.a11yText.includes('100'),
    JSON.stringify(atSunset));

const beforeSunrise = solarArcModel(equinoxDay, '2026-03-20T04:15', true, { h12: false });
check('before sunrise: progress clamped to 0, showSunDot=false',
    beforeSunrise.state === 'today'
    && beforeSunrise.progress === 0
    && beforeSunrise.showSunDot === false,
    JSON.stringify(beforeSunrise));

const afterSunset = solarArcModel(equinoxDay, '2026-03-20T21:30', true, { h12: false });
check('after sunset: progress clamped to 1, showSunDot=false',
    afterSunset.state === 'today'
    && afterSunset.progress === 1
    && afterSunset.showSunDot === false,
    JSON.stringify(afterSunset));

const h12Noon = solarArcModel(equinoxDay, '2026-03-20T12:00', true, { h12: true });
check('12h format formats sunrise AM and sunset PM',
    h12Noon.sunriseLabel.includes('AM')
    && h12Noon.sunsetLabel.includes('PM')
    && h12Noon.valueText.includes('AM')
    && h12Noon.valueText.includes('PM'),
    JSON.stringify(h12Noon));

const futureNoon = solarArcModel(equinoxDay, '2026-03-20T12:00', false, { h12: false });
check('future day: state=future, no sun dot, null progress, labels kept',
    futureNoon.state === 'future'
    && futureNoon.progress === null
    && futureNoon.showSunDot === false
    && futureNoon.sunriseLabel === '06:00'
    && futureNoon.sunsetLabel === '18:00'
    && futureNoon.valueText === '12h 00m · 06:00–18:00',
    JSON.stringify(futureNoon));

const computedDur = solarArcModel({
    sunrise: '2026-03-20T06:30',
    sunset: '2026-03-20T18:15',
    sunSource: 'almanac',
    daylightSec: null,
}, '2026-03-20T12:00', true);
check('missing daylightSec falls back to sunset - sunrise duration',
    computedDur.valueText === '11h 45m · 06:30–18:15',
    computedDur.valueText);

// --- 3. Polar day and polar night (via almanac sunTimes) ---------------------
section('Polar day and polar night states');

const tromsoSummer = sunTimes(69.6492, 18.9553, '2026-06-21', 'Europe/Oslo');
const polarDay = solarArcModel(tromsoSummer, '2026-06-21T12:00', true);
check('Tromsø June solstice -> polar-day model',
    tromsoSummer.sunSource === 'polar-day'
    && polarDay.state === 'polar-day'
    && polarDay.valueText === 'Sun stays up all day'
    && polarDay.progress === 1
    && polarDay.showSunDot === false
    && polarDay.sunriseLabel === ''
    && polarDay.sunsetLabel === '',
    JSON.stringify(polarDay));

const tromsoWinter = sunTimes(69.6492, 18.9553, '2026-12-21', 'Europe/Oslo');
const polarNight = solarArcModel(tromsoWinter, '2026-12-21T12:00', true);
check('Tromsø December solstice -> polar-night model',
    tromsoWinter.sunSource === 'polar-night'
    && polarNight.state === 'polar-night'
    && polarNight.valueText === 'Sun stays below the horizon'
    && polarNight.progress === 0
    && polarNight.showSunDot === false
    && polarNight.sunriseLabel === ''
    && polarNight.sunsetLabel === '',
    JSON.stringify(polarNight));

const missingModel = solarArcModel({ sunrise: null, sunset: null, sunSource: 'almanac', daylightSec: null },
    '2026-11-28T12:00', true);
check('missing sunrise/sunset -> defensive missing state with em dash',
    missingModel.state === 'missing'
    && missingModel.valueText === '—'
    && missingModel.progress === null
    && missingModel.showSunDot === false
    && missingModel.sunriseLabel === ''
    && missingModel.sunsetLabel === '',
    JSON.stringify(missingModel));

// --- 4. Cairo rendering: solar arc & 32 px Moon glyph ------------------------
section('Cairo rendering for solar arc & 32 px Moon glyph');

const arcTodayBytes = renderToBytes(160, 52, (cr, w, h) => paintSolarArc(cr, w, h, atNoon), 'today');
const arcFutureBytes = renderToBytes(160, 52, (cr, w, h) => paintSolarArc(cr, w, h, futureNoon), 'future');
const arcPolarDayBytes = renderToBytes(160, 52, (cr, w, h) => paintSolarArc(cr, w, h, polarDay), 'polar_day');
const arcPolarNightBytes = renderToBytes(160, 52, (cr, w, h) => paintSolarArc(cr, w, h, polarNight), 'polar_night');
const arcMissingBytes = renderToBytes(160, 52, (cr, w, h) => paintSolarArc(cr, w, h, missingModel), 'missing');
const arcSolidLightBytes = renderToBytes(160, 52,
    (cr, w, h) => paintSolarArc(cr, w, h, atNoon, { mode: 'solid', dark: false }), 'solid_light');

check('solar arc paints non-empty pixels for all states',
    bytesDiffer(arcTodayBytes, blankArc)
    && bytesDiffer(arcFutureBytes, blankArc)
    && bytesDiffer(arcPolarDayBytes, blankArc)
    && bytesDiffer(arcPolarNightBytes, blankArc)
    && bytesDiffer(arcMissingBytes, blankArc)
    && bytesDiffer(arcSolidLightBytes, blankArc));

check('solar arc distinguishes today (progress + sun dot) from future (dashed only)',
    bytesDiffer(arcTodayBytes, arcFutureBytes));
check('solar arc distinguishes polar-day (full solid) from polar-night (empty dashed)',
    bytesDiffer(arcPolarDayBytes, arcPolarNightBytes));
check('solar arc adapts strokes for solid-light card mode',
    bytesDiffer(arcTodayBytes, arcSolidLightBytes));

// N3: PangoCairo system-font & non-Latin / RTL label rendering
const monoFont = resolveCanvasFont('Monospace 10').description;
const sansFont = resolveCanvasFont('Sans 10').description;
const arcMonoBytes = renderToBytes(160, 52,
    (cr, w, h) => paintSolarArc(cr, w, h, atNoon, { fontDescription: monoFont }), 'mono');
const arcSansBytes = renderToBytes(160, 52,
    (cr, w, h) => paintSolarArc(cr, w, h, atNoon, { fontDescription: sansFont }), 'sans');
check('solar arc respects injected Pango fontDescription (Monospace vs Sans)',
    bytesDiffer(arcMonoBytes, blankArc) && bytesDiffer(arcMonoBytes, arcSansBytes));

const intlModel = {
    ...atNoon,
    sunriseLabel: '٠٦:٠٠ ص',
    sunsetLabel: '午後6:00',
};
const arcIntlBytes = renderToBytes(160, 52,
    (cr, w, h) => paintSolarArc(cr, w, h, intlModel, { fontDescription: sansFont }), 'intl');
check('solar arc renders non-Latin & RTL labels via PangoCairo',
    bytesDiffer(arcIntlBytes, blankArc) && bytesDiffer(arcIntlBytes, arcSansBytes));

const astroSrc = new TextDecoder().decode(GLib.file_get_contents(`${HERE}../src/astro.js`)[1]);
check('astro.js uses PangoCairo + fontDescriptionFor without Cairo toy selectFontFace/showText',
    !/selectFontFace|showText/.test(astroSrc)
    && astroSrc.includes('PangoCairo')
    && astroSrc.includes('fontDescriptionFor'));

// H2: glyph shared frame heart resets _heart=0 on self-removal and restarts cleanly
section('glyph.js shared frame heart self-removal & restart (H2)');
{
    let firstTicks = 0;
    let id1 = 0;
    const loop1 = new GLib.MainLoop(null, false);
    id1 = addFrameSubscriber(() => {
        firstTicks++;
        removeFrameSubscriber(id1);
        loop1.quit();
    });
    const guard1 = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
        loop1.quit();
        return GLib.SOURCE_REMOVE;
    });
    loop1.run();
    GLib.Source.remove(guard1);

    let secondTicks = 0;
    let id2 = 0;
    const loop2 = new GLib.MainLoop(null, false);
    id2 = addFrameSubscriber(() => {
        secondTicks++;
        removeFrameSubscriber(id2);
        loop2.quit();
    });
    const guard2 = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
        loop2.quit();
        return GLib.SOURCE_REMOVE;
    });
    loop2.run();
    GLib.Source.remove(guard2);

    check('glyph heart cleanly restarts after last subscriber removes itself during a tick',
        firstTicks === 1 && secondTicks === 1 && heartSubscriberCount() === 0,
        `first=${firstTicks} second=${secondTicks} subs=${heartSubscriberCount()}`);
}

const moonNew = renderToBytes(32, 32, (cr, w, h) => paintMoonGraphic(cr, w, h, 0.0), 'moon_new');
const moonWax = renderToBytes(32, 32, (cr, w, h) => paintMoonGraphic(cr, w, h, 0.25), 'moon_wax');
const moonFull = renderToBytes(32, 32, (cr, w, h) => paintMoonGraphic(cr, w, h, 0.50), 'moon_full');
const moonWane = renderToBytes(32, 32, (cr, w, h) => paintMoonGraphic(cr, w, h, 0.75), 'moon_wane');
const moonLight = renderToBytes(32, 32,
    (cr, w, h) => paintMoonGraphic(cr, w, h, 0.75, { mode: 'solid', dark: false }), 'moon_light');

check('moon graphic paints non-empty 32x32 buffers across all phases',
    bytesDiffer(moonNew, blankMoon)
    && bytesDiffer(moonWax, blankMoon)
    && bytesDiffer(moonFull, blankMoon)
    && bytesDiffer(moonWane, blankMoon)
    && bytesDiffer(moonLight, blankMoon));
check('moon graphic visually distinguishes new, waxing, full, and waning phases',
    bytesDiffer(moonNew, moonFull)
    && bytesDiffer(moonWax, moonWane)
    && bytesDiffer(moonWax, moonFull));

// --- 5. ink.js applyInk emboss cleanup check ---------------------------------
section('ink.js applyInk class cleanup');

{
    const classes = new Set();
    const fakeWidget = {
        add_css_class: c => classes.add(c),
        remove_css_class: c => classes.delete(c),
    };
    applyInk(fakeWidget, { ink: INK_LIGHT, emboss: true }, true);
    check('applyInk light+emboss sets ink-light + emboss-light only',
        classes.has('ink-light') && classes.has('emboss-light') && classes.size === 2,
        [...classes].join(','));
    applyInk(fakeWidget, { ink: INK_LIGHT, emboss: false }, true);
    check('applyInk clearing emboss removes emboss-light cleanly',
        classes.has('ink-light') && classes.has('emboss-none') && !classes.has('emboss-light') && classes.size === 2,
        [...classes].join(','));
    applyInk(fakeWidget, { ink: INK_DARK, emboss: true }, true);
    check('applyInk flipping light->dark with emboss removes old classes',
        classes.has('ink-dark') && classes.has('emboss-dark') && classes.size === 2,
        [...classes].join(','));
    applyInk(fakeWidget, null, false);
    check('applyInk skyOn=false strips all ink & emboss classes',
        classes.size === 0, [...classes].join(','));
}

finish('T0 ASTRO');
