// tests/lib/harness.js — S7 truthful-exit test harness for T0 and T1 suites.
// Logs every check via printerr (immediately flushed), prints `<sentinel> PASSED`
// or `<n> FAILURE(S)`, and exits 0 on full pass or 1 on any failure.

import System from 'system';

let _passes = 0;
let _failures = 0;

export function section(name) {
    printerr(`\n=== ${name} ===`);
}

export function check(name, cond, extra = '') {
    if (cond) {
        _passes++;
        printerr(`PASS ${name}`);
    } else {
        _failures++;
        printerr(`FAIL ${name}${extra ? ` ${extra}` : ''}`);
    }
    return Boolean(cond);
}

export function passCount() {
    return _passes;
}

export function failCount() {
    return _failures;
}

export function resetHarness() {
    _passes = 0;
    _failures = 0;
}

export function finish(sentinel = 'ALL CHECKS') {
    const line = _failures ? `${_failures} FAILURE(S)` : `${sentinel} PASSED`;
    printerr(line);
    print(line);
    System.exit(_failures ? 1 : 0);
}
