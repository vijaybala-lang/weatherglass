/* tests/guide.test.mjs -- EGO review-guidelines locks: every shipped module
 * is static-checked against the automatable rules of
 * https://gjs.guide/extensions/review-guidelines/best-practices.html so a
 * reviewer never finds one a second time (v6 shipped optional chaining
 * back into code v5 had cleaned). Rules are deliberately stricter than
 * "is this check semantically necessary": a reviewer greps for the token,
 * not the intent, so shipped code stays token-free.
 */
import { file, test, eq, ok, report } from './harness.mjs';
import Gio from 'gi://Gio';
import { AQI_PROVIDER_IDS } from '../aqi.js';

file('guide');

const ROOT = Gio.File.new_for_uri(import.meta.url)
    .get_parent().get_parent().get_path();
const read = path => {
    const [success, bytes] = Gio.File.new_for_path(path).load_contents(null);
    ok(success, `unreadable: ${path}`);
    return new TextDecoder().decode(bytes);
};

// the shipped set: top-level modules, exactly what package.sh zips
const shipped = [];
const dir = Gio.File.new_for_path(ROOT);
const en = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
for (let info = en.next_file(null); info; info = en.next_file(null)) {
    const name = info.get_name();
    if (name.endsWith('.js'))
        shipped.push(name);
}
ok(shipped.length >= 10, `expected the full module set, found ${shipped.join(', ')}`);
const sources = Object.fromEntries(shipped.map(name =>
    [name, read(`${ROOT}/${name}`)]));

/* -- helpers ---------------------------------------------------------- */

// line-numbered regex scan; hits read "file:line: trimmed source"
const scan = (regex, files = shipped) => {
    const hits = [];
    for (const name of files)
        sources[name].split('\n').forEach((line, k) => {
            if (regex.test(line))
                hits.push(`${name}:${k + 1}: ${line.trim().slice(0, 88)}`);
        });
    return hits;
};

const silence = hits => ok(hits.length === 0,
    `${hits.length} violation(s):\n    ${hits.join('\n    ')}`);

// brace-match forward from an opening '{' index; returns the body
const matchedBrace = (src, openIndex) => {
    let depth = 0;
    for (let i = openIndex; i < src.length; i++) {
        if (src[i] === '{')
            depth++;
        else if (src[i] === '}' && --depth === 0)
            return src.slice(openIndex + 1, i);
    }
    throw new Error('unbalanced braces');
};

// catch clauses whose body says NOTHING AT ALL: a comment-only body is an
// informed, documented fallback (what reviewers flag is the bare swallow)
function silentCatches(name) {
    const src = sources[name];
    const hits = [];
    const at = index => `${name}:${src.slice(0, index).split('\n').length}`;
    const re = /\bcatch\b\s*(\([^()]*\))?\s*\{/g;
    let match;
    while ((match = re.exec(src))) {
        const body = matchedBrace(src, re.lastIndex - 1);
        if (body.trim() === '')
            hits.push(at(match.index) + ' (empty catch)');
    }
    const promise = /\.catch\(\s*(?:\([^()]*\)|\w+)\s*=>\s*\{\s*\}\s*\)/g;
    while ((match = promise.exec(src)))
        hits.push(at(match.index) + ' (empty .catch)');
    return hits;
}

/* -- avoid unnecessary checks ----------------------------------------- */

// weather.js reads provider JSON (Open-Meteo / Met.no / NOAA) whose fields
// are genuinely absent; the guide bans ?. on guaranteed methods and
// built-in APIs, which is every other module's only use of it.
// aqi.js reads AirNow / OpenAQ v3 JSON whose optional fields may be omitted.
const CHAINING_EXEMPT = ['weather.js', 'aqi.js'];
/* Issue #94: the Today tile once recomputed its hi/lo from the
 * chart's rolling 24 h window, so at 4 PM it quoted TOMORROW
 * afternoon's peak as today's high (31° against BOM's calendar-day
 * 26°). Tiles quote the provider's calendar-day row, like every
 * other weather surface; only the chart window rolls. The lock is
 * the absence of the override mechanism itself. */
test('day tiles quote calendar days, never the rolling chart window', () => {
    silence(scan(/_dayHiLabels|hiLabel\.set_text/, ['menu.js']));
    ok(sources['menu.js'].includes('text: fmtTemp(dayItem.tmax, units)'),
        'tile high must come from the provider daily row');
});

/* v11 zipcheck caught GLib.DateTime.now_local() (does not exist;
 * the constructor is new_now_local) throwing inside every fetch --
 * invisible headless because no test drives WeatherClient.fetch.
 * GJS renamed-constructor traps get a token lock, not a memory. */
test('GLib.DateTime constructors use their GJS new_ names', () => {
    silence(scan(/DateTime\.now_(local|utc)\(/));
});

test('no optional chaining in shell modules', () => {
    silence(scan(/\?\./, shipped.filter(n => !CHAINING_EXEMPT.includes(n))));
    // weather.js and aqi.js are exempt only for optional JSON property reads,
    // never optional method calls like respHeaders?.get_one() or fn?.()
    silence(scan(/\?\.\s*(?:\w+\s*)?\(/));
});

test('no runtime function-type checks', () => {
    silence(scan(/typeof\s[\w.$\[\]'"]+\s*[=!]==?\s*['"]function['"]|['"]function['"]\s*[=!]==?\s*typeof/));
});

test('no cross-version feature detection', () => {
    // the call(obj,'setFoo','set_foo') shim species: typeof probes on
    // MEMBERS and 'method' in obj -- the guide's remedy is one targeted
    // Shell version. Data-field !== undefined checks are deliberately
    // NOT flagged: no regex separates provider-JSON fields from API
    // methods, and that half stays the semantic audit's
    silence(scan(/typeof\s+\w+[.\[]|['"][\w.]+['"]\s+in\s+\w/));
});

test('no boolean lifecycle flags', () => {
    silence(scan(/this\._(?:is?)?(?:destroyed|disposed|enabled)\s*=\s*(?:true|false)/));
});

test('no silent catch blocks', () => {
    silence(shipped.flatMap(silentCatches));
});

test('no unnecessary try/catch around non-throwing lifecycle calls', () => {
    // gjs.guide: destroy(), connect(), disconnect(), abort(), GLib.Source.remove()
    // never throw during normal execution and must not be wrapped in try/catch.
    const nonThrowingLine = new RegExp(
        '^(?:if\\s*\\([^)]+\\)\\s*\\{?|' +
        'GLib\\.[Ss]ource[._]remove\\s*\\([^)]*\\);?|' +
        '[\\w$.]+\\.(?:destroy|connect|disconnect|abort)\\s*\\([^)]*\\);?|' +
        'this\\._?\\w+\\s*=\\s*(?:null|0);?|' +
        '\\}|//.*|)$'
    );
    const hits = [];
    for (const name of shipped) {
        const src = sources[name];
        const re = /\btry\s*\{/g;
        let match;
        while ((match = re.exec(src))) {
            const body = matchedBrace(src, re.lastIndex - 1);
            const after = src.slice(re.lastIndex + body.length + 1).trimStart();
            if (!after.startsWith('catch'))
                continue;
            const stmts = body.split('\n').map(l => l.trim())
                .filter(l => l && !l.startsWith('//'));
            if (stmts.length > 0 && stmts.every(s => nonThrowingLine.test(s))) {
                const line = src.slice(0, match.index).split('\n').length;
                hits.push(`${name}:${line}: try/catch wraps only non-throwing cleanup (${stmts[0]})`);
            }
        }
    }
    silence(hits);
});

test('super.destroy() is the final statement in custom destroy() methods', () => {
    const hits = [];
    for (const name of shipped) {
        const src = sources[name];
        const re = /\bdestroy\s*\(\s*\)\s*\{/g;
        let match;
        while ((match = re.exec(src))) {
            const body = matchedBrace(src, re.lastIndex - 1);
            if (!body.includes('super.destroy()'))
                continue;
            const stmts = body.split('\n').map(l => l.trim())
                .filter(l => l && !l.startsWith('//'));
            if (stmts[stmts.length - 1] !== 'super.destroy();') {
                const line = src.slice(0, match.index).split('\n').length;
                hits.push(`${name}:${line}: last statement is '${stmts[stmts.length - 1]}', expected 'super.destroy();'`);
            }
        }
    }
    silence(hits);
});

test('timeout removal or guard sits adjacent to GLib.timeout_add creation', () => {
    // gjs.guide: removing an old timer must sit close to creating the new one
    // (within the same method, not hidden in a distant helper).
    const hits = [];
    for (const name of shipped) {
        const lines = sources[name].split('\n');
        for (let i = 0; i < lines.length; i++) {
            const direct = lines[i].match(/(this\._\w+)\s*=\s*GLib\.timeout_add/);
            let prop = direct ? direct[1] : null;
            if (!prop && /GLib\.timeout_add/.test(lines[i])) {
                const nextWindow = lines.slice(i + 1, Math.min(lines.length, i + 12)).join('\n');
                const assigned = nextWindow.match(/(this\._\w+)\s*=\s*\w+\s*;/);
                if (assigned)
                    prop = assigned[1];
            }
            if (!prop)
                continue;
            const prev = lines.slice(Math.max(0, i - 25), i).join('\n');
            const escaped = prop.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const hasRemove = new RegExp(`GLib\\.[Ss]ource[._]remove\\s*\\(\\s*${escaped}\\b`).test(prev);
            const hasGuard = new RegExp(`if\\s*\\([^\\n]*${escaped}\\b`).test(prev);
            if (!hasRemove && !hasGuard)
                hits.push(`${name}:${i + 1}: ${prop} created without adjacent source_remove or guard`);
        }
    }
    silence(hits);
});

test('process isolation: shell modules stay GTK-free, prefs stays Shell-free', () => {
    const shellModules = shipped.filter(n => n !== 'prefs.js');
    silence(scan(/from\s+['"]gi:\/\/(?:Gtk|Gdk|Adw)\b/, shellModules));
    silence(scan(/from\s+['"](?:gi:\/\/(?:St|Clutter|Meta|Shell)\b|resource:\/\/\/org\/gnome\/shell\/)/, ['prefs.js']));
});

test('no AI stub notices or TODO/FIXME placeholders in shipped modules', () => {
    silence(scan(/Generated with AI|Do NOT upload to extensions\.gnome\.org|\b(?:TODO|FIXME)\b/i));
});

test('new GObject subclasses use constructor() instead of _init()', () => {
    // gjs.guide recommends ESM constructor()/super() over _init()/super._init()
    // for GNOME 45+. Existing legacy subclasses are frozen; no new _init() may land.
    const legacyCounts = {
        'animation.js': 2,  // WarningIcon, WeatherIcon
        'extension.js': 1,  // WeatherIndicator
        'menu.js': 2,       // SkyArea, ChartArea
        'prefs.js': 1,      // ResultRow
    };
    const hits = [];
    for (const name of shipped) {
        const found = [...sources[name].matchAll(/^\s+_init\s*\(/gm)];
        const allowed = legacyCounts[name] ?? 0;
        if (found.length > allowed)
            hits.push(`${name}: ${found.length} _init() method(s), legacy cap is ${allowed} (use constructor() for new classes)`);
    }
    silence(hits);
});

test('no GtkWidget.destroy in prefs (GTK4 removed it)', () => {
    // prefs.js is the only Gtk4/Adw surface shipped; Gtk.Widget.destroy
    // does not exist there (Clutter actors in the shell modules still
    // have theirs). The call threw AFTER clearResults had spliced its
    // tracking array, orphaning the not-yet-removed search rows so
    // every later city search appended (#89 follow-up, journal-proven:
    // "TypeError: row.destroy is not a function"). Removal unparents;
    // that is the whole GTK4 idiom.
    silence(scan(/\.destroy\s*\(/, ['prefs.js']));
});

test('no StBoxLayout.vertical in shell modules (GNOME 51 removed it)', () => {
    // GNOME 45-47 lacked St.BoxLayout.orientation; GNOME 51 removed
    // St.BoxLayout.vertical. Passing layout_manager: new Clutter.BoxLayout({
    // orientation: Clutter.Orientation.VERTICAL }) works across 45-51
    // without version branching.
    silence(scan(/\bvertical\s*:/));
});

test('no AtkObject.get/set_description calls (collides with Atk.Action on GNOME 45-46)', () => {
    // On GNOME 45-46 (gjs 1.78-1.80), StWidgetAccessible implements Atk.Action
    // whose get/set_description(i, ...) shadows Atk.Object.get/set_description(),
    // throwing "At least N argument(s) required". Using the accessible_description
    // property works across GNOME 45-51 with one code path.
    silence(scan(/\.(?:get|set)_description\s*\(/));
    const probe = read(`${ROOT}/tools/harness/probe@vijaybala.dev/card-mode.js`);
    ok(!/\.(?:get|set)_description\s*\(/.test(probe),
        'card-mode.js must read accessible_description instead of get_description()');
});

/* -- formatting and review hygiene ------------------------------------- */

test('lines stay within 200 characters', () => {
    const hits = [];
    for (const name of shipped)
        sources[name].split('\n').forEach((line, k) => {
            if (line.length > 200)
                hits.push(`${name}:${k + 1} (${line.length} chars)`);
        });
    silence(hits);
});

test('no emoji or block-char progress bars used as UI elements', () => {
    silence(scan(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{2580}-\u{259F}]/u));
});

/* -- subprocesses and D-Bus -------------------------------------------- */

test('no external process spawning', () => {
    silence(scan(/Gio\.Subprocess|GLib\.spawn|Subprocess\.new/));
});

/* -- settings schema lives in metadata ---------------------------------- */

test('schema id comes from metadata, not call sites', () => {
    const meta = JSON.parse(read(`${ROOT}/metadata.json`));
    ok(meta['settings-schema'], 'metadata.json must declare settings-schema');
    silence(scan(/getSettings\(\s*['"]/));
});

/* EGO renders donations from metadata; named platforms take bare
 * handles (a full URL would double-expand), and both handles have a
 * second home in prefs -- the copies must never drift. */
test('donation handles are bare and mirror prefs', () => {
    const meta = JSON.parse(read(`${ROOT}/metadata.json`));
    const allowed = ['buymeacoffee', 'custom', 'github', 'kofi',
        'liberapay', 'opencollective', 'patreon', 'paypal'];
    ok(meta.donations && typeof meta.donations === 'object',
        'metadata.json must declare donations');
    for (const [key, value] of Object.entries(meta.donations)) {
        ok(allowed.includes(key), `unknown donations key: ${key}`);
        const values = Array.isArray(value) ? value : [value];
        ok(values.length >= 1 && values.length <= 3,
            `donations.${key} must carry 1-3 values`);
        for (const v of values) {
            ok(typeof v === 'string' && v.length > 0,
                `donations.${key} values must be non-empty strings`);
            if (key !== 'custom')
                ok(!v.includes('/') && !v.includes(':'),
                    `donations.${key} must be a bare handle, not a URL`);
        }
    }
    const prefs = read(`${ROOT}/prefs.js`);
    const coffee = prefs.match(/buymeacoffee\.com\/([^'"]+)/);
    ok(coffee, 'prefs must carry the buymeacoffee link');
    eq(meta.donations.buymeacoffee, coffee[1]);
    const paypal = prefs.match(/paypal\.me\/([^'"]+)/);
    ok(paypal, 'prefs must carry the paypal link');
    eq(meta.donations.paypal, paypal[1]);
});

/* The prefs picker, the gschema choices and the gsettings default are
 * three lists the user can desync by touching one: a model id in prefs
 * but not gschema is a write the settings layer rejects (silent no-op),
 * a choice in gschema but not prefs is unreachable. One lock, both
 * directions, plus the label count so the ComboRow can never index a
 * missing row (v9 widened the picker; drift here is invisible until a
 * user hits it). */
test('the forecast-model picker mirrors the schema choices', () => {
    const prefs = read(`${ROOT}/prefs.js`);
    const xml = read(`${ROOT}/schemas/org.gnome.shell.extensions.weatherglass.gschema.xml`);
    const ids = [...prefs.matchAll(/const MODEL_IDS = \[([^\]]+)\]/g)][0][1]
        .split(',').map(s => s.trim().replace(/'/g, ''));
    const choices = [...xml.matchAll(/name="om-model"[\s\S]*?<choices>([\s\S]*?)<\/choices>/g)][0][1]
        .match(/value="([^"]+)"/g).map(m => m.slice(7, -1));
    eq(new Set(ids).size, ids.length);            // prefs list has no dupes
    eq(new Set(choices).size, choices.length);    // schema has no dupes
    for (const id of ids)
        ok(choices.includes(id), `prefs offers ${id} but gschema rejects it`);
    for (const c of choices)
        ok(ids.includes(c), `gschema allows ${c} but the picker hides it`);
    // every id needs a visible label at the same index
    const labels = [...prefs.matchAll(
        /title: _\('Forecast model'\)[\s\S]*?strings: \[([\s\S]*?)\]/g)][0][1]
        .match(/_\('[^']*'\)/g);
    eq(labels.length, ids.length);
    // the wide picker is the v9 feature: these models must be present
    for (const m of ['ecmwf_ifs', 'gem_global', 'jma_seamless',
                     'ukmo_global_deterministic_10km'])
        ok(ids.includes(m), `picker must expose ${m}`);
});

// the site copy is rendered from the manifest at upload time, so the
// kit's human-readable mirror must never drift from it (v6 saw the
// old upload-form text go stale twice, wording included)
test('upload kit mirrors the manifest description', () => {
    const meta = JSON.parse(read(`${ROOT}/metadata.json`));
    ok(typeof meta.description === 'string' && meta.description.length > 80,
        'manifest description must be the full pitch');
    ok(read(`${ROOT}/ego-upload-notes.md`).includes(meta.description),
        'ego-upload-notes.md must contain the manifest description verbatim');
});

// release HOW-TO lives in exactly one place: skills/weatherglass-release.
// AGENTS.md keeps the principles and must point there; the ego kit keeps
// only EGO-page material (description mirror, capture order, reviewer
// answers) -- command lines drift (the stale glib-compile-schemas gate
// outlived the bug that made it), and drift is cheap when one file owns
// them. (The release ritual itself -- GitHub release list + README
// link bump -- is the half an agent skipped at v7: this lock forces the
// ritual text to exist where the commands live.)
test('release ritual: skill owns commands, AGENTS points, kit stays prose', () => {
    const skill = read(`${ROOT}/skills/weatherglass-release/SKILL.md`);
    ok(/gh release create/.test(skill) && /gnome-extensions install/.test(skill) &&
        /extensions\.gnome\.org\/upload/.test(skill),
        'skill must carry the concrete commands (gh release, install, upload URL)');
    ok(/releases\/tag\//.test(skill) && /sha256sum/.test(skill),
        'skill must mandate the release-list/README link bump and the sha record');
    ok(/golden/i.test(skill) && /bless/i.test(skill),
        'skill must own the golden-lock meaning and bless discipline -- ' +
        'a release that blesses away a mismatch ships a visual regression');
    ok(/BEST-PRACTICES\.md/.test(skill) && /git diff --name-only/.test(skill),
        'skill must run the release-vs-release diff against BEST-PRACTICES.md -- ' +
        'the semantic EGO audit is exactly the scope between tags');
    ok(/agent installs/i.test(skill) && /logout\/login/.test(skill),
        'skill must assign the live install to the agent (mechanical) and ' +
        'leave the operator exactly the logout/login + surface walk');
    ok(/tools\/golden\/shell/.test(skill) && /screenshots are the goldens/i.test(skill),
        'upload imagery is the golden lock itself -- a second capture set ' +
        'is a second source of truth, and it rotted at v7');
    ok(/AGENTS\.md/.test(skill), 'AGENTS.md must be in the skill\'s contract');
    const agents = read(`${ROOT}/AGENTS.md`);
    ok(/skills\/weatherglass-release\/SKILL\.md/.test(agents),
        'AGENTS.md must reference the release skill');
    const pre = agents.slice(agents.indexOf('## Pre-upload release review'));
    ok(!/```sh/.test(pre),
        'AGENTS pre-upload section keeps prose principles, not commands (they rot there)');
    const kit = read(`${ROOT}/ego-upload-notes.md`);
    ok(!/```sh|gnome-extensions install|gh release|glib-compile-schemas/.test(kit),
        'ego-upload-notes.md must not carry command lines -- the skill owns those');
});

// Review rounds must not inflate the version counter: fixing reviewer
// findings produces new BYTES (new sha, re-certified, re-attached) but
// the same release. The skill must say so where the bump rule lives.
test('release ritual: addressing review comments never bumps the version', () => {
    const skill = read(`${ROOT}/skills/weatherglass-release/SKILL.md`);
    ok(/reviewer comments[\s\S]{0,400}same version/i.test(skill) ||
       /same version[\s\S]{0,400}reviewer comments/i.test(skill),
        'the version-bump step must state that responding to review ' +
        'comments or findings keeps the version integer unchanged');
});

// v8 resubmit lessons, pinned: the upload artifact must be a named file
// proven by sha (dist/ exists in every tree; a pre-commit rebuild nearly
// shipped as "the newest zip"), and re-canonicalizing goldens publishes
// the EGO screenshots + README gallery -- a human must approve those
// pixels before the bless commit lands.
test('release ritual: one proven artifact to upload, goldens need operator approval', () => {
    const skill = read(`${ROOT}/skills/weatherglass-release/SKILL.md`);
    ok(/release worktree/i.test(skill),
        'the upload step must name the canonical artifact location (the ' +
        'release worktree\'s dist/), not a bare relative dist/ path');
    ok(/operator approval/i.test(skill),
        'bless commits (new goldens = new public imagery) must require ' +
        'operator approval inside the skill');
});

// EGO serves one build per declared Shell major. A metadata slot is a
// promise that the exact shipped bytes were certified on that shell, and
// the harness companions must be loadable everywhere the product is.
test('release ritual: every declared shell owes a certification', () => {
    const expected = ['45', '46', '47', '48', '49', '50', '51'];
    const meta = JSON.parse(read(`${ROOT}/metadata.json`));
    eq(JSON.stringify(meta['shell-version']), JSON.stringify(expected),
        'metadata must declare the certified GNOME Shell majors');
    for (const path of ['tools/harness/probe@vijaybala.dev/metadata.json',
                        'tools/menutest@vijaybala.dev/metadata.json']) {
        const harnessMeta = JSON.parse(read(`${ROOT}/${path}`));
        eq(JSON.stringify(harnessMeta['shell-version']), JSON.stringify(expected),
            `${path} must load on every certified shell`);
    }
    const allShells = read(`${ROOT}/tools/certify-all-shells.sh`);
    ok(/shell-version/.test(allShells) && /tools\/certify\.sh/.test(allShells) &&
        /tools\/qa\/run-old-shell\.sh/.test(allShells),
        'the all-shell gate must derive guest certs from metadata around host certify');
    const skill = read(`${ROOT}/skills/weatherglass-release/SKILL.md`);
    ok(/tools\/certify-all-shells\.sh/.test(skill),
        'the release ritual must run the all-shell certification gate');
    const practices = read(`${ROOT}/BEST-PRACTICES.md`);
    ok(/Support widens through metadata only/.test(practices),
        'the support policy must forbid version-branched product code');
});

// Step 0's audit gates live in the skill as runnable commands, not
// intentions: the dead-code sweep is a maintained tool (the hand-grep
// snippet it replaced covered only declaration-form exports and
// shipped a dead const + unused import for multiple releases), and
// the built artifact is diffed against the zip EGO actually serves.
test('release ritual: dead-code sweep and served-artifact diff are commands', () => {
    const skill = read(`${ROOT}/skills/weatherglass-release/SKILL.md`);
    ok(/tools\/dead-code-sweep\.py/.test(skill),
        'step 0 must run the maintained dead-code sweep tool');
    ok(/download-extension\//.test(skill) && /served/i.test(skill),
        'step 2 must diff the built zip against the served artifact');
    ok(/merge-base --is-ancestor/.test(skill),
        'the audit anchor must be ancestor-verified, never the newest tag blindly');
    const sweep = read(`${ROOT}/tools/dead-code-sweep.py`);
    ok(/export/.test(sweep) && /import/.test(sweep),
        'the sweep tool must exist and judge exports and imports');
});

// The README gallery is public imagery: if it hard-codes another branch,
// the homepage keeps showing that branch's goldens after the current
// ones move. Local assets must be branch-relative so the pixels a reader
// sees are the pixels in the tree they are browsing.
test('public gallery assets are branch-local, not pinned to a retired branch', () => {
    const readme = read(`${ROOT}/README.md`);
    const images = [...readme.matchAll(/<img\s+src="([^"]+)"/g)].map(m => m[1]);
    ok(images.length >= 50, `expected the full README gallery, found ${images.length} images`);
    const pinned = images.filter(src => /^https?:\/\//.test(src));
    ok(pinned.length === 0,
        `README gallery images must be branch-relative, pinned: ${pinned.slice(0, 3).join(', ')}`);
    for (const path of ['CONTRIBUTING.md', 'ego-upload-notes.md',
                        'skills/weatherglass-release/SKILL.md']) {
        ok(!/\bmaster\b/.test(read(`${ROOT}/${path}`)),
            `${path} must not route work through the retired master branch`);
    }
});

/* -- shexli findings from the v8 review (resubmit: same version) -------- */

// EGO-X-004: a synchronous read stalls the UI thread -- one user action
// can block the whole shell behind a disk. The consent-entry read moved
// to load_contents_async; shipped code reads asynchronously or not at all.
test('shipped modules stay off the synchronous file-read path', () => {
    silence(scan(/load_contents\s*\(|GLib\.file_get_contents\s*\(/));
});

// EGO-L-001: module scope must not create shell-side resources -- the
// providers live behind providerFor() as classes, instantiated lazily.
test('providers are constructed lazily, not at module scope', () => {
    silence(scan(/new (?:OpenMeteo|MetNorway|NoaaNws)Provider\s*\(/));
});

// EGO reviewer lock: no vfunc_map, vfunc_unmap, or vfunc_destroy on custom
// actor widgets. Actors react to visibility mapping via notify::mapped and
// implement explicit destroy() methods chained up to super.destroy().
test('no lifecycle virtual function overrides (vfunc_map/unmap/destroy)', () => {
    silence(scan(/\bvfunc_(?:map|unmap|destroy)\s*\(/));
});

/* -- enable/disable stay neighbours in the entry point ------------------ */

test('enable() and disable() are adjacent, non-empty, and entry point stays compact', () => {
    const src = sources['extension.js'];
    const enables = [...src.matchAll(/^\s+enable\(\)\s*\{/gm)];
    const disables = [...src.matchAll(/^\s+disable\(\)\s*\{/gm)];
    ok(enables.length === 1 && disables.length === 1,
        `entry point must own exactly one enable()/disable() pair, got ${enables.length}/${disables.length}`);
    const [first, second] = enables[0].index < disables[0].index
        ? [enables[0], disables[0]] : [disables[0], enables[0]];
    const between = src.slice(first.index, second.index).split('\n').slice(2);
    const stranger = between.find(line => /^\s{4}[\w#]+\s*\([^)]*\)\s*\{/.test(line));
    ok(!stranger, `method between enable() and disable(): ${stranger?.trim()}`);

    const enableBody = matchedBrace(src, enables[0].index + enables[0][0].length - 1)
        .split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('//'));
    const disableBody = matchedBrace(src, disables[0].index + disables[0][0].length - 1)
        .split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('//'));
    ok(enableBody.length > 0 && disableBody.length > 0,
        'enable() and disable() must contain real lifecycle code, not empty stubs');

    const clsMatch = src.match(/export default class \w+ extends Extension\s*\{/);
    ok(clsMatch, 'extension.js must export a default Extension subclass');
    const clsLines = matchedBrace(src, clsMatch.index + clsMatch[0].length - 1).split('\n').length;
    ok(clsLines <= 40, `default Extension entry class must stay compact (<= 40 lines), got ${clsLines}`);
});

test('header decouples condition width from city column width', () => {
    const menu = sources['menu.js'];
    const css = read(`${ROOT}/stylesheet.css`);
    ok(/style_class:\s*'aw-header'[\s\S]{0,120}Clutter\.BinLayout/.test(menu),
        'aw-header must use Clutter.BinLayout so the city column cannot squeeze .aw-desc');
    const descRule = css.match(/\.aw-desc\s*\{([^}]*)\}/);
    ok(descRule && /max-width:\s*2\d\dpx/.test(descRule[1]),
        '.aw-desc must declare a 200px+ max-width so long conditions do not truncate early');
});

test('prefs splits Use system theme toggle from sky background style dropdown', () => {
    const prefs = sources['prefs.js'];
    const xml = read(`${ROOT}/schemas/org.gnome.shell.extensions.weatherglass.gschema.xml`);
    ok(prefs.includes("_('Use system theme')") &&
       prefs.includes("_('Animated sky')") &&
       prefs.includes("_('Animated sky with theme tint')") &&
       prefs.includes('styleRow.visible = !themeRow.active'),
       'prefs must expose a Use system theme switch that hides the sky style dropdown when active');
    ok(prefs.includes("_('Show ground scenes')") &&
       prefs.includes("settings.bind('sky-floor', floorRow, 'active'") &&
       prefs.includes('floorRow.visible = !themeRow.active') &&
       prefs.includes("_('Ground scene')") &&
       prefs.includes('floorSceneRow.visible = !themeRow.active && floorRow.active'),
       'prefs must expose Show ground scenes switch and Ground scene selector when enabled');
    ok(/name="sky-floor"\s+type="b"[\s\S]*?<default>false<\/default>/.test(xml),
       'gschema must declare sky-floor boolean defaulting to false');
    ok(/name="sky-floor-scene"\s+type="s"[\s\S]*?<default>'beach'<\/default>/.test(xml),
       'gschema must declare sky-floor-scene string defaulting to beach');
});

test('the hourly-view picker mirrors the schema choices', () => {
    const prefs = read(`${ROOT}/prefs.js`);
    const xml = read(`${ROOT}/schemas/org.gnome.shell.extensions.weatherglass.gschema.xml`);
    const views = [...prefs.matchAll(/const HOURLY_VIEWS = \[([^\]]+)\]/g)][0][1]
        .split(',').map(s => s.trim().replace(/'/g, ''));
    const choices = [...xml.matchAll(/name="hourly-view"[\s\S]*?<choices>([\s\S]*?)<\/choices>/g)][0][1]
        .match(/value="([^"]+)"/g).map(m => m.slice(7, -1));
    eq(JSON.stringify(views), JSON.stringify(['chart', 'gauge-pills', 'rich-pills']),
        'prefs must offer chart, gauge-pills, and rich-pills');
    eq(JSON.stringify(choices), JSON.stringify(views),
        'gschema hourly-view choices must match prefs HOURLY_VIEWS');
    ok(/name="hourly-view"[\s\S]*?<default>'rich-pills'<\/default>/.test(xml),
        'hourly-view must default to rich-pills (All-in-one pills)');
});

test('prefs preview renders card aspect ratio (330x477) and syncs live weather condition', () => {
    const prefs = read(`${ROOT}/prefs.js`);
    ok(prefs.includes('const CARD_W = 330;') &&
       prefs.includes('const CARD_H = 477;') &&
       prefs.includes('const PREVIEW_W = 220;') &&
       prefs.includes('const PREVIEW_H = 318;'),
       'prefs preview must define 330x477 card dimensions and 220x318 (2:3) preview size');
    ok(prefs.includes('skyArea.set_size_request(PREVIEW_W, PREVIEW_H)') &&
       prefs.includes('skyArea.set_halign(Gtk.Align.CENTER)') &&
       prefs.includes('cr.scale(width / CARD_W, height / CARD_H)') &&
       prefs.includes('w: CARD_W, h: CARD_H'),
       'prefs skyArea must center at PREVIEW_W x PREVIEW_H and scale Cairo context from CARD_W x CARD_H');
    ok(prefs.includes('legendIndexFor(previewController.scene, previewController.isNight)') &&
       prefs.includes("windy: scene === 'wind'"),
       'prefs preview must sync sceneRow to live scene/night and only set windy for wind scene');
});

test('panel icon animation and menu animation are decoupled (#107)', () => {
    const ext = sources['extension.js'];
    const anim = sources['animation.js'];
    const menu = sources['menu.js'];
    const prefs = sources['prefs.js'];
    const xml = read(`${ROOT}/schemas/org.gnome.shell.extensions.weatherglass.gschema.xml`);
    ok(/name="animate"\s+type="b"[\s\S]{0,80}<default>true<\/default>/.test(xml),
       'gschema must keep panel animate boolean defaulting to true');
    ok(/name="animate-menu"\s+type="b"[\s\S]{0,80}<default>true<\/default>/.test(xml),
       'gschema must declare animate-menu boolean defaulting to true');
    ok(ext.includes("new WeatherIcon({\n                size: PANEL_ICON_SIZE,\n                animate: this._settings.get_boolean('animate'),") &&
       ext.includes("new ForecastPanel({ animate: this._settings.get_boolean('animate-menu') })"),
       'extension must wire WeatherIcon to animate and ForecastPanel to animate-menu independently');
    silence(scan(/_rebuildPanel/, ['extension.js']));
    ok(/case 'animate':\s*this\._icon\.setAnimate\(this\._settings\.get_boolean\('animate'\)\);\s*break;/.test(ext) &&
       /case 'animate-menu':\s*this\._panel\.setAnimate\(this\._settings\.get_boolean\('animate-menu'\)\);\s*break;/.test(ext),
       'toggling panel or menu animation must update only its own surface in place');
    ok(/setAnimate\(enabled\)\s*\{[\s\S]{0,260}this\.queue_repaint\(\);/.test(anim),
       'WeatherIcon.setAnimate must queue_repaint so disabling animation snaps to staticPose');
    ok(/this\._animate && this\.actor\.mapped[\s\S]{0,60}morphPair/.test(menu),
       'menu._morphTo must skip morph timers while the popup card is unmapped');
    ok(prefs.includes("settings.bind('animate', animRow, 'active'") &&
       prefs.includes("settings.bind('animate-menu', animMenuRow, 'active'"),
       'prefs must expose independent switches for panel icon and menu animations');
});

test('air quality schema keys and AQI_PROVIDER_IDS stay locked', () => {
    const xml = read(`${ROOT}/schemas/org.gnome.shell.extensions.weatherglass.gschema.xml`);
    const aqiKeys = [...xml.matchAll(/<key\s+name="(aqi-[^"]+)"\s+type="([^"]+)">([\s\S]*?)<\/key>/g)]
        .map(m => ({name: m[1], type: m[2], body: m[3]}));
    eq(aqiKeys.length, 2,
        `expected exactly 2 aqi-* schema keys (never store API keys in GSettings), found ${aqiKeys.map(k => k.name).join(', ')}`);

    const providerKey = aqiKeys.find(k => k.name === 'aqi-provider');
    ok(providerKey, 'gschema must declare aqi-provider');
    eq(providerKey.type, 's', 'aqi-provider must be type s');
    const choicesBlock = providerKey.body.match(/<choices>([\s\S]*?)<\/choices>/);
    ok(choicesBlock, 'aqi-provider must declare choices');
    const choices = [...choicesBlock[1].matchAll(/<choice\s+value="([^"]+)"\s*\/>/g)].map(m => m[1]);
    eq(JSON.stringify(choices), JSON.stringify(['none', 'airnow', 'openaq']),
        'aqi-provider choices must match order [none, airnow, openaq]');
    const providerDefault = providerKey.body.match(/<default>([^<]+)<\/default>/);
    ok(providerDefault, 'aqi-provider must declare a default');
    eq(providerDefault[1].trim(), "'none'", 'aqi-provider must default to none');

    const revKey = aqiKeys.find(k => k.name === 'aqi-credentials-rev');
    ok(revKey, 'gschema must declare aqi-credentials-rev');
    eq(revKey.type, 'i', 'aqi-credentials-rev must be type i');
    const revDefault = revKey.body.match(/<default>([^<]+)<\/default>/);
    ok(revDefault, 'aqi-credentials-rev must declare a default');
    eq(revDefault[1].trim(), '0', 'aqi-credentials-rev must default to 0');

    eq(JSON.stringify(AQI_PROVIDER_IDS), JSON.stringify(choices),
        'AQI_PROVIDER_IDS in aqi.js must mirror gschema aqi-provider choices');

    // verify the tracked compiled schema agrees with the XML
    const source = Gio.SettingsSchemaSource.new_from_directory(`${ROOT}/schemas`, null, false);
    const compiled = source.lookup('org.gnome.shell.extensions.weatherglass', false);
    ok(compiled, 'gschemas.compiled must provide org.gnome.shell.extensions.weatherglass');
    const compiledAqi = compiled.list_keys().filter(k => k.startsWith('aqi-')).sort();
    eq(JSON.stringify(compiledAqi), JSON.stringify(['aqi-credentials-rev', 'aqi-provider']),
        'gschemas.compiled must match the two aqi-* keys');
    const cProvider = compiled.get_key('aqi-provider');
    eq(cProvider.get_value_type().dup_string(), 's');
    eq(cProvider.get_default_value().unpack(), 'none');
    const [rangeKind, rangeVal] = cProvider.get_range().deepUnpack();
    eq(rangeKind, 'enum');
    eq(JSON.stringify(rangeVal.deepUnpack()), JSON.stringify(AQI_PROVIDER_IDS));
    const cRev = compiled.get_key('aqi-credentials-rev');
    eq(cRev.get_value_type().dup_string(), 'i');
    eq(cRev.get_default_value().unpack(), 0);
});

const stripComments = src => src.replace(
    /(['"`])(?:\\.|(?!\1)[^\\\n])*\1|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (m, quote) => (quote ? m : ''),
);

test('every shipped top-level module is registered in package.sh, install.sh and qa/run.sh', () => {
    const pkg = read(`${ROOT}/tools/package.sh`);
    const cpMatch = pkg.match(/^cp metadata\.json[\s\S]*?"dist\/\$UUID\/"/m);
    ok(cpMatch, 'tools/package.sh must contain the dist cp command');
    const pkgCp = new Set(cpMatch[0].match(/[\w-]+\.js/g) ?? []);

    const zipMatch = pkg.match(/zip -qr "\.\.\/\$UUID\.zip"[\s\S]*?locale\)/);
    ok(zipMatch, 'tools/package.sh must contain the zip command');
    const pkgZip = new Set(zipMatch[0].match(/[\w-]+\.js/g) ?? []);

    const install = read(`${ROOT}/install.sh`);
    const instMatch = install.match(/for f in metadata\.json[\s\S]*?;\s*do/);
    ok(instMatch, 'install.sh must contain the cp fallback loop');
    const instList = new Set(instMatch[0].match(/[\w-]+\.js/g) ?? []);

    const qaRun = read(`${ROOT}/tools/qa/run.sh`);
    const ourJsMatch = qaRun.match(/^OURJS='([^']+)'/m);
    ok(ourJsMatch, 'tools/qa/run.sh must declare OURJS');
    const ourJsParts = new Set(ourJsMatch[1].split('|'));

    for (const name of shipped) {
        ok(pkgCp.has(name), `tools/package.sh cp list is missing ${name}`);
        ok(pkgZip.has(name), `tools/package.sh zip list is missing ${name}`);
        ok(instList.has(name), `install.sh cp fallback list is missing ${name}`);
        const escaped = `/${name.replace(/\./g, '\\.')}`;
        ok(ourJsParts.has(escaped), `tools/qa/run.sh OURJS pattern is missing ${escaped}`);
    }
});

test('every shell-free module is smoke-imported by tools/imports-check.mjs', () => {
    const shellImportRe = /(?:from\s+|import\s*\(\s*)['"](?:resource:\/\/\/|gi:\/\/(?:St|Clutter|Gtk|Adw|Shell)\b)/;
    const shellFree = shipped.filter(name => !shellImportRe.test(stripComments(sources[name])));
    ok(shellFree.length >= 11, `expected at least 11 shell-free modules, found ${shellFree.join(', ')}`);

    const importsCheck = read(`${ROOT}/tools/imports-check.mjs`);
    const listMatch = importsCheck.match(/for\s*\(\s*const\s+\w+\s+of\s*\[([\s\S]*?)\]\s*\)/);
    ok(listMatch, 'tools/imports-check.mjs must list modules in a for-of array');
    const checked = new Set([...listMatch[1].matchAll(/'([^']+)'/g)].map(m => m[1]));

    for (const name of shellFree) {
        const stem = name.replace(/\.js$/, '');
        ok(checked.has(stem), `tools/imports-check.mjs is missing shell-free module '${stem}'`);
    }
});

test('transitive relative imports of menu.js appear in shell-golden.sh and film.sh', () => {
    const relImportRe = /(?:from\s+|import\s*\(\s*)['"]\.\/([^'"]+\.js)['"]/g;
    const menuGraph = new Set(['menu.js']);
    const queue = ['menu.js'];
    while (queue.length > 0) {
        const cur = queue.shift();
        const clean = stripComments(sources[cur]);
        for (const match of clean.matchAll(relImportRe)) {
            const dep = match[1];
            ok(sources[dep] !== undefined, `${cur} imports unknown module ./${dep}`);
            if (!menuGraph.has(dep)) {
                menuGraph.add(dep);
                queue.push(dep);
            }
        }
    }

    for (const script of ['tools/shell-golden.sh', 'tools/film.sh']) {
        const text = read(`${ROOT}/${script}`);
        const loopMatch = text.match(/for m in ([\s\S]*?);\s*do/);
        ok(loopMatch, `${script} must contain the probe module copy loop`);
        const copied = new Set(loopMatch[1].match(/[\w-]+\.js/g) ?? []);
        for (const dep of menuGraph)
            ok(copied.has(dep), `${script} probe copy loop is missing transitive menu.js import ${dep}`);
        for (const pre of ['aqi.js', 'aqi-view.js'])
            ok(copied.has(pre), `${script} probe copy loop must include ${pre}`);
    }
});

test('i18n-build.sh extracts TRANSLATORS comments and POTFILES lists AQI modules', () => {
    const build = read(`${ROOT}/tools/i18n-build.sh`);
    const xgettextMatch = build.match(/xgettext[\s\S]*?-o "\$POT"/);
    ok(xgettextMatch && xgettextMatch[0].includes('--add-comments=TRANSLATORS'),
        'tools/i18n-build.sh xgettext invocation must include --add-comments=TRANSLATORS');
    const potfiles = read(`${ROOT}/po/POTFILES`)
        .split('\n').map(l => l.trim()).filter(Boolean);
    ok(potfiles.includes('aqi.js'), 'po/POTFILES must include aqi.js');
    ok(potfiles.includes('aqi-view.js'), 'po/POTFILES must include aqi-view.js');
});

report('guide');
