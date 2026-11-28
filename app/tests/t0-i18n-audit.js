// t0-i18n-audit.js — static audit of user-facing string sinks in app/src/.
// Usage:
//   gjs -m app/tests/t0-i18n-audit.js --files app/src/format.js app/src/wmo.js
//     -> ENFORCING mode on the listed files (exits 1 on any unwrapped sink).
//   gjs -m app/tests/t0-i18n-audit.js --strict
//     -> ENFORCING mode across all of app/src/ (exempts clones and i18n.js).
//   gjs -m app/tests/t0-i18n-audit.js
//     -> Wave 0/1/2 REPORT-ONLY mode across all of app/src/ (integration flips
//        DEFAULT_ENFORCE to true once every UI file is localized).

import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import { section, check, finish } from './lib/harness.js';

const HERE = GLib.filename_from_uri(import.meta.url)[0].replace(/[^/]+$/, '');
const REPO_ROOT = Gio.File.new_for_path(HERE).get_parent().get_parent().get_path();
const SRC_ROOT = `${REPO_ROOT}/app/src`;

const DEFAULT_ENFORCE = false;

const EXEMPT_FILES = new Set([
    'app/src/i18n.js',
    'app/src/painter.js',
    'app/src/moon.js',
    'app/src/sky.js',
]);

function walkJsFiles(dirPath, out = []) {
    const dir = Gio.File.new_for_path(dirPath);
    const iter = dir.enumerate_children('standard::name,standard::type', Gio.FileQueryInfoFlags.NONE, null);
    let info;
    while ((info = iter.next_file(null)) !== null) {
        const name = info.get_name();
        const child = dir.get_child(name).get_path();
        if (info.get_file_type() === Gio.FileType.DIRECTORY)
            walkJsFiles(child, out);
        else if (name.endsWith('.js'))
            out.push(child);
    }
    return out.sort();
}

function relPath(absPath) {
    return absPath.startsWith(`${REPO_ROOT}/`) ? absPath.slice(REPO_ROOT.length + 1) : absPath;
}

function canStartRegex(out) {
    let k = out.length - 1;
    while (k >= 0 && (out[k] === ' ' || out[k] === '\t' || out[k] === '\r')) k--;
    if (k < 0) return true;
    const ch = out[k];
    if ('([{=,:;!?&|^~+-*%<>\n'.includes(ch)) return true;
    if (/[A-Za-z0-9_$]/.test(ch)) {
        let j = k;
        while (j >= 0 && /[A-Za-z0-9_$]/.test(out[j])) j--;
        const word = out.slice(j + 1, k + 1);
        return /^(?:return|case|throw|typeof|void|delete|in|instanceof|new|of|await|yield)$/.test(word);
    }
    return false;
}

/** Strip line and block comments while keeping line numbers intact and skipping regex literals. */
function stripComments(src) {
    let out = '';
    let i = 0;
    const n = src.length;
    let quote = null;
    while (i < n) {
        const ch = src[i];
        const next = src[i + 1];
        if (quote) {
            out += ch;
            if (ch === '\\' && i + 1 < n) {
                out += src[i + 1];
                i += 2;
                continue;
            }
            if (ch === quote) quote = null;
            i++;
            continue;
        }
        if (ch === '/' && next === '/') {
            const nl = src.indexOf('\n', i);
            const end = nl === -1 ? n : nl;
            // Preserve i18n-ignore marker
            if (src.slice(i, end).includes('i18n-ignore'))
                out += '/*i18n-ignore*/';
            i = end;
            continue;
        }
        if (ch === '/' && next === '*') {
            const close = src.indexOf('*/', i + 2);
            const end = close === -1 ? n : close + 2;
            const chunk = src.slice(i, end);
            if (chunk.includes('i18n-ignore')) {
                out += '/*i18n-ignore*/';
            } else {
                out += chunk.replace(/[^\n]/g, ' ');
            }
            i = end;
            continue;
        }
        if (ch === '/' && next !== '/' && next !== '*' && canStartRegex(out)) {
            let j = i + 1;
            let inClass = false;
            let closed = false;
            while (j < n && src[j] !== '\n') {
                if (src[j] === '\\' && j + 1 < n) { j += 2; continue; }
                if (src[j] === '[') inClass = true;
                else if (src[j] === ']') inClass = false;
                else if (src[j] === '/' && !inClass) { closed = true; j++; break; }
                j++;
            }
            if (closed) {
                while (j < n && /[a-z]/i.test(src[j])) j++;
                out += src.slice(i, j);
                i = j;
                continue;
            }
        }
        if (ch === '\'' || ch === '"' || ch === '`')
            quote = ch;
        out += ch;
        i++;
    }
    return out;
}

/** True if `str` looks like human-readable text rather than punctuation/symbol/token. */
function isHumanText(str) {
    const cleaned = str.replace(/\$\{[^}]*\}/g, '').replace(/\{[a-zA-Z0-9_]+\}/g, '').trim();
    if (!cleaned) return false;
    // Must contain at least one letter (Latin or Unicode letter)
    if (!/[A-Za-z\u00C0-\u024F]/.test(cleaned)) return false;
    // Ignore URLs, MIME types, CSS/action identifiers, icon names, format tokens
    if (/^https?:\/\//.test(cleaned)) return false;
    if (/^[a-z0-9._-]+@[a-z0-9.-]+$/.test(cleaned)) return false;
    if (/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(cleaned)) return false; // kebab-case id/icon/class
    if (/^[a-z0-9]+(?:\.[a-z0-9-]+)+$/.test(cleaned)) return false; // action/schema id
    if (/^[a-z0-9_]+$/.test(cleaned) && cleaned.includes('_')) return false; // snake_case key
    if (/^%[%YmdHMSTaAbBpZ:-]+$/.test(cleaned)) return false; // strftime format
    if (/^[ap]$/.test(cleaned)) return false;
    return true;
}

/** Audit a single source file for unwrapped user-facing string sinks. */
export function auditFile(absPath) {
    const [ok, bytes] = GLib.file_get_contents(absPath);
    if (!ok) return [{ line: 0, text: 'unreadable file' }];
    const raw = new TextDecoder().decode(bytes);
    const code = stripComments(raw);
    const lines = code.split('\n');
    const violations = [];

    // Pattern 1: UI widget properties & copy object fields assigned raw string/template literals
    const propSinkRe = /\b(label|title|subtitle|description|body|button|tooltip_text|placeholder_text|heading|button_label|accessible_name|desc|userMessage|text)\s*:\s*(['"`])((?:\\.|(?!\2)[^\\])*)\2/g;

    // Pattern 2: Widget setter calls, fmt() with unwrapped template, & Cairo showText
    const setterSinkRe = /(?:\.(set_label|set_title|set_subtitle|set_description|set_heading|set_body|set_markup|set_tooltip_text|set_placeholder_text|set_text|showText|set_option_context_summary)|\b(fmt))\s*\(\s*(['"`])((?:\\.|(?!\3)[^\\])*)\3/g;

    const lineOfIndex = idx => {
        let ln = 1;
        for (let k = 0; k < idx; k++)
            if (code[k] === '\n') ln++;
        return ln;
    };
    {
        let m;
        setterSinkRe.lastIndex = 0;
        while ((m = setterSinkRe.exec(code)) !== null) {
            const ln = lineOfIndex(m.index);
            if (lines[ln - 1]?.includes('/*i18n-ignore*/')) continue;
            const sink = m[1] ? `.${m[1]}()` : `${m[2]}()`;
            if (isHumanText(m[4]))
                violations.push({ line: ln, sink, literal: m[4] });
        }
    }

    // Pattern 3: Direct assignment to widget text properties
    const assignSinkRe = /\.(label|title|subtitle|description|heading|body|tooltip_text|placeholder_text)\s*=\s*(['"`])((?:\\.|(?!\2)[^\\])*)\2/g;

    // Pattern 4: WMO helper W('Clear sky', 'sun') with raw first argument
    const wmoSinkRe = /\bW\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1\s*,/g;

    // Pattern 5: Direct return of human prose / unit templates in formatter/almanac functions
    // (catches unwrapped `return 'just now'`, `return \`${v} km/h\``, `name = 'New moon'`)
    const copyLiteralRe = /(?:return\s+|(?:\?\s*|:\s*)|\bname\s*=\s*)(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;

    // Technical tokens legitimately returned by helper functions (not user-facing copy)
    const TECH_RETURN_TOKENS = new Set([
        'sun', 'moon', 'partly', 'cloud', 'fog', 'wind', 'rain', 'sleet', 'snow', 'hail', 'storm',
        'unknown', 'mainly', 'rime', 'drizzle', 'freezinglight', 'freezingheavy', 'grains',
        'showers', 'stormhail', 'stormhailheavy',
        'ok', 'none', 'failed', 'off', 'locating', 'ready', 'unavailable',
        'transient', 'rate-limited', 'malformed', 'timezone', 'unsupported-point',
        'out-of-coverage', 'network', 'timeout', 'cancelled',
        'provider', 'almanac', 'polar-day', 'polar-night',
        'metric', 'imperial', 'auto', 'chart', 'rich-pills', 'gauge-pills',
        'animated', 'solid', 'accent', 'good', 'warn', 'hot', 'muted',
        'en', 'fr', 'no', 'CAP', 'MeteoAlarm', 'NOAA NWS', 'MET Norway', 'ECCC GeoMet',
        'UTC', 'GET', 'POST', 'config', 'geocoder', 'ip', 'resolver',
        'missing', 'expired', 'clock-rewound', 'provider-mismatch', 'model-mismatch', 'city-mismatch',
    ]);

    for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx];
        const lineNo = idx + 1;
        if (line.includes('/*i18n-ignore*/')) continue;

        const record = (sink, lit) => {
            if (!isHumanText(lit)) return;
            violations.push({ line: lineNo, sink, literal: lit });
        };

        let m;
        propSinkRe.lastIndex = 0;
        while ((m = propSinkRe.exec(line)) !== null)
            record(`${m[1]}:`, m[3]);

        assignSinkRe.lastIndex = 0;
        while ((m = assignSinkRe.exec(line)) !== null)
            record(`.${m[1]} =`, m[3]);

        wmoSinkRe.lastIndex = 0;
        while ((m = wmoSinkRe.exec(line)) !== null)
            record('W()', m[2]);

        // For return/ternary copy literals, only check inside user-facing copy modules
        // (format.js, wmo.js, almanac.js, contract.js, astro.js, citypage.js, sidebar.js,
        //  window.js, prefs.js, addcity.js, hourlyzone.js, chart.js, undo.js)
        const rp = relPath(absPath);
        const isCopyModule = /\/(format|wmo|almanac|contract|astro|citypage|sidebar|window|prefs|addcity|hourlyzone|chart|undo)\.js$/.test(rp);
        if (isCopyModule && !/\b(?:N_|_|ngettext|pgettext)\s*\(/.test(line)) {
            copyLiteralRe.lastIndex = 0;
            while ((m = copyLiteralRe.exec(line)) !== null) {
                const lit = m[2];
                const stripped = lit.replace(/\$\{[^}]*\}/g, '').trim();
                if (TECH_RETURN_TOKENS.has(stripped)) continue;
                // Only flag if it contains an English word with spaces or unit suffix or capitalized prose
                const hasSpaceWord = /[A-Za-z]{2,}\s+[A-Za-z]{2,}/.test(stripped);
                const hasUnit = /\b(?:km\/h|mph|hPa|inHg|mm\/h|in\/h|mm|in|km|mi)\b/.test(stripped);
                const hasTimeWord = /\b(?:ago|now|AM|PM|Low|Moderate|High|Unknown)\b/.test(stripped);
                if (hasSpaceWord || hasUnit || hasTimeWord)
                    record('literal', lit);
            }
        }
    }

    return violations;
}

// Parse CLI args: --files <paths...> and/or --strict
const args = typeof ARGV !== 'undefined' ? ARGV : [];
const strictFlag = args.includes('--strict');
const filesIdx = args.indexOf('--files');
let targetFiles = [];
let enforce = DEFAULT_ENFORCE || strictFlag;

if (filesIdx !== -1) {
    enforce = true;
    for (let i = filesIdx + 1; i < args.length; i++) {
        if (args[i].startsWith('--')) break;
        const p = args[i];
        const abs = p.startsWith('/') ? p : `${REPO_ROOT}/${p}`;
        targetFiles.push(abs);
    }
} else {
    targetFiles = walkJsFiles(SRC_ROOT).filter(f => !EXEMPT_FILES.has(relPath(f)));
}

section(`i18n static audit (${enforce ? 'enforcing' : 'report-only'})`);

let totalFindings = 0;
for (const absPath of targetFiles) {
    const rp = relPath(absPath);
    if (EXEMPT_FILES.has(rp)) continue;
    const findings = auditFile(absPath);
    totalFindings += findings.length;
    if (enforce) {
        check(`i18n: ${rp}`, findings.length === 0,
            findings.map(f => `L${f.line} [${f.sink}] "${f.literal}"`).join(' | '));
    } else if (findings.length > 0) {
        printerr(`REPORT ${rp}: ${findings.length} unwrapped string(s) — first: L${findings[0].line} [${findings[0].sink}] "${findings[0].literal}"`);
    } else {
        printerr(`CLEAN  ${rp}: 0 unwrapped strings`);
    }
}

if (!enforce) {
    check('i18n report-only scan completed across app/src', targetFiles.length > 0,
        `scanned=${targetFiles.length} totalFindings=${totalFindings}`);
}

finish('I18N AUDIT');
