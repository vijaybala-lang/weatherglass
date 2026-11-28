/* tests/aqi-card.test.mjs -- source locks for the unified advisory stack,
 * dense dark glass recipe, WarningIcon dense palette, and single-open
 * accordion (DEC-7, design-doc.md §4.5, design-spec.md §3.4–3.6).
 */
import { file, test, ok, report } from './harness.mjs';
import Gio from 'gi://Gio';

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
    ok(toggle.includes('this._applyExpanded()') &&
       toggle.includes('this._skyArea.queue_repaint()') &&
       toggle.includes('this._chart.queue_repaint()') &&
       toggle.includes('this._applyTileInk()'),
        '_toggleExpanded must apply state and queue the repaint triple');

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

report('aqi-card');
