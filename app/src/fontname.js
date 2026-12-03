// fontname.js — resolve GNOME interface font-name strings for Cairo/Pango
// canvas text rendering via Pango.FontDescription.from_string (design-doc.md §4.10).
// Falls back to Cantarell whenever the setting is missing, empty, or lacks a family.

import Pango from 'gi://Pango?version=1.0';

export const DEFAULT_CANVAS_FONT_FAMILY = 'Cantarell';

/** Parse a GNOME `font-name` setting (e.g. "Adwaita Sans 11",
 *  "IBM Plex Sans Condensed Italic 10") via Pango and return
 *  `{ family, description }` with family guaranteed non-empty. */
export function resolveCanvasFont(fontName) {
    const raw = typeof fontName === 'string' ? fontName.trim() : '';
    let parsed = null;
    if (raw) {
        try {
            parsed = Pango.FontDescription.from_string(raw);
        } catch {
            parsed = null;
        }
    }
    const parsedFamily = parsed?.get_family?.()?.trim() || '';
    const family = parsedFamily || DEFAULT_CANVAS_FONT_FAMILY;
    const description = parsed ? parsed.copy() : new Pango.FontDescription();
    description.set_family(family);
    return { family, description };
}

/** Build a concrete Pango.FontDescription at `sizePt` and `weight` inheriting
 *  the resolved family (and stretch) from `fontDescription`. */
export function fontDescriptionFor(fontDescription, sizePt, { weight = 0, bold = false } = {}) {
    let desc;
    if (fontDescription instanceof Pango.FontDescription) {
        desc = fontDescription.copy();
    } else if (typeof fontDescription === 'string' && fontDescription.trim()) {
        desc = resolveCanvasFont(fontDescription).description;
    } else if (fontDescription?.description instanceof Pango.FontDescription) {
        desc = fontDescription.description.copy();
    } else {
        desc = new Pango.FontDescription();
        desc.set_family(DEFAULT_CANVAS_FONT_FAMILY);
    }

    const fam = desc.get_family?.()?.trim() || '';
    if (!fam)
        desc.set_family(DEFAULT_CANVAS_FONT_FAMILY);

    desc.set_style(Pango.Style.NORMAL);
    desc.set_size(Math.round(Math.max(1, Number(sizePt) || 9) * Pango.SCALE));
    if (weight)
        desc.set_weight(weight);
    else if (bold)
        desc.set_weight(Pango.Weight.MEDIUM);
    else
        desc.set_weight(Pango.Weight.NORMAL);
    return desc;
}
