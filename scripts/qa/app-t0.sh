#!/usr/bin/env bash
# scripts/qa/app-t0.sh — Run all hermetic (no-display, no-network) app T0 checks
# from a scratch working directory with truthful exit and per-suite summary.
#
# Default suite set:
#   1. scripts/check-design-parity.py
#   2. app/tests/design-tokens.js
#   3. app/tests/smoke.js
#   4. app/tests/chart-render.js
#   5. Every app/tests/t0-*.js discovered by sorted glob

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$SCRIPT_DIR/../.." && pwd)"

TIMEOUT_SEC="${WG_T0_TIMEOUT:-120}"
KEEP_SCRATCH=0
VERBOSE=0
SUITES=()

usage() {
    cat <<'EOF'
Usage: scripts/qa/app-t0.sh [options] [suite...]

Options:
  --timeout <sec>   Per-suite timeout in seconds (default: 120)
  --keep-scratch    Keep the temporary scratch directory (PNGs & logs)
  --verbose         Stream full output of passing suites too
  -h, --help        Show this help text

Positional arguments (optional):
  When omitted, runs check-design-parity.py, design-tokens.js, smoke.js,
  chart-render.js, and every app/tests/t0-*.js by glob.
  When provided, each argument may be 'parity', a basename in app/tests/
  (e.g. t0-config.js), or a path to any GJS test script.
EOF
}

while [ $# -gt 0 ]; do
    case "$1" in
        --timeout)
            [ $# -ge 2 ] || { echo "app-t0.sh: --timeout requires seconds" >&2; exit 2; }
            TIMEOUT_SEC="$2"; shift 2 ;;
        --keep-scratch)
            KEEP_SCRATCH=1; shift ;;
        --verbose)
            VERBOSE=1; shift ;;
        -h|--help)
            usage; exit 0 ;;
        -*)
            echo "app-t0.sh: unknown option: $1" >&2
            usage >&2
            exit 2 ;;
        *)
            SUITES+=("$1"); shift ;;
    esac
done

for cmd in gjs python3 timeout setsid; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
        echo "app-t0.sh: missing required tool: $cmd" >&2
        exit 1
    fi
done

SCRATCH_ROOT="${FLOCKIT_SCRATCH_DIR:-${TMPDIR:-/tmp}}"
mkdir -p "$SCRATCH_ROOT"
RUN_DIR="$(mktemp -d "${SCRATCH_ROOT%/}/wgqa-t0.XXXXXX")"
mkdir -p "$RUN_DIR/cwd" "$RUN_DIR/config" "$RUN_DIR/data" "$RUN_DIR/cache" "$RUN_DIR/logs"
chmod 700 "$RUN_DIR/config" "$RUN_DIR/data" "$RUN_DIR/cache"

cleanup() {
    if [ "$KEEP_SCRATCH" -eq 0 ]; then
        rm -rf "$RUN_DIR"
    else
        echo "[app-t0] kept scratch dir: $RUN_DIR" >&2
    fi
}
trap cleanup EXIT

# --- build suite list ---------------------------------------------------------
# Format per item: "<kind>|<label>|<path>"
RUN_LIST=()

if [ ${#SUITES[@]} -eq 0 ]; then
    RUN_LIST+=("parity|check-design-parity.py|$REPO/scripts/check-design-parity.py")
    for fixed in design-tokens.js smoke.js chart-render.js; do
        if [ -f "$REPO/app/tests/$fixed" ]; then
            kind="gjs"
            [ "$fixed" = "chart-render.js" ] && kind="chart-render"
            RUN_LIST+=("${kind}|${fixed}|$REPO/app/tests/${fixed}")
        fi
    done
    shopt -s nullglob
    mapfile -t t0_globs < <(LC_ALL=C printf '%s\n' "$REPO"/app/tests/t0-*.js | LC_ALL=C sort)
    shopt -u nullglob
    for f in "${t0_globs[@]}"; do
        [ -f "$f" ] || continue
        RUN_LIST+=("gjs|$(basename "$f")|$f")
    done
else
    for arg in "${SUITES[@]}"; do
        if [ "$arg" = "parity" ] || [ "$arg" = "check-design-parity.py" ]; then
            RUN_LIST+=("parity|check-design-parity.py|$REPO/scripts/check-design-parity.py")
        elif [ -f "$arg" ]; then
            abs="$(python3 -c 'import os,sys; print(os.path.abspath(sys.argv[1]))' "$arg")"
            base="$(basename "$abs")"
            kind="gjs"
            [ "$base" = "chart-render.js" ] && kind="chart-render"
            [ "$base" = "check-design-parity.py" ] && kind="parity"
            RUN_LIST+=("${kind}|${base}|${abs}")
        elif [ -f "$REPO/app/tests/$arg" ]; then
            kind="gjs"
            [ "$arg" = "chart-render.js" ] && kind="chart-render"
            RUN_LIST+=("${kind}|${arg}|$REPO/app/tests/${arg}")
        else
            RUN_LIST+=("missing|${arg}|${arg}")
        fi
    done
fi

if [ ${#RUN_LIST[@]} -eq 0 ]; then
    echo "APP T0 FAILED: no suites discovered" >&2
    exit 1
fi

TOTAL=0
PASSED=0
FAILED=0
RESULTS=()

run_one() {
    local kind="$1" label="$2" target="$3"
    TOTAL=$((TOTAL + 1))

    if [ "$kind" = "missing" ]; then
        FAILED=$((FAILED + 1))
        RESULTS+=("FAIL  ${label} (suite file not found: ${target})")
        printf 'FAIL  %-28s file not found: %s\n' "$label" "$target"
        return
    fi

    local safe_name="${label//[^A-Za-z0-9._-]/_}"
    local out_log="$RUN_DIR/logs/${TOTAL}-${safe_name}.out"
    local err_log="$RUN_DIR/logs/${TOTAL}-${safe_name}.err"
    local sub_cwd="$RUN_DIR/cwd/${TOTAL}-${safe_name}"
    local sub_cfg="$RUN_DIR/config/${TOTAL}-${safe_name}"
    local sub_data="$RUN_DIR/data/${TOTAL}-${safe_name}"
    local sub_cache="$RUN_DIR/cache/${TOTAL}-${safe_name}"
    mkdir -p "$sub_cwd" "$sub_cfg" "$sub_data" "$sub_cache"

    local start_up end_up elapsed rc=0
    read -r start_up _ < /proc/uptime

    if [ "$kind" = "parity" ]; then
        (
            cd "$sub_cwd"
            env -u WAYLAND_DISPLAY -u DISPLAY \
                XDG_CONFIG_HOME="$sub_cfg" XDG_DATA_HOME="$sub_data" XDG_CACHE_HOME="$sub_cache" \
                GSETTINGS_BACKEND=memory NO_AT_BRIDGE=1 \
                setsid --wait timeout -k 5 "$TIMEOUT_SEC" python3 "$target" < /dev/null
        ) > "$out_log" 2> "$err_log" || rc=$?
    else
        (
            cd "$sub_cwd"
            env -u WAYLAND_DISPLAY -u DISPLAY \
                XDG_CONFIG_HOME="$sub_cfg" XDG_DATA_HOME="$sub_data" XDG_CACHE_HOME="$sub_cache" \
                GSETTINGS_BACKEND=memory NO_AT_BRIDGE=1 \
                setsid --wait timeout -k 5 "$TIMEOUT_SEC" gjs -m "$target" < /dev/null
        ) > "$out_log" 2> "$err_log" || rc=$?
    fi

    read -r end_up _ < /proc/uptime
    elapsed="$(python3 -c 'import sys; print(f"{max(0.0, float(sys.argv[2])-float(sys.argv[1])):.2f}s")' "$start_up" "$end_up")"

    local reasons=()
    if [ "$rc" -ne 0 ]; then
        if [ "$rc" -eq 124 ]; then
            reasons+=("timeout>${TIMEOUT_SEC}s")
        else
            reasons+=("exit=${rc}")
        fi
    fi

    if [ "$kind" = "parity" ]; then
        if ! grep -q 'design parity OK' "$out_log"; then
            reasons+=("missing parity OK sentinel")
        fi
    elif [ "$kind" = "chart-render" ]; then
        if ! grep -Eq 'CHART RENDER PASSED$' "$out_log" "$err_log" 2>/dev/null; then
            reasons+=("missing chart-render PASSED sentinel")
        fi
        if ! grep -q 'charts-judged-preview.png' "$out_log" "$err_log" 2>/dev/null; then
            reasons+=("missing chart-render output sentinel")
        fi
        if grep -Eq '^(FAIL |[0-9]+ (TOKEN |CONTRAST |UI )?FAILURE\(S\))' "$out_log" "$err_log" 2>/dev/null; then
            reasons+=("reported FAIL/FAILURE(S)")
        fi
        if [ ! -s "$sub_cwd/charts-preview.png" ] || [ ! -s "$sub_cwd/charts-judged-preview.png" ]; then
            reasons+=("missing rendered PNG")
        fi
    else
        # Grade on sentinel + absence of FAIL/FAILURE(S) + clean stderr errors.
        if ! grep -Eq 'PASSED$' "$out_log" "$err_log" 2>/dev/null; then
            reasons+=("missing PASSED sentinel")
        fi
        if grep -Eq '^(FAIL |[0-9]+ (TOKEN |CONTRAST |UI )?FAILURE\(S\))' "$out_log" "$err_log" 2>/dev/null; then
            reasons+=("reported FAIL/FAILURE(S)")
        fi
        if grep -Eq 'JS ERROR|SyntaxError|Adwaita-CRITICAL' "$err_log" 2>/dev/null; then
            reasons+=("stderr JS ERROR/CRITICAL")
        fi
    fi

    if [ ${#reasons[@]} -eq 0 ]; then
        PASSED=$((PASSED + 1))
        RESULTS+=("PASS  ${label} (${elapsed})")
        printf 'PASS  %-28s (%s)\n' "$label" "$elapsed"
        if [ "$VERBOSE" -eq 1 ]; then
            cat "$out_log"
            [ -s "$err_log" ] && cat "$err_log" >&2
        fi
    else
        FAILED=$((FAILED + 1))
        local joined="" r
        for r in "${reasons[@]}"; do
            joined="${joined:+${joined}; }${r}"
        done
        RESULTS+=("FAIL  ${label} (${joined}, ${elapsed})")
        printf 'FAIL  %-28s (%s, %s)\n' "$label" "$joined" "$elapsed"
        echo "  --- stdout tail (${label}) ---" >&2
        tail -n 30 "$out_log" | sed 's/^/  | /' >&2
        if [ -s "$err_log" ]; then
            echo "  --- stderr tail (${label}) ---" >&2
            tail -n 30 "$err_log" | sed 's/^/  | /' >&2
        fi
    fi
}

echo "=== WeatherGlass App T0 (${#RUN_LIST[@]} suite(s)) ==="
for item in "${RUN_LIST[@]}"; do
    IFS='|' read -r kind label target <<< "$item"
    run_one "$kind" "$label" "$target"
done

echo "────────────────────────────────────────"
if [ "$FAILED" -eq 0 ]; then
    echo "APP T0 PASSED (${PASSED}/${TOTAL} suites)"
    exit 0
else
    echo "APP T0 FAILED (${FAILED}/${TOTAL} suites failed; ${PASSED} passed)"
    exit 1
fi
