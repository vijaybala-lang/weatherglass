// format.js — display formatting converting from canonical metric units.
// Contract: null/non-finite numeric values render as an em dash '—'.
// shortHourLabel preserves non-zero minutes (e.g. +05:30 / +05:45 zones).

import { clock } from './clock.js';
import { _, ngettext, pgettext, fmt, N_ } from './i18n.js';
import { naiveMs } from './timezone.js';

const EM_DASH = '—';

const COMPASS = [
    N_('N'), N_('NNE'), N_('NE'), N_('ENE'), N_('E'), N_('ESE'), N_('SE'), N_('SSE'),
    N_('S'), N_('SSW'), N_('SW'), N_('WSW'), N_('W'), N_('WNW'), N_('NW'), N_('NNW'),
];

const LONG_DAYS = [
    N_('Sunday'), N_('Monday'), N_('Tuesday'), N_('Wednesday'),
    N_('Thursday'), N_('Friday'), N_('Saturday'),
];

const SHORT_DAYS = [
    N_('Sun'), N_('Mon'), N_('Tue'), N_('Wed'), N_('Thu'), N_('Fri'), N_('Sat'),
];

const SHORT_MONTHS = [
    N_('Jan'), N_('Feb'), N_('Mar'), N_('Apr'), N_('May'), N_('Jun'),
    N_('Jul'), N_('Aug'), N_('Sep'), N_('Oct'), N_('Nov'), N_('Dec'),
];

export function fmtTemp(c, units) {
    if (c == null || !Number.isFinite(c)) return EM_DASH;
    return `${Math.round(units === 'imperial' ? c * 9 / 5 + 32 : c)}°`;
}

export function fmtWind(kmh, units) {
    if (kmh == null || !Number.isFinite(kmh)) return EM_DASH;
    const v = units === 'imperial' ? kmh * 0.621371 : kmh;
    return fmt(units === 'imperial' ? _('{n} mph') : _('{n} km/h'), { n: Math.round(v) });
}

export function fmtPressure(hpa, units) {
    if (hpa == null || !Number.isFinite(hpa)) return EM_DASH;
    return units === 'imperial'
        ? fmt(_('{n} inHg'), { n: (hpa * 0.02953).toFixed(2) })
        : fmt(_('{n} hPa'), { n: Math.round(hpa) });
}

export function fmtVisibility(meters, units) {
    if (meters == null || !Number.isFinite(meters)) return EM_DASH;
    return units === 'imperial'
        ? fmt(_('{n} mi'), { n: (meters / 1609.34).toFixed(1) })
        : fmt(_('{n} km'), { n: (meters / 1000).toFixed(meters >= 10000 ? 0 : 1) });
}

export function fmtPrecipRate(mmPerH, units) {
    if (mmPerH == null || !Number.isFinite(mmPerH)) return EM_DASH;
    return units === 'imperial'
        ? fmt(_('{n} in/h'), { n: (mmPerH / 25.4).toFixed(2) })
        : fmt(_('{n} mm/h'), { n: mmPerH.toFixed(1) });
}

export function fmtPrecipTotal(mm, units) {
    if (mm == null || !Number.isFinite(mm)) return EM_DASH;
    return units === 'imperial'
        ? fmt(_('{n} in'), { n: (mm / 25.4).toFixed(2) })
        : fmt(_('{n} mm'), { n: mm.toFixed(1) });
}

export function fmtDuration(seconds) {
    if (seconds == null || !Number.isFinite(seconds)) return EM_DASH;
    const mins = Math.round(seconds / 60);
    return fmt(_('{h}h {m}m'), {
        h: Math.floor(mins / 60),
        m: String(mins % 60).padStart(2, '0'),
    });
}

/** Bearing the wind is blowing FROM, as a localized compass label. */
export function compass(deg) {
    if (deg == null || !Number.isFinite(deg)) return '';
    return pgettext('compass', COMPASS[Math.round(((deg % 360) + 360) % 360 / 22.5) % 16]);
}

export function uvBand(uv) {
    if (uv == null || !Number.isFinite(uv)) return { label: '', key: 'muted' };
    if (uv < 3) return { label: _('Low'), key: 'good' };
    if (uv < 6) return { label: _('Moderate'), key: 'warn' };
    if (uv < 8) return { label: _('High'), key: 'hot' };
    return { label: _('Very high'), key: 'hot' };
}

export function fmtClock(naiveWallMs, h12) {
    if (naiveWallMs == null || !Number.isFinite(naiveWallMs)) return EM_DASH;
    const d = new Date(naiveWallMs);
    let h = d.getUTCHours();
    const mi = String(d.getUTCMinutes()).padStart(2, '0');
    if (!h12) return `${String(h).padStart(2, '0')}:${mi}`;
    const ap = h >= 12 ? pgettext('clock', 'PM') : pgettext('clock', 'AM');
    h = h % 12 || 12;
    return fmt(_('{hh}:{mm} {ap}'), { hh: String(h).padStart(2, '0'), mm: mi, ap });
}

export function fmtDayStamp(naiveWallMs) {
    if (naiveWallMs == null || !Number.isFinite(naiveWallMs)) return EM_DASH;
    const d = new Date(naiveWallMs);
    return fmt(_('{day}, {month} {date}'), {
        day: _(LONG_DAYS[d.getUTCDay()]),
        month: _(SHORT_MONTHS[d.getUTCMonth()]),
        date: d.getUTCDate(),
    });
}

/** Naive city-local ISO 'YYYY-MM-DDTHH:mm' → 12/24 h clock display. */
export function fmtLocalIso(iso, h12) {
    if (!iso) return EM_DASH;
    const ms = naiveMs(iso);
    if (!Number.isFinite(ms)) return EM_DASH;
    return fmtClock(ms, h12);
}

/** Compact chart axis hour label; prints minutes only when they are not '00'. */
export function shortHourLabel(iso, h12) {
    const m = /[T ](\d{2}):(\d{2})/.exec(iso || '');
    if (!m) return '';
    let h = +m[1];
    const mi = m[2];
    const hasMin = mi !== '00';
    if (!h12) {
        const hh = String(h).padStart(2, '0');
        return hasMin ? `${hh}:${mi}` : hh;
    }
    const ap = h >= 12 ? pgettext('short-meridiem', 'p') : pgettext('short-meridiem', 'a');
    h = h % 12 || 12;
    return hasMin ? `${h}:${mi}${ap}` : `${h}${ap}`;
}

export function dayName(dateIso) {
    const t = naiveMs(dateIso);
    if (Number.isNaN(t)) return '';
    return _(SHORT_DAYS[new Date(t).getUTCDay()]);
}

export function relTime(fromWallMs, nowMs = clock.now()) {
    if (fromWallMs == null || !Number.isFinite(fromWallMs)) return EM_DASH;
    const mins = Math.max(0, Math.round((nowMs - fromWallMs) / 60000));
    if (mins < 1) return _('just now');
    if (mins < 60) return fmt(ngettext('{n} min ago', '{n} min ago', mins), { n: mins });
    const h = Math.floor(mins / 60);
    return fmt(ngettext('{n} hour ago', '{n} hours ago', h), { n: h });
}
