// t0-fontname.js — hermetic T0 tests for GNOME system font resolution via
// Pango.FontDescription.from_string (design-doc.md §4.10, AC-11).

import Pango from 'gi://Pango?version=1.0';
import { section, check, finish } from './lib/harness.js';
import {
    resolveCanvasFont, fontDescriptionFor, DEFAULT_CANVAS_FONT_FAMILY,
} from '../src/fontname.js';

section('resolveCanvasFont: system UI font parsing and Cantarell fallback');

const cases = [
    ['Adwaita Sans 11', 'Adwaita Sans'],
    ['Cantarell Bold 11', 'Cantarell'],
    ['IBM Plex Sans Condensed Italic 10', 'IBM Plex Sans'],
    ['Inter Variable 10.5', 'Inter Variable'],
    ['', 'Cantarell'],
    ['   ', 'Cantarell'],
    [null, 'Cantarell'],
    [undefined, 'Cantarell'],
    ['11', 'Cantarell'],
    ['Bold 11', 'Cantarell'],
    ['Normal', 'Cantarell'],
];

check('DEFAULT_CANVAS_FONT_FAMILY equals literal Cantarell',
    DEFAULT_CANVAS_FONT_FAMILY === 'Cantarell',
    `got=${JSON.stringify(DEFAULT_CANVAS_FONT_FAMILY)}`);

for (const [input, expectedFamily] of cases) {
    const res = resolveCanvasFont(input);
    const label = `resolveCanvasFont(${JSON.stringify(input)}) -> ${expectedFamily}`;
    check(label,
        res.family === expectedFamily
        && res.description instanceof Pango.FontDescription
        && res.description.get_family() === expectedFamily,
        `got family=${JSON.stringify(res.family)} descFamily=${JSON.stringify(res.description?.get_family?.())}`);
}

section('resolveCanvasFont: metadata preservation and fontDescriptionFor sizing');

{
    const ibm = resolveCanvasFont('IBM Plex Sans Condensed Italic 10');
    check('IBM Plex Sans Condensed Italic preserves condensed stretch on description',
        ibm.description.get_stretch() === Pango.Stretch.CONDENSED,
        `stretch=${ibm.description.get_stretch()}`);

    const sized = fontDescriptionFor(ibm.description, 12, { weight: Pango.Weight.BOLD });
    check('fontDescriptionFor sets family, size, weight, and upright style',
        sized instanceof Pango.FontDescription
        && sized.get_family() === 'IBM Plex Sans'
        && sized.get_size() === 12 * Pango.SCALE
        && sized.get_weight() === Pango.Weight.BOLD
        && sized.get_style() === Pango.Style.NORMAL,
        sized.to_string());

    const fallback = fontDescriptionFor(null, 9.5, { bold: true });
    check('fontDescriptionFor(null) falls back to Cantarell medium',
        fallback.get_family() === 'Cantarell'
        && fallback.get_weight() === Pango.Weight.MEDIUM
        && fallback.get_size() === Math.round(9.5 * Pango.SCALE),
        fallback.to_string());
}

finish('T0 FONTNAME');
