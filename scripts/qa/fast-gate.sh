#!/usr/bin/env bash
# scripts/qa/fast-gate.sh — One-command hermetic T0 gate across both products:
#   1. Extension hermetic stages (docs/QA_ENV.md §3):
#      syntax, imports, unit locks, scenario + pixel certify, card preview +
#      demo coverage + grid certify, motion frames + motion certify.
#   2. App T0 + design parity gate (scripts/qa/app-t0.sh).
#
# No display, no network, parallel-safe, truthful exit code.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$SCRIPT_DIR/../.." && pwd)"

RUN_EXT=1
RUN_APP=1

usage() {
    cat <<'EOF'
Usage: scripts/qa/fast-gate.sh [options]

Options:
  --app-only   Run only scripts/qa/app-t0.sh (app T0 + design parity)
  --ext-only   Run only the extension hermetic stages
  -h, --help   Show this help text
EOF
}

while [ $# -gt 0 ]; do
    case "$1" in
        --app-only) RUN_EXT=0; shift ;;
        --ext-only) RUN_APP=0; shift ;;
        -h|--help)  usage; exit 0 ;;
        *)
            echo "fast-gate.sh: unknown option: $1" >&2
            usage >&2
            exit 2 ;;
    esac
done

TOTAL=0
PASSED=0
FAILED=0

stage() {
    local name="$1"; shift
    TOTAL=$((TOTAL + 1))
    printf '\n=== %s ===\n' "$name"
    local rc=0
    "$@" || rc=$?
    if [ "$rc" -eq 0 ]; then
        PASSED=$((PASSED + 1))
        printf 'PASS  %s\n' "$name"
    else
        FAILED=$((FAILED + 1))
        printf 'FAIL  %s (exit=%d)\n' "$name" "$rc"
    fi
}

if [ "$RUN_EXT" -eq 1 ]; then
    EXT="$REPO/extension"
    stage "ext: syntax-check"  bash -c 'cd "$1" && gjs -m tools/syntax-check.mjs' _ "$EXT"
    stage "ext: imports-check" bash -c 'cd "$1" && gjs -m tools/imports-check.mjs' _ "$EXT"

    shopt -s nullglob
    mapfile -t ext_units < <(LC_ALL=C printf '%s\n' "$EXT"/tests/*.test.mjs | LC_ALL=C sort)
    shopt -u nullglob
    for t in "${ext_units[@]}"; do
        [ -f "$t" ] || continue
        base="$(basename "$t")"
        stage "ext: unit ${base}" bash -c 'cd "$1" && gjs -m "tests/$2"' _ "$EXT" "$base"
    done

    stage "ext: scenarios + certify-pixels" bash -c \
        'cd "$1" && gjs -m tests/scenarios.mjs && python3 tools/certify-pixels.py' _ "$EXT"

    stage "ext: card-preview + card-demo + grid certify" bash -c \
        'cd "$1" && gjs -m tools/card-preview.mjs && gjs -m tools/card-demo.mjs && gjs -m tools/card-demo.mjs --coverage && python3 tools/certify-pixels.py --grid tools/out/demo' _ "$EXT"

    stage "ext: motion-frames + motion certify" bash -c \
        'cd "$1" && gjs -m tests/motion-frames.mjs && python3 tools/certify-pixels.py --motion tools/out/motion' _ "$EXT"
fi

if [ "$RUN_APP" -eq 1 ]; then
    stage "app: T0 + design parity" bash "$SCRIPT_DIR/app-t0.sh"
fi

printf '\n────────────────────────────────────────\n'
if [ "$FAILED" -eq 0 ]; then
    printf 'FAST GATE PASSED (%d/%d stages)\n' "$PASSED" "$TOTAL"
    exit 0
else
    printf 'FAST GATE FAILED (%d/%d stages failed; %d passed)\n' "$FAILED" "$TOTAL" "$PASSED"
    exit 1
fi
