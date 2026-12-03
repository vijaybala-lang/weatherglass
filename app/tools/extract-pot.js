#!/usr/bin/env -S gjs -m
// app/tools/extract-pot.js — Pure-GJS gettext POT extractor for WeatherGlass standalone app.
// Extracts _(), N_(), ngettext(), and pgettext() calls from every file listed in
// app/po/POTFILES.in and writes (or verifies with --check) app/po/weatherglass.pot.
// Requires no external gettext / xgettext binary.

import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import System from 'system';

const HERE = GLib.filename_from_uri(import.meta.url)[0].replace(/[^/]+$/, '');
const APP_ROOT = Gio.File.new_for_path(HERE).get_parent().get_path();
const REPO_ROOT = Gio.File.new_for_path(APP_ROOT).get_parent().get_path();
const POTFILES_PATH = GLib.build_filenamev([APP_ROOT, 'po', 'POTFILES.in']);
const POT_PATH = GLib.build_filenamev([APP_ROOT, 'po', 'weatherglass.pot']);

const dec = new TextDecoder();
const enc = new TextEncoder();

function readText(path) {
    const [ok, bytes] = GLib.file_get_contents(path);
    if (!ok) throw new Error(`Unable to read ${path}`);
    return dec.decode(bytes);
}

/** Decode a JS single- or double-quoted string literal body into raw text. */
function unescapeJsString(raw) {
    let out = '';
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (ch !== '\\' || i + 1 >= raw.length) {
            out += ch;
            continue;
        }
        const next = raw[++i];
        switch (next) {
        case 'n': out += '\n'; break;
        case 'r': out += '\r'; break;
        case 't': out += '\t'; break;
        case '\\': out += '\\'; break;
        case '\'': out += '\''; break;
        case '"': out += '"'; break;
        case 'u': {
            if (raw[i + 1] === '{') {
                const end = raw.indexOf('}', i + 2);
                if (end > i + 2) {
                    const cp = parseInt(raw.slice(i + 2, end), 16);
                    if (Number.isFinite(cp)) out += String.fromCodePoint(cp);
                    i = end;
                    break;
                }
            } else if (i + 4 < raw.length) {
                const cp = parseInt(raw.slice(i + 1, i + 5), 16);
                if (Number.isFinite(cp)) {
                    out += String.fromCharCode(cp);
                    i += 4;
                    break;
                }
            }
            out += 'u';
            break;
        }
        default: out += next; break;
        }
    }
    return out;
}

/** Tokenize JS enough to skip comments/regexes and read string literals + call arguments. */
function tokenize(src) {
    const tokens = [];
    let i = 0;
    let line = 1;
    const n = src.length;

    const prevSignificant = () => (tokens.length ? tokens[tokens.length - 1] : null);
    const canStartRegex = () => {
        const p = prevSignificant();
        if (!p) return true;
        if (p.type === 'punct') return '([{=,:;!?&|^~+-*%<>'.includes(p.val);
        if (p.type === 'ident') {
            return /^(?:return|case|throw|typeof|void|delete|in|instanceof|new|of|await|yield)$/.test(p.val);
        }
        return false;
    };

    while (i < n) {
        const ch = src[i];
        const next = src[i + 1];

        if (ch === '\n') { line++; i++; continue; }
        if (ch === ' ' || ch === '\t' || ch === '\r') { i++; continue; }

        // Line comment
        if (ch === '/' && next === '/') {
            const nl = src.indexOf('\n', i);
            i = nl === -1 ? n : nl;
            continue;
        }
        // Block comment
        if (ch === '/' && next === '*') {
            const end = src.indexOf('*/', i + 2);
            const stop = end === -1 ? n : end + 2;
            for (let k = i; k < stop; k++) if (src[k] === '\n') line++;
            i = stop;
            continue;
        }
        // Regex literal
        if (ch === '/' && canStartRegex()) {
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
                tokens.push({ type: 'regex', val: src.slice(i, j), line });
                i = j;
                continue;
            }
        }
        // String literal ('...' or "...")
        if (ch === '\'' || ch === '"') {
            const q = ch;
            const startLine = line;
            let j = i + 1;
            let raw = '';
            while (j < n && src[j] !== q) {
                if (src[j] === '\\' && j + 1 < n) {
                    if (src[j + 1] === '\n') line++;
                    raw += src[j] + src[j + 1];
                    j += 2;
                    continue;
                }
                if (src[j] === '\n') line++;
                raw += src[j++];
            }
            tokens.push({ type: 'str', val: unescapeJsString(raw), line: startLine });
            i = j < n ? j + 1 : n;
            continue;
        }
        // Template literal (simple no-interpolation templates only; skip complex ones)
        if (ch === '`') {
            const startLine = line;
            let j = i + 1;
            let raw = '';
            let hasExpr = false;
            let depth = 0;
            while (j < n) {
                if (src[j] === '\\' && j + 1 < n) {
                    if (src[j + 1] === '\n') line++;
                    raw += src[j] + src[j + 1];
                    j += 2;
                    continue;
                }
                if (depth === 0 && src[j] === '`') { j++; break; }
                if (depth === 0 && src[j] === '$' && src[j + 1] === '{') {
                    hasExpr = true;
                    depth = 1;
                    j += 2;
                    continue;
                }
                if (depth > 0) {
                    if (src[j] === '{') depth++;
                    else if (src[j] === '}') depth--;
                    if (src[j] === '\n') line++;
                    j++;
                    continue;
                }
                if (src[j] === '\n') line++;
                raw += src[j++];
            }
            tokens.push({
                type: hasExpr ? 'tpl-expr' : 'str',
                val: hasExpr ? '' : unescapeJsString(raw),
                line: startLine,
            });
            i = j;
            continue;
        }
        // Identifier
        if (/[A-Za-z_$]/.test(ch)) {
            const start = i;
            while (i < n && /[A-Za-z0-9_$]/.test(src[i])) i++;
            tokens.push({ type: 'ident', val: src.slice(start, i), line });
            continue;
        }
        // Number
        if (/[0-9]/.test(ch)) {
            const start = i;
            while (i < n && /[0-9a-zA-Z._]/.test(src[i])) i++;
            tokens.push({ type: 'num', val: src.slice(start, i), line });
            continue;
        }
        // Punctuation
        tokens.push({ type: 'punct', val: ch, line });
        i++;
    }
    return tokens;
}

/** Read a string expression (one literal or `'a' + 'b'` concatenation) starting at `idx`. */
function readStringArg(tokens, idx) {
    if (idx >= tokens.length || tokens[idx].type !== 'str') return null;
    let val = tokens[idx].val;
    let next = idx + 1;
    while (next + 1 < tokens.length
        && tokens[next].type === 'punct' && tokens[next].val === '+'
        && tokens[next + 1].type === 'str') {
        val += tokens[next + 1].val;
        next += 2;
    }
    return { val, next };
}

function extractFromFile(relPath, entries) {
    const absPath = GLib.build_filenamev([REPO_ROOT, relPath]);
    const tokens = tokenize(readText(absPath));

    const record = (ctx, singular, plural, line) => {
        if (!singular) return;
        const key = `${ctx ?? ''}\u0004${singular}\u0000${plural ?? ''}`;
        let item = entries.get(key);
        if (!item) {
            item = { ctx: ctx ?? null, msgid: singular, plural: plural ?? null, refs: [] };
            entries.set(key, item);
        }
        const ref = `${relPath}:${line}`;
        if (!item.refs.includes(ref))
            item.refs.push(ref);
    };

    for (let i = 0; i < tokens.length - 2; i++) {
        const tok = tokens[i];
        if (tok.type !== 'ident') continue;
        // Skip property accesses (`obj._(...)`) or function definitions (`function _(...)`)
        const prev = i > 0 ? tokens[i - 1] : null;
        if (prev && ((prev.type === 'punct' && prev.val === '.')
            || (prev.type === 'ident' && prev.val === 'function'))) {
            continue;
        }
        if (tokens[i + 1].type !== 'punct' || tokens[i + 1].val !== '(') continue;

        const fn = tok.val;
        if (fn === '_' || fn === 'N_') {
            const arg1 = readStringArg(tokens, i + 2);
            if (arg1 && tokens[arg1.next]?.type === 'punct' && tokens[arg1.next].val === ')')
                record(null, arg1.val, null, tok.line);
        } else if (fn === 'ngettext') {
            const arg1 = readStringArg(tokens, i + 2);
            if (!arg1) continue;
            if (tokens[arg1.next]?.type !== 'punct' || tokens[arg1.next].val !== ',') continue;
            const arg2 = readStringArg(tokens, arg1.next + 1);
            if (!arg2) continue;
            record(null, arg1.val, arg2.val, tok.line);
        } else if (fn === 'pgettext') {
            const arg1 = readStringArg(tokens, i + 2);
            if (!arg1) continue;
            if (tokens[arg1.next]?.type !== 'punct' || tokens[arg1.next].val !== ',') continue;
            const arg2 = readStringArg(tokens, arg1.next + 1);
            if (!arg2) continue;
            record(arg1.val, arg2.val, null, tok.line);
        }
    }
}

function poEscape(str) {
    return str
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\t/g, '\\t')
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n');
}

function formatPoField(keyword, str) {
    if (!str.includes('\n'))
        return `${keyword} "${poEscape(str)}"`;
    const parts = str.split('\n');
    const lines = [`${keyword} ""`];
    for (let i = 0; i < parts.length; i++) {
        const suffix = i < parts.length - 1 ? '\\n' : '';
        if (i === parts.length - 1 && parts[i] === '') break;
        lines.push(`"${poEscape(parts[i])}${suffix}"`);
    }
    return lines.join('\n');
}

function buildPot() {
    const potfiles = readText(POTFILES_PATH)
        .split('\n')
        .map(l => l.trim())
        .filter(l => l && !l.startsWith('#'));

    const entries = new Map();
    for (const rel of potfiles)
        extractFromFile(rel, entries);

    const sorted = [...entries.values()].sort((a, b) => {
        const ra = a.refs[0] ?? '';
        const rb = b.refs[0] ?? '';
        if (ra !== rb) return ra < rb ? -1 : 1;
        if (a.msgid !== b.msgid) return a.msgid < b.msgid ? -1 : 1;
        return (a.ctx ?? '') < (b.ctx ?? '') ? -1 : 1;
    });

    const out = [
        '# WeatherGlass standalone app translation template.',
        '# Generated by app/tools/extract-pot.js from app/po/POTFILES.in.',
        '#, fuzzy',
        'msgid ""',
        'msgstr ""',
        '"Project-Id-Version: WeatherGlass 1.0.0\\n"',
        '"MIME-Version: 1.0\\n"',
        '"Content-Type: text/plain; charset=UTF-8\\n"',
        '"Content-Transfer-Encoding: 8bit\\n"',
        '"Plural-Forms: nplurals=2; plural=(n != 1);\\n"',
        '',
    ];

    for (const e of sorted) {
        for (const ref of e.refs)
            out.push(`#: ${ref}`);
        if (e.ctx !== null)
            out.push(formatPoField('msgctxt', e.ctx));
        out.push(formatPoField('msgid', e.msgid));
        if (e.plural !== null) {
            out.push(formatPoField('msgid_plural', e.plural));
            out.push('msgstr[0] ""');
            out.push('msgstr[1] ""');
        } else {
            out.push('msgstr ""');
        }
        out.push('');
    }

    return { text: out.join('\n'), count: sorted.length, files: potfiles.length };
}

const args = typeof ARGV !== 'undefined' ? ARGV : [];
const checkMode = args.includes('--check');

const { text, count, files } = buildPot();

if (checkMode) {
    if (!GLib.file_test(POT_PATH, GLib.FileTest.EXISTS)) {
        printerr(`FAIL extract-pot --check: missing ${POT_PATH}`);
        System.exit(1);
    }
    const existing = readText(POT_PATH);
    if (existing !== text) {
        printerr(`FAIL extract-pot --check: app/po/weatherglass.pot is out of date (${count} entries across ${files} files); re-run gjs -m app/tools/extract-pot.js`);
        System.exit(1);
    }
    print(`EXTRACT-POT CHECK PASSED (${count} messages across ${files} files)`);
    System.exit(0);
} else {
    const f = Gio.File.new_for_path(POT_PATH);
    GLib.mkdir_with_parents(f.get_parent().get_path(), 0o755);
    f.replace_contents(enc.encode(text), null, false, Gio.FileCreateFlags.NONE, null);
    print(`Wrote ${POT_PATH} (${count} messages across ${files} files)`);
    System.exit(0);
}
