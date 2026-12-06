// tests/lib/pseudo-locale.js — 30% string-expansion pseudo-locale translator
// preserving `{placeholders}` and printf specifiers for AC-10 layout checks.

import { setTranslator, resetTranslator } from '../../src/i18n.js';

const ACCENT_MAP = {
    a: 'á', b: 'ƀ', c: 'ç', d: 'đ', e: 'é', f: 'ƒ', g: 'ĝ', h: 'ĥ',
    i: 'í', j: 'ĵ', k: 'ķ', l: 'ĺ', m: 'ɱ', n: 'ñ', o: 'ó', p: 'þ',
    q: 'ɋ', r: 'ŕ', s: 'š', t: 'ţ', u: 'ú', v: 'ṽ', w: 'ŵ', x: 'ẋ',
    y: 'ý', z: 'ž',
    A: 'Á', B: 'Ɓ', C: 'Ç', D: 'Đ', E: 'É', F: 'Ƒ', G: 'Ĝ', H: 'Ĥ',
    I: 'Í', J: 'Ĵ', K: 'Ķ', L: 'Ĺ', M: 'Ɱ', N: 'Ñ', O: 'Ó', P: 'Þ',
    Q: 'Ɋ', R: 'Ŕ', S: 'Š', T: 'Ţ', U: 'Ú', V: 'Ṽ', W: 'Ŵ', X: 'Ẋ',
    Y: 'Ý', Z: 'Ž',
};

const PLACEHOLDER_RE = /(\{[a-zA-Z0-9_]+\}|%(?:[0-9]+\$)?[-+#0 ]*[0-9]*(?:\.[0-9]+)?[sdifuxXeEgG%])/g;
const PAD_GLYPHS = 'áéíóúñç';

function accentChunk(chunk) {
    let out = '';
    for (const ch of chunk)
        out += ACCENT_MAP[ch] ?? ch;
    return out;
}

/** Expand and accent `str` by `expansion` (default 0.30 = 30%) while leaving
 *  `{named}` and printf placeholders completely intact. */
export function pseudoTranslate(str, { expansion = 0.3 } = {}) {
    const input = String(str ?? '');
    if (!input) return '';

    const parts = input.split(PLACEHOLDER_RE);
    let visibleLen = 0;
    const mapped = parts.map((part, idx) => {
        // Odd indices are captured placeholder tokens; preserve verbatim.
        if (idx % 2 === 1) return part;
        visibleLen += part.length;
        return accentChunk(part);
    });

    const core = mapped.join('');
    if (visibleLen === 0) return core;

    // Guarantee at least `expansion` (default 30%) growth in rendered length
    // while keeping every placeholder token verbatim.
    const targetExtra = Math.max(2, Math.ceil(input.length * Math.max(0, expansion)));
    const innerPadCount = targetExtra <= 2 ? 0 : Math.max(1, targetExtra - 3);
    let pad = '';
    for (let i = 0; i < innerPadCount; i++)
        pad += PAD_GLYPHS[i % PAD_GLYPHS.length];
    return pad ? `[${core} ${pad}]` : `[${core}]`;
}

/** Build a translator object suitable for `i18n.setTranslator()`. */
export function createPseudoTranslator({ expansion = 0.3 } = {}) {
    const tx = s => pseudoTranslate(s, { expansion });
    return {
        gettext: tx,
        ngettext: (singular, plural, n) => tx(n === 1 ? singular : plural),
        pgettext: (_ctx, str) => tx(str),
    };
}

export function installPseudoLocale({ expansion = 0.3 } = {}) {
    setTranslator(createPseudoTranslator({ expansion }));
}

export function uninstallPseudoLocale() {
    resetTranslator();
}
