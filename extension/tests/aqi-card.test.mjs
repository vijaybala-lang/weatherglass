/* tests/aqi-card.test.mjs -- source locks for the unified advisory stack,
 * dense dark glass recipe, WarningIcon dense palette, and single-open
 * accordion (DEC-7, design-doc.md §4.5, design-spec.md §3.4–3.6).
 */
import { file, test, eq, ok, report } from './harness.mjs';
import Gio from 'gi://Gio';
import { AQI_STALE_MS, AQI_MAX_AGE_MS, parseAirNow } from '../aqi.js';
import { AQI_ATTRIB_MAX_CHARS, AqiPanelState, aqiCollapsedModel, aqiDrawerModel } from '../aqi-view.js';
import { PINNED_NOW_MS, LOCATIONS, AN_SEA_2P } from './aqi-fixtures.mjs';

file('aqi-card');

const ROOT = Gio.File.new_for_uri(import.meta.url)
    .get_parent().get_parent().get_path();

const read = rel => {
    const path = `${ROOT}/${rel}`;
    const [success, bytes] = Gio.File.new_for_path(path).load_contents(null);
    ok(success, `unreadable: ${path}`);
    return new TextDecoder().decode(bytes);
};

const cssRaw = read('stylesheet.css');
const menuSrc = read('menu.js');
const animSrc = read('animation.js');
const extSrc = read('extension.js');
const aqiSrc = read('aqi.js');
const aqiViewSrc = read('aqi-view.js');
const cardModeSrc = read('tools/harness/probe@vijaybala.dev/card-mode.js');

const stripCssComments = src => src.replace(/\/\*[\s\S]*?\*\//g, '');

// Parse top-level CSS rules into [{ selectors: string[], body: string }].
function parseCssRules(src) {
    const clean = stripCssComments(src);
    const rules = [];
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m;
    while ((m = re.exec(clean))) {
        const selectors = m[1].split(',').map(s => s.trim().replace(/\s+/g, ' ')).filter(Boolean);
        rules.push({ selectors, body: m[2].trim() });
    }
    return rules;
}

const cssRules = parseCssRules(cssRaw);

const ruleMatching = (selector, propRe) => cssRules.some(
    r => r.selectors.includes(selector) && propRe.test(r.body));

const normRgba = lit => {
    const m = lit.match(/rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)/);
    ok(m, `invalid rgba literal: ${lit}`);
    return `rgba(${Number(m[1])},${Number(m[2])},${Number(m[3])},${Number(m[4])})`;
};

const extractMethod = (src, name) => {
    const start = src.indexOf(`    ${name}(`);
    ok(start !== -1, `method ${name} not found`);
    const open = src.indexOf('{', start);
    ok(open !== -1, `opening brace for ${name} not found`);
    let depth = 0;
    for (let i = open; i < src.length; i++) {
        if (src[i] === '{')
            depth++;
        else if (src[i] === '}' && --depth === 0)
            return src.slice(start, i + 1);
    }
    throw new Error(`unbalanced braces in ${name}`);
};

test('dense advisory slab literals and .85 tier are present; old literals are gone', () => {
    ok(ruleMatching('.aw-adv-s1', /background-color:\s*rgba\(92,\s*70,\s*12,\s*0\.88\)/),
        '.aw-adv-s1 must use rgba(92, 70, 12, 0.88)');
    ok(ruleMatching('.aw-adv-s2', /background-color:\s*rgba\(110,\s*54,\s*14,\s*0\.88\)/),
        '.aw-adv-s2 must use rgba(110, 54, 14, 0.88)');
    ok(ruleMatching('.aw-adv-s3', /background-color:\s*rgba\(112,\s*32,\s*38,\s*0\.88\)/),
        '.aw-adv-s3 must use rgba(112, 32, 38, 0.88)');
    ok(ruleMatching('.aw-adv-s0', /background-color:\s*rgba\(16,\s*20,\s*28,\s*0\.86\)/),
        '.aw-adv-s0 must use rgba(16, 20, 28, 0.86)');

    ok(ruleMatching('.aw-adv-s2 .aw-adv-icon', /color:\s*#ffab66\b/i),
        '.aw-adv-s2 .aw-adv-icon doc colour must be #ffab66');
    ok(ruleMatching('.aw-adv-s3 .aw-adv-icon', /color:\s*#ff9da1\b/i),
        '.aw-adv-s3 .aw-adv-icon doc colour must be #ff9da1');

    for (const sel of ['.aw-adv-when', '.aw-adv-arrow', '.aw-adv-meta'])
        ok(ruleMatching(sel, /color:\s*rgba\(244,\s*247,\s*250,\s*0\.85\)/),
            `${sel} must use rgba(244, 247, 250, 0.85)`);
    ok(ruleMatching('.aw-adv-link', /color:\s*#f4f7fa\b/i),
        '.aw-adv-link must use #f4f7fa');

    const retiredLiterals = [
        'rgba(122, 96, 22, 0.55)',
        'rgba(122, 63, 18, 0.58)',
        'rgba(116, 36, 40, 0.60)',
        'rgba(16, 20, 28, 0.52)',
        'rgba(244, 247, 250, 0.72)',
        'rgba(244, 247, 250, 0.55)',
        'rgba(244, 247, 250, 0.88)',
    ];
    for (const oldLit of retiredLiterals)
        ok(!cssRaw.includes(oldLit), `retired advisory literal must not remain in stylesheet.css: ${oldLit}`);
});

test('unified stack spacing, light-card emboss pin, flat override, and focus rings', () => {
    ok(ruleMatching('.aw-adv-list', /spacing:\s*6px/),
        '.aw-adv-list must declare spacing: 6px');
    ok(ruleMatching('.aw-alerts-more', /padding:\s*0\s+2px/),
        '.aw-alerts-more must declare padding: 0 2px');
    ok(ruleMatching('.aw-light .aw-adv', /text-shadow:\s*0\s+1px\s+4px\s+rgba\(0,\s*0,\s*10,\s*0\.65\)/),
        '.aw-light .aw-adv must pin the dark emboss shadow');
    ok(ruleMatching('.aw-content.aw-flat .aw-adv', /text-shadow:\s*none/),
        '.aw-content.aw-flat .aw-adv must restore text-shadow: none');

    const focusRe = /box-shadow:\s*inset\s+0\s+0\s+0\s+2px\s+#99c1f1\b/i;
    for (const sel of [
        '.aw-adv-head:focus',
        '.aw-adv-link:focus',
        '.aw-theme .aw-adv-head:focus',
        '.aw-theme .aw-adv-link:focus',
    ])
        ok(ruleMatching(sel, focusRe), `${sel} must use inset 0 0 0 2px #99c1f1`);

    ok(!ruleMatching('.aw-alerts-more:focus', focusRe) &&
       !ruleMatching('.aw-theme .aw-alerts-more:focus', focusRe),
        '.aw-alerts-more must not take the #99c1f1 slab focus ring');
});

test('the seven design-parity tokens remain verbatim in stylesheet.css', () => {
    const have = new Set(
        [...cssRaw.matchAll(/rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*[\d.]+\s*\)/g)]
            .map(m => normRgba(m[0])));
    const parityTokens = [
        'rgba(16, 20, 28, 0.28)',
        'rgba(16, 20, 28, 0.45)',
        'rgba(255, 255, 255, 0.18)',
        'rgba(16, 24, 35, 0.66)',
        'rgba(255, 255, 255, 0.62)',
        'rgba(255, 255, 255, 0.85)',
        'rgba(255, 255, 255, 0.95)',
    ];
    for (const tok of parityTokens)
        ok(have.has(normRgba(tok)), `stylesheet.css lost parity-gated token ${tok}`);
});

test('menu.js uses unified stack container and single-open accordion', () => {
    ok(!menuSrc.includes('_expandedAlerts'),
        '_expandedAlerts must no longer appear in menu.js');
    ok(menuSrc.includes('_expandedKey'),
        '_expandedKey must be used in menu.js');

    const buildMain = extractMethod(menuSrc, '_buildMain');
    ok(buildMain.includes("this._advList = column('aw-adv-list')"),
        '_buildMain must create this._advList = column(\'aw-adv-list\')');
    const addAdvIdx = buildMain.indexOf('this._alertsBox.add_child(this._advList)');
    const addMoreIdx = buildMain.indexOf('this._alertsBox.add_child(this._alertsMore)');
    ok(addAdvIdx !== -1 && addMoreIdx !== -1 && addAdvIdx < addMoreIdx,
        '_alertsBox must contain _advList followed by _alertsMore');
    ok(!buildMain.includes('main.add_child(this._alertsMore)'),
        '_alertsMore must be added to _alertsBox, not main');
    const moreHandler = buildMain.match(/this\._alertsMore\.connect\('clicked',\s*\(\)\s*=>\s*\{([\s\S]*?)\}\);/);
    ok(moreHandler && !moreHandler[1].includes('_expandedKey'),
        '+N more click handler must not alter _expandedKey');

    const buildAlerts = extractMethod(menuSrc, '_buildAlerts');
    ok(buildAlerts.includes('this._advList.destroy_all_children()') &&
       !buildAlerts.includes('this._alertsBox.destroy_all_children()'),
        '_buildAlerts must clear _advList only, preserving siblings in _alertsBox');
    ok(buildAlerts.includes('this._advList.add_child(box)'),
        '_buildAlerts must fill _advList');
    ok(/this\._expandedKey\s*!==\s*'aqi'/.test(buildAlerts),
        '_buildAlerts must preserve _expandedKey when it is aqi');
    ok(/this\._alertRows\.push\(\{\s*actor:\s*box,\s*head,\s*body,\s*arrow,\s*alert\s*\}\)/.test(buildAlerts),
        '_alertRows entries must store { actor, head, body, arrow, alert }');
    ok(buildAlerts.includes('this._toggleExpanded(alert.id)'),
        'advisory head click must route through _toggleExpanded(alert.id)');

    const toggle = extractMethod(menuSrc, '_toggleExpanded');
    const repaint = extractMethod(menuSrc, '_repaintAlerts');
    ok(toggle.includes('this._applyExpanded()') &&
       toggle.includes('this._repaintAlerts()') &&
       repaint.includes('this._skyArea.queue_repaint()') &&
       repaint.includes('this._chart.queue_repaint()') &&
       repaint.includes('this._applyTileInk()'),
        '_toggleExpanded must apply state and queue the repaint triple via _repaintAlerts');

    const apply = extractMethod(menuSrc, '_applyExpanded');
    ok(apply.includes('this._expandedKey === alert.id') &&
       apply.includes('body.visible =') &&
       apply.includes('arrow.icon_name ='),
        '_applyExpanded must update body visibility and arrow icon across _alertRows');

    const syncAlerts = extractMethod(menuSrc, '_syncAlerts');
    ok(syncAlerts.includes('this._advList.visible = shown > 0'),
        '_syncAlerts must set _advList.visible');
});

test('dense WarningIcon palette is wired in menu._buildAlerts and never in extension.js', () => {
    ok(animSrc.includes('WARNING_LEVEL_RGB_DENSE'),
        'animation.js must define WARNING_LEVEL_RGB_DENSE');
    for (const triple of [
        '0.788, 0.824, 0.867',
        '0.961, 0.773, 0.259',
        '1.000, 0.671, 0.400',
        '1.000, 0.616, 0.631',
    ])
        ok(animSrc.includes(triple), `WARNING_LEVEL_RGB_DENSE missing float triple [${triple}]`);
    ok(animSrc.includes('0.941, 0.498, 0.180') && animSrc.includes('1.000, 0.420, 0.447'),
        'default WARNING_LEVEL_RGB orange/red values must remain unchanged');
    ok(/palette\s*=\s*'default'/.test(animSrc) &&
       /this\._palette\s*===\s*'dense'\s*\?\s*WARNING_LEVEL_RGB_DENSE\s*:\s*WARNING_LEVEL_RGB/.test(animSrc),
        'WarningIcon must default to default palette and switch on dense in vfunc_repaint');

    const buildAlerts = extractMethod(menuSrc, '_buildAlerts');
    ok(/new WarningIcon\(\{[\s\S]*?palette:\s*'dense'/.test(buildAlerts),
        '_buildAlerts must pass palette: \'dense\' to WarningIcon');
    ok(!extSrc.includes('palette'),
        'extension.js must not reference palette (top-bar indicator keeps default hues)');
});

test('card-mode probe verifies multi-advisory single-open accordion', () => {
    ok(/if\s*\(panel\._alertRows\.length\s*>=\s*2\)\s*\{[\s\S]{0,600}second\.head\.emit[\s\S]{0,200}body\.visible\s*\|\|\s*!secondBody\.visible/.test(cardModeSrc),
        'card-mode.js must assert that opening a second advisory closes the first');
});

test('AQI slab literal, six contrast-tuned fills, .62 rings, emboss pin, and focus rules', () => {
    ok(ruleMatching('.aw-aqi-slab', /background-color:\s*rgba\(16,\s*20,\s*28,\s*0\.74\)/),
        '.aw-aqi-slab must use neutral dark-glass rgba(16, 20, 28, 0.74)');
    ok(ruleMatching('.aw-aqi-slab', /color:\s*#f4f7fa\b/i),
        '.aw-aqi-slab must use primary ink #f4f7fa');

    const fills = [
        ['.aw-aqi-f1', '#5ccf86', '#101823'],
        ['.aw-aqi-f2', '#f2d33a', '#101823'],
        ['.aw-aqi-f3', '#ff9a3d', '#101823'],
        ['.aw-aqi-f4', '#ff6b72', '#101823'],
        ['.aw-aqi-f5', '#8e44ad', '#ffffff'],
        ['.aw-aqi-f6', '#7e1a36', '#ffffff'],
    ];
    for (const [sel, bg, fg] of fills) {
        ok(ruleMatching(sel, new RegExp(`background-color:\\s*${bg}\\b`, 'i')),
            `${sel} background-color must be ${bg}`);
        ok(ruleMatching(sel, new RegExp(`color:\\s*${fg}\\b`, 'i')),
            `${sel} color must be ${fg}`);
    }

    const ringRe = /border:\s*1px\s+solid\s+rgba\(255,\s*255,\s*255,\s*0\.62\)/;
    for (const sel of ['.aw-aqi-badge', '.aw-aqi-pill', '.aw-aqi-seg'])
        ok(ruleMatching(sel, ringRe),
            `${sel} must carry the mandatory 1px rgba(255, 255, 255, 0.62) ring`);

    ok(ruleMatching('.aw-light .aw-aqi-slab', /text-shadow:\s*0\s+1px\s+4px\s+rgba\(0,\s*0,\s*10,\s*0\.65\)/),
        '.aw-light .aw-aqi-slab must pin the dark emboss shadow');
    ok(ruleMatching('.aw-content.aw-flat .aw-aqi-slab', /text-shadow:\s*none/),
        '.aw-content.aw-flat .aw-aqi-slab must restore text-shadow: none');

    const focusRe = /box-shadow:\s*inset\s+0\s+0\s+0\s+2px\s+#99c1f1\b/i;
    for (const sel of ['.aw-aqi-head:focus', '.aw-theme .aw-aqi-head:focus'])
        ok(ruleMatching(sel, focusRe), `${sel} must use inset 0 0 0 2px #99c1f1`);
});

test('VIS-05: slab head :focus rules paint inset focus ring in St without altering unfocused heads or .aw-adv-link', () => {
    for (const sel of ['.aw-adv-head', '.aw-aqi-head']) {
        ok(ruleMatching(sel, /border-radius:\s*12px\b/),
            `${sel} must declare border-radius: 12px so focus ring corners match the 12px slab`);
        ok(!ruleMatching(sel, /background-color:/),
            `unfocused ${sel} must keep no background-color so unfocused cards stay pixel-identical`);
    }

    const paintTriggerRe = /background-color:\s*rgba\(\s*0,\s*0,\s*0,\s*0\.01\s*\)/;
    for (const sel of ['.aw-adv-head:focus', '.aw-aqi-head:focus'])
        ok(ruleMatching(sel, paintTriggerRe),
            `${sel} must set non-zero alpha background-color so St paints the inset box-shadow`);

    ok(!ruleMatching('.aw-adv-link:focus', paintTriggerRe),
        '.aw-adv-link:focus must not overwrite its own background-color plate with 0.01');
    ok(ruleMatching('.aw-adv-link', /background-color:\s*rgba\(\s*255,\s*255,\s*255,\s*0\.10\s*\)/),
        '.aw-adv-link must keep its rgba(255, 255, 255, 0.10) plate');
});

test('stylesheet.css forbids removed v3 AQI selectors and CSS variables', () => {
    const cssClean = stripCssComments(cssRaw);
    ok(!/\.aw-aqi-c\d\b/.test(cssClean),
        'stylesheet.css must not define category slab tint classes (.aw-aqi-c1..c6)');
    ok(!cssClean.includes('aw-aqi-link'),
        'stylesheet.css must not define .aw-aqi-link (reuse .aw-adv-link)');
    ok(!cssClean.includes('aw-aqi-inset'),
        'stylesheet.css must not define removed .aw-aqi-inset');
    ok(!cssClean.includes('var('),
        'stylesheet.css must use literal tokens only, never var()');

    const lightAqiRules = cssRules
        .flatMap(r => r.selectors)
        .filter(sel => /\.aw-light\b[\s\S]*\.aw-aqi-/.test(sel));
    ok(lightAqiRules.every(sel => sel === '.aw-light .aw-aqi-slab'),
        `unexpected light-mode AQI selector(s): ${lightAqiRules.join(', ')}`);
});

test('menu.js AQI panel API, visibility gating, FlowLayout, and zero duplicated copy-spec msgids', () => {
    ok(/import\s*\{[^}]*aqiCollapsedModel[^}]*aqiDrawerModel[^}]*\}\s*from\s*['"]\.\/aqi-view\.js['"]/.test(menuSrc),
        'menu.js must import aqiCollapsedModel and aqiDrawerModel from ./aqi-view.js');

    for (const method of ['setAqi', 'flushAqi', 'clearAqi'])
        ok(extractMethod(menuSrc, method).length > 0, `menu.js must define ${method}()`);

    const buildMain = extractMethod(menuSrc, '_buildMain');
    const addMoreIdx = buildMain.indexOf('this._alertsBox.add_child(this._alertsMore)');
    const addAqiIdx = buildMain.indexOf('this._alertsBox.add_child(this._aqiBox)');
    ok(addMoreIdx !== -1 && addAqiIdx !== -1 && addMoreIdx < addAqiIdx,
        '_buildMain must append _aqiBox last in _alertsBox after _alertsMore');
    ok(buildMain.includes("this._toggleExpanded('aqi')"),
        '_aqiHead must wire clicked to _toggleExpanded(\'aqi\')');

    const apply = extractMethod(menuSrc, '_applyExpanded');
    ok(apply.includes("this._expandedKey === 'aqi'") &&
       apply.includes('this._aqiBody.visible =') &&
       apply.includes('this._aqiArrow.icon_name =') &&
       apply.includes('this._aqiHead.set_accessible_name('),
        '_applyExpanded must update _aqiBody, _aqiArrow, and _aqiHead accessible name');

    const syncAlerts = extractMethod(menuSrc, '_syncAlerts');
    ok(/const\s+aqiVisible\s*=\s*this\._aqi\s*!==\s*null\s*&&\s*this\._day\s*===\s*0\s*;/.test(syncAlerts),
        '_syncAlerts must gate aqiVisible with this._aqi !== null && this._day === 0');
    ok(/this\._alertsBox\.visible\s*=\s*shown\s*>\s*0\s*\|\|\s*aqiVisible\s*;/.test(syncAlerts),
        '_syncAlerts must set this._alertsBox.visible = shown > 0 || aqiVisible');

    ok(extractMethod(menuSrc, 'render').includes('this._syncAqi()'),
        'render() must call _syncAqi()');
    ok(extractMethod(menuSrc, 'setHourFormat').includes('this._syncAqi()'),
        'setHourFormat() must call _syncAqi()');

    ok(menuSrc.includes('Clutter.FlowLayout'),
        'menu.js must use Clutter.FlowLayout for chips and meta flow rows');

    const syncAqi = extractMethod(menuSrc, '_syncAqi');
    ok(!syncAqi.includes('WarningIcon'),
        'AQI row must never contain a WarningIcon');
    ok(!/aw-aqi-c\d/.test(menuSrc),
        'menu.js must never apply a category class aw-aqi-c{n} to the AQI slab');
    ok(/attribLbl\.clutter_text\.line_wrap_mode\s*=\s*Pango\.WrapMode\.WORD_CHAR/.test(syncAqi),
        'DEC-10: attribLbl must use Pango.WrapMode.WORD_CHAR so unbroken hostile tokens wrap inside 330px');

    // Collect every N_(...) literal from aqi.js and aqi-view.js (the 73 copy-spec msgids).
    const parseN = src => {
        const out = new Set();
        const re = /\bN_\(\s*((?:(?:'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")\s*(?:\+\s*)?)+)\)/g;
        let m;
        while ((m = re.exec(src))) {
            const parts = [...m[1].matchAll(/'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"/g)];
            const val = parts.map(p => (p[1] !== undefined ? p[1] : p[2])
                .replace(/\\'/g, "'").replace(/\\"/g, '"').replace(/\\\\/g, '\\')).join('');
            out.add(val);
        }
        return out;
    };
    const copySpecMsgids = new Set([...parseN(aqiSrc), ...parseN(aqiViewSrc)]);
    ok(copySpecMsgids.size === 73, `expected 73 copy-spec msgids from aqi.js + aqi-view.js, got ${copySpecMsgids.size}`);

    const menuMsgRe = /(?<![A-Za-z0-9_])_\(\s*(['"])((?:\\.|(?!\1)[^\\\n])*)\1\s*\)/g;
    const dupes = [];
    let mm;
    while ((mm = menuMsgRe.exec(menuSrc))) {
        const lit = mm[2].replace(/\\'/g, "'").replace(/\\"/g, '"').replace(/\\\\/g, '\\');
        if (copySpecMsgids.has(lit))
            dupes.push(lit);
    }
    ok(dupes.length === 0,
        `menu.js must not duplicate copy-spec msgids via _(...): ${dupes.join(', ')}`);
});

test('card-mode probe defines all six AQI fixtures, setAqi wiring, containment, and steps.aqi', () => {
    const requiredSlugs = [
        'aqi-c3-airnow-stack-s2',
        'aqi-c4-openaq-solid-light-expanded',
        'aqi-c6-beyond-500',
        'aqi-accordion-adv-to-aqi',
        'aqi-rtl-ar',
        'aqi-de-usg-wrap',
    ];
    for (const slug of requiredSlugs)
        ok(cardModeSrc.includes(`'${slug}'`), `card-mode.js missing fixture '${slug}'`);
    ok(cardModeSrc.includes('panel.setAqi(fx.aqi)'),
        'card-mode.js must call panel.setAqi(fx.aqi) after render');
    ok(cardModeSrc.includes('units: fx.units'),
        'card-mode.js buildState must honour fx.units');
    ok(cardModeSrc.includes('steps.aqi ='),
        'card-mode.js must record steps.aqi for AQI fixtures');
    ok(cardModeSrc.includes('is_ellipsized()'),
        'card-mode.js must inspect layout.is_ellipsized() for AQI labels');
});

/* -- Runtime behavioral tests on AqiPanelState (B-1, B-3, defer/flush) -- */

test('menu.js delegates panel AQI expiry and location invalidation to AqiPanelState', () => {
    ok(/import\s*\{[^}]*\bAqiPanelState\b[^}]*\}\s*from\s*['"]\.\/aqi-view\.js['"]/.test(menuSrc),
        'menu.js must import AqiPanelState from ./aqi-view.js');
    ok(extractMethod(menuSrc, 'render').includes('this._aqiState.setLocation('),
        'ForecastPanel.render() must call this._aqiState.setLocation(...)');
    ok(extractMethod(menuSrc, '_syncAqi').includes('this._aqiState.syncFreshness('),
        'ForecastPanel._syncAqi() must call this._aqiState.syncFreshness(...)');
    ok(extractMethod(menuSrc, '_applyExpanded').includes('this._aqiState.syncFreshness('),
        'ForecastPanel._applyExpanded() must call this._aqiState.syncFreshness(...)');
});

test('runtime B-1: AqiPanelState expires readings at and past 24 h on flushAqi() and syncFreshness()', () => {
    const id = s => s;
    const base = parseAirNow(AN_SEA_2P, { nowMs: PINNED_NOW_MS, longitude: LOCATIONS.seattle.lon });
    const t0 = base.observedEpochMs;
    let nowMs = t0 + AQI_MAX_AGE_MS - 10 * 60 * 1000; // 23 h 50 m old
    const panel = new AqiPanelState({ now: () => nowMs });

    panel.setLocation(LOCATIONS.seattle.lat, LOCATIONS.seattle.lon);
    eq(panel.setAqi(base), true);
    const freshAt23h50 = panel.syncFreshness();
    ok(freshAt23h50 !== null && freshAt23h50.isStale === true);
    const collapsed23 = aqiCollapsedModel(freshAt23h50, { nowMs, expanded: false, timeText: '1:00 PM' }, id);
    const drawer23 = aqiDrawerModel(freshAt23h50, { units: 'metric', nowMs, timeText: '1:00 PM' }, id);
    eq(collapsed23.ageText, '23 h ago');
    eq(drawer23.staleText, '23 h ago');
    ok(collapsed23.accessibleName.includes('Observed at 1:00 PM'));

    // Expand AQI drawer, then cross exact 24 h boundary without calling setAqi(null).
    panel.toggleExpanded('aqi');
    eq(panel.expandedKey, 'aqi');
    nowMs = t0 + AQI_MAX_AGE_MS; // exact 24 h 00 m
    eq(panel.flushAqi(), null, 'flushAqi() at exact 24 h must expire reading: ');
    eq(panel.aqi, null);
    eq(panel.expandedKey, null, 'expired reading must drop aqi from expandedKey: ');

    // Same expiry inside syncFreshness() (menu open / _applyExpanded path) past 24 h,
    // while keeping an expanded advisory untouched.
    nowMs = t0 + AQI_MAX_AGE_MS - 5 * 60 * 1000; // 23 h 55 m
    panel.setAqi({ ...base });
    panel.toggleExpanded('adv-heat-1');
    eq(panel.expandedKey, 'adv-heat-1');
    nowMs = t0 + AQI_MAX_AGE_MS + 5 * 60 * 1000; // 24 h 05 m
    eq(panel.syncFreshness(), null);
    eq(panel.aqi, null);
    eq(panel.expandedKey, 'adv-heat-1', 'expiring AQI must not close an open advisory: ');

    // Already-expired reading passed to setAqi() is immediately rejected.
    eq(panel.setAqi({ ...base }, { defer: true }), true);
    eq(panel.aqi, null);
    eq(panel.pending, null);

    // Parked reading that crosses 24 h before flushAqi() expires immediately on flush.
    nowMs = t0 + AQI_MAX_AGE_MS - 5 * 60 * 1000;
    eq(panel.setAqi({ ...base }, { defer: true }), false);
    ok(panel.pending !== null && panel.aqi === null);
    nowMs = t0 + AQI_MAX_AGE_MS + 1000;
    eq(panel.flushAqi(), null);
    eq(panel.aqi, null);
    eq(panel.pending, null);
});

test('runtime B-3: coordinate bucket change clears active and parked AQI and prevents open-menu deferral bleed', () => {
    const base = parseAirNow(AN_SEA_2P, { nowMs: PINNED_NOW_MS, longitude: LOCATIONS.seattle.lon });
    const panel = new AqiPanelState({ now: () => PINNED_NOW_MS });

    // Initial render for San Francisco + AQI 42 expanded.
    eq(panel.setLocation(37.7749, -122.4194), false);
    eq(panel.setAqi(base), true);
    panel.toggleExpanded('aqi');
    eq(panel.aqi.aqi, 42);
    eq(panel.expandedKey, 'aqi');

    // Same-bucket jitter keeps AQI and open drawer intact.
    eq(panel.setLocation(37.77494, -122.41944), false);
    eq(panel.aqi.aqi, 42);
    eq(panel.expandedKey, 'aqi');

    // Switch city to Tokyo: immediately clears SF AQI and collapses 'aqi'.
    eq(panel.setLocation(35.6762, 139.6503), true);
    eq(panel.aqi, null, 'new city must clear previous city AQI immediately: ');
    eq(panel.pending, null);
    eq(panel.expandedKey, null, 'new city must collapse expanded AQI drawer: ');

    // Open menu receives Tokyo no-coverage (aqi: null, defer: true): must NOT defer removal.
    eq(panel.setAqi(null, { defer: true }), true);
    eq(panel.aqi, null);
    eq(panel.pending, null);

    // Parked appear for Tokyo is discarded if user switches to Berlin before flushAqi().
    eq(panel.setAqi(base, { defer: true }), false);
    ok(panel.pending !== null);
    eq(panel.setLocation(LOCATIONS.berlin.lat, LOCATIONS.berlin.lon), true);
    eq(panel.pending, null, 'new city must clear parked AQI from previous city: ');
    eq(panel.flushAqi(), null);
    eq(panel.aqi, null);
});

test('runtime panel flows: deferred appear/disappear, in-place update, flushAqi, clearAqi, and accordion', () => {
    const r1 = parseAirNow(AN_SEA_2P, { nowMs: PINNED_NOW_MS, longitude: LOCATIONS.seattle.lon });
    const r2 = { ...r1, aqi: 88, categoryIndex: 2, categoryLabel: 'Moderate' };
    const panel = new AqiPanelState({ now: () => PINNED_NOW_MS });

    // Appear deferred while menu is open.
    eq(panel.setAqi(r1, { defer: true }), false);
    eq(panel.aqi, null);
    ok(panel.pending !== null && panel.pending.aqi === r1);

    // flushAqi reveals row collapsed.
    const flushed = panel.flushAqi();
    ok(flushed !== null && flushed.aqi === 42);
    eq(panel.aqi, r1);
    eq(panel.pending, null);
    eq(panel.expandedKey, null);

    // Accordion: open advisory -> open AQI closes advisory -> second click closes AQI.
    eq(panel.toggleExpanded('adv-1'), 'adv-1');
    eq(panel.toggleExpanded('aqi'), 'aqi');
    eq(panel.expandedKey, 'aqi');

    // In-place update while already visible is NEVER deferred and keeps drawer open.
    eq(panel.setAqi(r2, { defer: true }), true);
    eq(panel.aqi, r2);
    eq(panel.pending, null);
    eq(panel.expandedKey, 'aqi');

    // Disappear deferred while menu is open.
    eq(panel.setAqi(null, { defer: true }), false);
    eq(panel.aqi, r2);
    ok(panel.pending !== null && panel.pending.aqi === null);

    // flushAqi removes row and clears expandedKey.
    eq(panel.flushAqi(), null);
    eq(panel.aqi, null);
    eq(panel.pending, null);
    eq(panel.expandedKey, null);

    // clearAqi removes immediately even when deferred appear is pending or drawer is open.
    panel.setAqi(r1);
    panel.toggleExpanded('aqi');
    panel.setAqi(null, { defer: true });
    panel.clearAqi();
    eq(panel.aqi, null);
    eq(panel.pending, null);
    eq(panel.expandedKey, null);

    // Verify reading age threshold under 3 h vs >= 3 h updates dynamically.
    const t0 = r1.observedEpochMs;
    const panel2 = new AqiPanelState({ now: () => t0 + AQI_STALE_MS - 1 });
    panel2.setAqi(r1);
    eq(panel2.syncFreshness(t0 + AQI_STALE_MS - 1).isStale, false);
    eq(panel2.syncFreshness(t0 + AQI_STALE_MS).isStale, true);
});

test('runtime VIS-07 / DEC-10: direct view-layer attribution clamp bounds hostile 1500-char inputs and preserves normal attribution', () => {
    const id = s => s;
    const controlOrBidiRe = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
    const loneSurrogateRe = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    const airNowBase = parseAirNow(AN_SEA_2P, { nowMs: PINNED_NOW_MS, longitude: LOCATIONS.seattle.lon });
    const openAqBase = {
        providerId: 'openaq',
        aqi: 158,
        categoryIndex: 4,
        categoryLabel: 'Unhealthy',
        dominantPollutant: 'PM2.5',
        pollutants: [
            { code: 'PM2.5', label: 'PM2.5', aqi: 158, value: 65.4, unit: 'µg/m³' },
        ],
        stationName: 'Berlin-Mitte',
        distanceKm: 3.2,
        observedAtIso: '2026-11-27T21:00',
        observedEpochMs: PINNED_NOW_MS - 3600 * 1000,
        isStale: false,
        isEstimated: true,
        isPreliminary: false,
        sourceName: 'OpenAQ',
        upstreamProvider: 'European Environment Agency',
        licenseName: 'CC BY 4.0',
        sourceUrl: 'https://explore.openaq.org/locations/1004',
    };
    const opts = { units: 'metric', nowMs: PINNED_NOW_MS, timeText: '1:00 PM' };

    // Normal OpenAQ (licensed + unlicensed), AirNow, German, and Arabic RTL attributions pass through unmodified.
    eq(aqiDrawerModel(openAqBase, opts, id).attributionText,
        'Source: OpenAQ · European Environment Agency (CC BY 4.0)');
    eq(aqiDrawerModel({ ...openAqBase, licenseName: null }, opts, id).attributionText,
        'Source: OpenAQ · European Environment Agency');
    eq(aqiDrawerModel(airNowBase, opts, id).attributionText,
        'Source: federal, state, local and tribal air quality agencies, via US EPA AirNow');

    const arTr = s => (s === 'Source: OpenAQ · {upstream} ({license})'
        ? 'المصدر: OpenAQ · {upstream} ({license})' : s);
    eq(aqiDrawerModel({ ...openAqBase, upstreamProvider: 'AirNow', licenseName: 'US Public Domain' }, opts, arTr).attributionText,
        'المصدر: OpenAQ · AirNow (US Public Domain)');
    const deTr = s => (s === 'Source: OpenAQ · {upstream} ({license})'
        ? 'Quelle: OpenAQ · {upstream} ({license})' : s);
    eq(aqiDrawerModel({ ...openAqBase, upstreamProvider: 'EEA', licenseName: 'CC BY 4.0' }, opts, deTr).attributionText,
        'Quelle: OpenAQ · EEA (CC BY 4.0)');

    // AirNow ignores directly injected hostile 1,500-char fields.
    const hostileToken = 'X'.repeat(1500);
    eq(aqiDrawerModel({
        ...airNowBase,
        upstreamProvider: hostileToken,
        licenseName: hostileToken,
        sourceName: hostileToken,
    }, opts, id).attributionText,
        'Source: federal, state, local and tribal air quality agencies, via US EPA AirNow');

    // Direct view-layer injection of unbroken 1,500-char upstreamProvider, licenseName, or fallback sourceName.
    const assertBounded = (text, label) => {
        const cps = Array.from(text);
        ok(cps.length <= AQI_ATTRIB_MAX_CHARS, `${label}: ${cps.length} > ${AQI_ATTRIB_MAX_CHARS}`);
        ok(!controlOrBidiRe.test(text), `${label}: control or bidi character survived`);
        ok(!loneSurrogateRe.test(text), `${label}: split surrogate pair`);
    };

    const bigUpstream = aqiDrawerModel({
        ...openAqBase,
        upstreamProvider: `Evil\u202e\r\n${hostileToken}`,
        licenseName: 'CC BY 4.0',
    }, opts, id).attributionText;
    assertBounded(bigUpstream, 'hostile upstreamProvider');
    ok(bigUpstream.includes('… (CC BY 4.0)'), `license should stay visible: ${bigUpstream}`);

    const bigLicense = aqiDrawerModel({
        ...openAqBase,
        upstreamProvider: 'EEA',
        licenseName: `\u0085\u2066${'L'.repeat(1500)}\u2069`,
    }, opts, id).attributionText;
    assertBounded(bigLicense, 'hostile licenseName');
    ok(bigLicense.startsWith('Source: OpenAQ · EEA (') && bigLicense.endsWith('…)'),
        `license must be clamped to 80 code points inside parens: ${bigLicense}`);
    eq(Array.from(bigLicense).length, 'Source: OpenAQ · EEA ('.length + 80 + 1);

    const bigSourceFallback = aqiDrawerModel({
        ...openAqBase,
        upstreamProvider: null,
        sourceName: `Raw\t\n${'S'.repeat(1500)}`,
        licenseName: null,
    }, opts, id).attributionText;
    assertBounded(bigSourceFallback, 'hostile sourceName fallback');
    eq(Array.from(bigSourceFallback).length, 'Source: OpenAQ · '.length + 80);
    ok(bigSourceFallback.endsWith('…'));

    // Multi-byte Unicode astral surrogate pairs right at both the 80-code-point field cut and the 140-code-point composed cut.
    const emojiFieldCut = aqiDrawerModel({
        ...openAqBase,
        upstreamProvider: `${'U'.repeat(78)}\u{1F600}${'Z'.repeat(1500)}`,
        licenseName: 'CC BY 4.0',
    }, opts, id).attributionText;
    assertBounded(emojiFieldCut, 'surrogate pair at 80-cp field cut');
    eq(emojiFieldCut, `Source: OpenAQ · ${'U'.repeat(78)}\u{1F600}… (CC BY 4.0)`);

    const emojiComposedCut = aqiDrawerModel({
        ...openAqBase,
        upstreamProvider: `${'A'.repeat(78)}\u{1F30D}${'B'.repeat(1500)}`,
        licenseName: `${'\u{1F30D}'.repeat(100)}${'C'.repeat(1500)}`,
    }, opts, id).attributionText;
    assertBounded(emojiComposedCut, 'surrogate pair at composed 140-cp cut');
    eq(Array.from(emojiComposedCut).length, AQI_ATTRIB_MAX_CHARS);
    ok(emojiComposedCut.endsWith('…'));
});

report('aqi-card');
