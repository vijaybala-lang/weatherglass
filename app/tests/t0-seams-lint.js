// t0-seams-lint.js — static enforcement of S2 clock/timer seam ban (design-doc.md §4.1 S2):
// No Date.now(), no argument-less new Date(), and no GLib.timeout_add* in app/src
// outside clock.js, glyph.js (frame heart), and the three parity-locked clones
// (painter.js, moon.js, sky.js).
//
// Legacy f7f1e2f baseline files owned by downstream waves (citypage.js, window.js,
// addcity.js) are skipped ONLY while byte-identical to their f7f1e2f blob (the
// moment a downstream workstream touches one, enforcement turns on automatically).
// store.js is skipped ONLY before it imports ./clock.js (Wave 0 config_schema has
// depends_on: []). Pass --strict or --files <paths...> to enforce with zero grace.

import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import { section, check, finish } from './lib/harness.js';

const HERE = GLib.filename_from_uri(import.meta.url)[0].replace(/[^/]+$/, '');
const REPO_ROOT = Gio.File.new_for_path(HERE).get_parent().get_parent().get_path();
const SRC_ROOT = `${REPO_ROOT}/app/src`;

const PERMANENT_EXEMPT = new Set([
    'app/src/clock.js',
    'app/src/glyph.js',
    'app/src/painter.js',
    'app/src/moon.js',
    'app/src/sky.js',
]);

// Exact SHA-256 of untouched f7f1e2f files owned by later workstreams.
const UNMIGRATED_F7F1E2F_HASHES = {
    'app/src/citypage.js': '0006e1d5aa8d8484f53abb38b2716084b6fc0b089c066a60d8789e6457004372',
    'app/src/window.js': 'cb4dafef436ac07d95b1fab078e3108babf229955ecaa7dd9e9b0a829b0e51fa',
    'app/src/addcity.js': '402120a767f8cbb84b5dac27b8016b5db66fa2b5bc99d4a276509dd2d51156f8',
};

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

/** Heuristic: true if a `/` at the current position begins a regex literal rather than division. */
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

/** Strip comments, regex literals, and string literal contents while preserving line numbers. */
function stripCommentsAndStrings(src) {
    let out = '';
    let i = 0;
    const n = src.length;
    while (i < n) {
        const ch = src[i];
        const next = src[i + 1];
        if (ch === '/' && next === '/') {
            while (i < n && src[i] !== '\n') i++;
            continue;
        }
        if (ch === '/' && next === '*') {
            i += 2;
            while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
                if (src[i] === '\n') out += '\n';
                i++;
            }
            i += 2;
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
                out += '//';
                i = j;
                continue;
            }
        }
        if (ch === '\'' || ch === '"') {
            const q = ch;
            out += q;
            i++;
            while (i < n && src[i] !== q) {
                if (src[i] === '\\' && i + 1 < n) {
                    if (src[i + 1] === '\n') out += '\n';
                    i += 2;
                    continue;
                }
                if (src[i] === '\n') out += '\n';
                i++;
            }
            if (i < n) { out += q; i++; }
            continue;
        }
        if (ch === '`') {
            out += '`';
            i++;
            let depth = 0;
            while (i < n) {
                if (src[i] === '\\' && i + 1 < n) {
                    if (src[i + 1] === '\n') out += '\n';
                    i += 2;
                    continue;
                }
                if (depth === 0 && src[i] === '`') {
                    out += '`';
                    i++;
                    break;
                }
                if (depth === 0 && src[i] === '$' && src[i + 1] === '{') {
                    depth = 1;
                    out += '${';
                    i += 2;
                    continue;
                }
                if (depth > 0) {
                    if (src[i] === '{') depth++;
                    else if (src[i] === '}') depth--;
                    out += src[i];
                    i++;
                    continue;
                }
                if (src[i] === '\n') out += '\n';
                i++;
            }
            continue;
        }
        out += ch;
        i++;
    }
    return out;
}

const RULES = [
    { name: 'Date.now()', re: /\bDate\s*\.\s*now\s*\(/g },
    { name: 'bare new Date()', re: /\bnew\s+Date\s*\(\s*\)/g },
    { name: 'GLib.timeout_add*', re: /\bGLib\s*\.\s*timeout_add\w*\s*\(/g },
];

function lintSource(src) {
    const stripped = stripCommentsAndStrings(src);
    const lines = stripped.split('\n');
    const hits = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        for (const rule of RULES) {
            rule.re.lastIndex = 0;
            if (rule.re.test(line))
                hits.push(`L${i + 1}: ${rule.name}`);
        }
    }
    return hits;
}

const args = typeof ARGV !== 'undefined' ? ARGV : [];
const strict = args.includes('--strict');
const filesIdx = args.indexOf('--files');
let targetFiles = [];
let explicitFiles = false;

if (filesIdx !== -1) {
    explicitFiles = true;
    for (let i = filesIdx + 1; i < args.length; i++) {
        if (args[i].startsWith('--')) break;
        const p = args[i];
        targetFiles.push(p.startsWith('/') ? p : `${REPO_ROOT}/${p}`);
    }
} else {
    targetFiles = walkJsFiles(SRC_ROOT);
}

section('S2 seams lint (no Date.now / bare new Date() / GLib.timeout_add*)');

let checkedCount = 0;
for (const absPath of targetFiles) {
    const rp = relPath(absPath);
    if (PERMANENT_EXEMPT.has(rp)) continue;

    const [ok, bytes] = GLib.file_get_contents(absPath);
    if (!ok) {
        check(`readable: ${rp}`, false, 'file_get_contents failed');
        continue;
    }
    const text = new TextDecoder().decode(bytes);

    if (!strict && !explicitFiles) {
        if (UNMIGRATED_F7F1E2F_HASHES[rp]) {
            const sha = GLib.compute_checksum_for_bytes(GLib.ChecksumType.SHA256, bytes);
            if (sha === UNMIGRATED_F7F1E2F_HASHES[rp]) {
                printerr(`SKIP  ${rp} (untouched f7f1e2f baseline; enforced once edited)`);
                continue;
            }
        }
        // Wave 0 config_schema runs in parallel with foundation (depends_on: []),
        // so store.js cannot import ./clock.js until integration.
        if (rp === 'app/src/store.js' && !/from\s+['"]\.\/clock\.js['"]/.test(text)) {
            printerr(`SKIP  ${rp} (pre-clock Wave 0 store.js; enforced once wired to clock.js)`);
            continue;
        }
    }

    checkedCount++;
    const hits = lintSource(text);
    check(`seams-lint: ${rp}`, hits.length === 0, hits.join(', '));
}

check('seams-lint checked non-exempt app/src modules', checkedCount > 0, `checked=${checkedCount}`);
finish('SEAMS LINT');
