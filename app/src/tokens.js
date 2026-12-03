// tokens.js — canvas-painted color literals for WeatherGlass standalone app.
//
// Single source of truth for Cairo surfaces that sit over the animated sky
// (readout pill, hourly pills, solar arc). Values are frozen normalized
// [r, g, b, a] tuples in 0..1 space, ready for Cairo cr.setSourceRGBA(...tok)
// and ink.js compositeOver(tok, ground).
//
// Keep in sync with design-spec.md §7.2 and app/tests/t0-contrast.js.

// Chart crosshair floating readout pill (animated-sky dark glass)
export const READOUT_PILL = Object.freeze([16 / 255, 20 / 255, 28 / 255, 0.72]);
export const READOUT_INK = Object.freeze([1, 1, 1, 1]);
export const READOUT_DIM = Object.freeze([1, 1, 1, 0.78]);

// Hourly pills (Rich and Gauge modes over animated sky)
// Sub-text rides at full ink (HOURLY_PILL_INK) with weight 400 so it clears
// WCAG AA 4.5:1 on every reference sky ground (design-spec.md §7.2).
export const HOURLY_PILL = Object.freeze([16 / 255, 20 / 255, 28 / 255, 0.56]);
export const HOURLY_PILL_NOW = Object.freeze([16 / 255, 20 / 255, 28 / 255, 0.72]);
export const HOURLY_PILL_INK = Object.freeze([1, 1, 1, 1]);
export const PILL_BORDER = Object.freeze([1, 1, 1, 0.18]);

// Daylight solar arc tile (drawn over dark-glass .sky-on card)
export const ARC_DONE = Object.freeze([255 / 255, 204 / 255, 77 / 255, 1]); // #ffcc4d
export const ARC_REST = Object.freeze([1, 1, 1, 0.32]);
export const ARC_HORIZON = Object.freeze([1, 1, 1, 0.30]);

// Solid-wash sky scrims (composited over the painted sky in Solid backdrop mode)
export const SOLID_SCRIM_DARK = Object.freeze([0.03, 0.045, 0.08, 0.78]);
export const SOLID_SCRIM_LIGHT = Object.freeze([0.97, 0.975, 0.995, 0.80]);

// Hourly chart & gauge-pill series RGB accents (normalized 0..1)
export const CHART_SERIES_RGB = Object.freeze({
    temp: Object.freeze([0.96, 0.65, 0.14]),
    precip: Object.freeze([0.30, 0.64, 1.00]),
    wind: Object.freeze([0.24, 0.81, 0.56]),
});

// Solid-wash theme variants for canvas surfaces (mockup.html --solid-* tokens)
export const SOLID_CANVAS = Object.freeze({
    light: Object.freeze({
        readoutPill: Object.freeze([1, 1, 1, 0.92]),
        readoutInk: Object.freeze([16 / 255, 24 / 255, 35 / 255, 1]),
        readoutDim: Object.freeze([16 / 255, 24 / 255, 35 / 255, 0.66]),
        hourlyPill: Object.freeze([1, 1, 1, 0.40]),
        hourlyPillNow: Object.freeze([1, 1, 1, 0.68]),
        hourlyPillInk: Object.freeze([11 / 255, 18 / 255, 32 / 255, 1]),
        pillBorder: Object.freeze([16 / 255, 24 / 255, 35 / 255, 0.35]),
        arcRest: Object.freeze([16 / 255, 24 / 255, 35 / 255, 0.32]),
        arcHorizon: Object.freeze([16 / 255, 24 / 255, 35 / 255, 0.30]),
    }),
    dark: Object.freeze({
        readoutPill: Object.freeze([16 / 255, 20 / 255, 28 / 255, 0.86]),
        readoutInk: Object.freeze([1, 1, 1, 1]),
        readoutDim: Object.freeze([1, 1, 1, 0.62]),
        hourlyPill: Object.freeze([16 / 255, 20 / 255, 28 / 255, 0.28]),
        hourlyPillNow: Object.freeze([16 / 255, 20 / 255, 28 / 255, 0.45]),
        hourlyPillInk: Object.freeze([1, 1, 1, 1]),
        pillBorder: Object.freeze([1, 1, 1, 0.18]),
        arcRest: ARC_REST,
        arcHorizon: ARC_HORIZON,
    }),
});
