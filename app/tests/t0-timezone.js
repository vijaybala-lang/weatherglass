// t0-timezone.js — T0 verification for the GLib.TimeZone city-local time engine
// (design-doc.md §4.4): +05:45 Kathmandu, +05:30 Kolkata, Los Angeles 2026 DST
// spring-forward and fall-back transitions, invalid zone rejection, and
// cityNaiveToInstant in DST gaps and overlaps.

import { section, check, finish } from './lib/harness.js';
import { TestClock } from './lib/fake-clock.js';
import { setClock, resetClock } from '../src/clock.js';
import {
    isValidZone, zoneOffsetSec, cityWallMs, cityNowIso, cityToday,
    instantToCityNaive, isoInstantToCityNaive, cityNaiveToInstant,
    naiveMs, wallNaiveStamp, daySlice,
} from '../src/timezone.js';

section('Zone validation and fixed fractional offsets');

check('isValidZone accepts canonical IANA zones',
    isValidZone('Asia/Kathmandu')
    && isValidZone('Asia/Kolkata')
    && isValidZone('America/Los_Angeles')
    && isValidZone('Asia/Tokyo')
    && isValidZone('UTC'));

check('isValidZone rejects invalid/empty/non-string zones',
    !isValidZone('Invalid/Zone')
    && !isValidZone('Mars/Olympus_Mons')
    && !isValidZone('')
    && !isValidZone('   ')
    && !isValidZone(null)
    && !isValidZone(undefined)
    && !isValidZone(42));

const refInstant = Date.UTC(2026, 10, 28, 12, 0, 0); // 2026-11-28T12:00:00Z
check('Asia/Kathmandu offset is +20700 s (+05:45)',
    zoneOffsetSec('Asia/Kathmandu', refInstant) === 20700,
    `got ${zoneOffsetSec('Asia/Kathmandu', refInstant)}`);
check('Asia/Kolkata offset is +19800 s (+05:30)',
    zoneOffsetSec('Asia/Kolkata', refInstant) === 19800,
    `got ${zoneOffsetSec('Asia/Kolkata', refInstant)}`);
check('invalid zone returns null offset, null naive, null instant',
    zoneOffsetSec('No/Such_Zone', refInstant) === null
    && instantToCityNaive(refInstant, 'No/Such_Zone') === null
    && isoInstantToCityNaive('2026-11-28T12:00:00Z', 'No/Such_Zone') === null
    && cityNaiveToInstant('2026-11-28T12:00', 'No/Such_Zone') === null);

check('instantToCityNaive preserves :45 and :30 minutes',
    instantToCityNaive(refInstant, 'Asia/Kathmandu') === '2026-11-28T17:45'
    && instantToCityNaive(refInstant, 'Asia/Kolkata') === '2026-11-28T17:30');
check('isoInstantToCityNaive accepts Z and numeric offsets and rejects naive stamps',
    isoInstantToCityNaive('2026-11-28T12:00:00Z', 'Asia/Kathmandu') === '2026-11-28T17:45'
    && isoInstantToCityNaive('2026-11-28T14:00:00+02:00', 'Asia/Kolkata') === '2026-11-28T17:30'
    && isoInstantToCityNaive('2026-11-28T14:00:00+0200', 'Asia/Kolkata') === '2026-11-28T17:30'
    && isoInstantToCityNaive('2026-11-28T12:00:00', 'Asia/Kathmandu') === null);

section('America/Los_Angeles 2026 DST transitions');

// Spring-forward: 2026-03-08 02:00 PST (10:00Z) -> 03:00 PDT
const beforeSpring = Date.UTC(2026, 2, 8, 9, 59, 0);
const atSpring = Date.UTC(2026, 2, 8, 10, 0, 0);
check('LA 2026-03-08 spring-forward: -28800 s -> -25200 s',
    zoneOffsetSec('America/Los_Angeles', beforeSpring) === -28800
    && zoneOffsetSec('America/Los_Angeles', atSpring) === -25200);
check('LA 2026-03-08 wall stamps jump 01:59 -> 03:00',
    instantToCityNaive(beforeSpring, 'America/Los_Angeles') === '2026-03-08T01:59'
    && instantToCityNaive(atSpring, 'America/Los_Angeles') === '2026-03-08T03:00');

// Fall-back: 2026-11-01 02:00 PDT (09:00Z) -> 01:00 PST
const beforeFall = Date.UTC(2026, 10, 1, 8, 59, 0);
const atFall = Date.UTC(2026, 10, 1, 9, 0, 0);
check('LA 2026-11-01 fall-back: -25200 s -> -28800 s',
    zoneOffsetSec('America/Los_Angeles', beforeFall) === -25200
    && zoneOffsetSec('America/Los_Angeles', atFall) === -28800);
check('LA 2026-11-01 wall stamps repeat 01:59 -> 01:00',
    instantToCityNaive(beforeFall, 'America/Los_Angeles') === '2026-11-01T01:59'
    && instantToCityNaive(atFall, 'America/Los_Angeles') === '2026-11-01T01:00');

section('cityNaiveToInstant: normal, DST gap, and DST overlap');

check('normal round-trip in Kathmandu and Tokyo',
    cityNaiveToInstant('2026-11-28T17:45', 'Asia/Kathmandu') === refInstant
    && cityNaiveToInstant('2026-11-28T12:00', 'Asia/Tokyo') === Date.UTC(2026, 10, 28, 3, 0));

// Spring-forward gap: 2026-03-08T02:30 does not exist in America/Los_Angeles.
// Contract: use the earlier chronological offset (-28800 PST) => 10:30Z (which is 03:30 PDT).
const gapInstant = cityNaiveToInstant('2026-03-08T02:30', 'America/Los_Angeles');
check('cityNaiveToInstant in DST gap uses earlier offset (-28800 => 10:30Z)',
    gapInstant === Date.UTC(2026, 2, 8, 10, 30),
    `got ${gapInstant} (${gapInstant ? new Date(gapInstant).toISOString() : 'null'})`);

// Fall-back overlap: 2026-11-01T01:30 occurs twice (08:30Z PDT and 09:30Z PST).
// Contract: use the earlier chronological offset (-25200 PDT) => 08:30Z.
const overlapInstant = cityNaiveToInstant('2026-11-01T01:30', 'America/Los_Angeles');
check('cityNaiveToInstant in DST overlap uses earlier offset (-25200 => 08:30Z)',
    overlapInstant === Date.UTC(2026, 10, 1, 8, 30),
    `got ${overlapInstant} (${overlapInstant ? new Date(overlapInstant).toISOString() : 'null'})`);

check('cityNaiveToInstant before/after transitions are exact',
    cityNaiveToInstant('2026-03-08T01:30', 'America/Los_Angeles') === Date.UTC(2026, 2, 8, 9, 30)
    && cityNaiveToInstant('2026-03-08T03:30', 'America/Los_Angeles') === Date.UTC(2026, 2, 8, 10, 30)
    && cityNaiveToInstant('2026-11-01T00:30', 'America/Los_Angeles') === Date.UTC(2026, 10, 1, 7, 30)
    && cityNaiveToInstant('2026-11-01T02:30', 'America/Los_Angeles') === Date.UTC(2026, 10, 1, 10, 30));

section('cityWallMs, cityNowIso, cityToday & daySlice with injected clock');

{
    // 2026-11-28T07:05Z -> SF is 2026-11-27T23:05, Tokyo is 2026-11-28T16:05
    const tc = new TestClock(Date.UTC(2026, 10, 28, 7, 5));
    setClock(tc);

    const sfTz = { iana: 'America/Los_Angeles', utcOffsetSec: -28800, source: 'provider' };
    const ktmTz = { iana: 'Asia/Kathmandu', utcOffsetSec: 20700, source: 'provider' };

    check('cityNowIso & cityToday respect injected clock and city date boundary',
        cityNowIso(sfTz) === '2026-11-27T23:05'
        && cityToday(sfTz) === '2026-11-27'
        && cityNowIso(ktmTz) === '2026-11-28T12:50'
        && cityToday(ktmTz) === '2026-11-28');

    // Cross midnight in SF via TestClock.advance
    tc.advance(60 * 60_000);
    check('advancing TestClock crosses SF midnight cleanly',
        cityNowIso(sfTz) === '2026-11-28T00:05' && cityToday(sfTz) === '2026-11-28');

    // Moving across LA spring-forward DST with a cached tz record recomputes offset from IANA
    const cachedLa = { tz: { iana: 'America/Los_Angeles', utcOffsetSec: -28800, source: 'provider' } };
    check('cityWallMs recomputes offset across DST from tz.iana rather than stale utcOffsetSec',
        wallNaiveStamp(cityWallMs(cachedLa, atSpring)) === '2026-03-08T03:00');

    // naiveMs & daySlice carry windDeg
    const hourly = {
        time: ['2026-11-28T00:45', '2026-11-28T01:45', '2026-11-28T02:45'],
        temp: [10, 11, 12],
        precipProb: [0, 10, 20],
        wind: [5, 6, 7],
        windDeg: [90, 180, 270],
        code: [0, 1, 2],
        isDay: [false, false, false],
    };
    const sl = daySlice(hourly, [{ date: '2026-11-28' }], 0, naiveMs('2026-11-28T01:15'));
    check('daySlice preserves :45 stamps and windDeg',
        sl.time[0] === '2026-11-28T00:45' && sl.windDeg[1] === 180);

    resetClock();
}

finish('TIMEZONE');
