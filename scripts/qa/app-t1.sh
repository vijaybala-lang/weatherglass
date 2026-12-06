#!/usr/bin/env bash
# scripts/qa/app-t1.sh — Run GTK4 app T1 UI integration suites in isolated
# ephemeral Xvfb + private D-Bus sandboxes (design-doc.md §7.2).
#
# Discovers ui-integration.js and app/tests/t1-*.js by glob, excluding
# t1-live-canary.js unless --live (or explicitly requested by name).
# Fails on: non-zero exit, missing PASSED sentinel, FAIL/FAILURE(S) lines,
# or JS ERROR / Adwaita-CRITICAL on stderr. Reaps every sandbox afterwards.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$SCRIPT_DIR/../.." && pwd)"

INCLUDE_LIVE=0
TIMEOUT_SEC="${WG_T1_TIMEOUT:-240}"
SCREEN="${WG_T1_SCREEN:-1500x1000x24}"
KEEP_LOGS=0
VERBOSE=0
SENTINEL_OVERRIDE=""
SUITES=()

usage() {
    cat <<'EOF'
Usage: scripts/qa/app-t1.sh [options] [suite...]

Options:
  --live              Include app/tests/t1-live-canary.js in glob discovery
  --timeout <sec>     Per-suite timeout in seconds (default: 240)
  --screen <WxHxD>    Xvfb screen geometry (default: 1500x1000x24)
  --sentinel <regex>  Override expected PASSED sentinel regex
  --keep-logs         Keep per-suite sandbox logs (still reaps processes & /tmp runtime dir)
  --verbose           Print stdout/stderr of passing suites too
  -h, --help          Show this help text

Positional arguments (optional):
  When omitted, runs ui-integration.js and every app/tests/t1-*.js by glob,
  excluding t1-live-canary.js unless --live is specified.
  When provided, each argument may be a basename in app/tests/ (e.g.
  ui-integration.js, t1-sidebar.js) or an explicit path to a GJS test script.
EOF
}

while [ $# -gt 0 ]; do
    case "$1" in
        --live)
            INCLUDE_LIVE=1; shift ;;
        --timeout)
            [ $# -ge 2 ] || { echo "app-t1.sh: --timeout requires seconds" >&2; exit 2; }
            TIMEOUT_SEC="$2"; shift 2 ;;
        --screen)
            [ $# -ge 2 ] || { echo "app-t1.sh: --screen requires WxHxD" >&2; exit 2; }
            SCREEN="$2"; shift 2 ;;
        --sentinel)
            [ $# -ge 2 ] || { echo "app-t1.sh: --sentinel requires a regex" >&2; exit 2; }
            SENTINEL_OVERRIDE="$2"; shift 2 ;;
        --keep-logs)
            KEEP_LOGS=1; shift ;;
        --verbose)
            VERBOSE=1; shift ;;
        -h|--help)
            usage; exit 0 ;;
        -*)
            echo "app-t1.sh: unknown option: $1" >&2
            usage >&2
            exit 2 ;;
        *)
            SUITES+=("$1"); shift ;;
    esac
done

for cmd in gjs python3 xvfb-run dbus-run-session timeout setsid; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
        echo "app-t1.sh: missing required tool: $cmd" >&2
        exit 1
    fi
done

# Track currently active sandbox so SIGINT/SIGTERM/EXIT always reaps it.
ACTIVE_ENV=""
reap_active() {
    if [ -n "$ACTIVE_ENV" ]; then
        local env_to_reap="$ACTIVE_ENV"
        ACTIVE_ENV=""
        if [ "$KEEP_LOGS" -eq 1 ]; then
            bash "$SCRIPT_DIR/stop-ephemeral.sh" --keep-sandbox --quiet "$env_to_reap" || true
        else
            bash "$SCRIPT_DIR/stop-ephemeral.sh" --quiet "$env_to_reap" || true
        fi
    fi
}
trap reap_active EXIT INT TERM

# --- discover suites ----------------------------------------------------------
# Format per item: "<status>|<label>|<path>"
RUN_LIST=()

if [ ${#SUITES[@]} -eq 0 ]; then
    if [ -f "$REPO/app/tests/ui-integration.js" ]; then
        RUN_LIST+=("ok|ui-integration.js|$REPO/app/tests/ui-integration.js")
    fi
    shopt -s nullglob
    mapfile -t t1_globs < <(LC_ALL=C printf '%s\n' "$REPO"/app/tests/t1-*.js | LC_ALL=C sort)
    shopt -u nullglob
    for f in "${t1_globs[@]}"; do
        [ -f "$f" ] || continue
        base="$(basename "$f")"
        if [ "$base" = "t1-live-canary.js" ] && [ "$INCLUDE_LIVE" -eq 0 ]; then
            continue
        fi
        RUN_LIST+=("ok|${base}|${f}")
    done
else
    for arg in "${SUITES[@]}"; do
        if [ -f "$arg" ]; then
            abs="$(python3 -c 'import os,sys; print(os.path.abspath(sys.argv[1]))' "$arg")"
            RUN_LIST+=("ok|$(basename "$abs")|${abs}")
        elif [ -f "$REPO/app/tests/$arg" ]; then
            RUN_LIST+=("ok|${arg}|$REPO/app/tests/${arg}")
        else
            RUN_LIST+=("missing|${arg}|${arg}")
        fi
    done
fi

if [ ${#RUN_LIST[@]} -eq 0 ]; then
    echo "APP T1 FAILED: no suites discovered" >&2
    exit 1
fi

TOTAL=0
PASSED=0
FAILED=0

run_one() {
    local status="$1" label="$2" target="$3"
    TOTAL=$((TOTAL + 1))

    if [ "$status" = "missing" ]; then
        FAILED=$((FAILED + 1))
        printf 'FAIL  %-28s file not found: %s\n' "$label" "$target"
        return
    fi

    # Boot a fresh isolated sandbox per suite.
    local start_out sandbox env_file rt
    start_out="$(bash "$SCRIPT_DIR/start-ephemeral.sh" --no-pointer --quiet)" || {
        FAILED=$((FAILED + 1))
        printf 'FAIL  %-28s sandbox bringup failed\n' "$label"
        return
    }
    sandbox="$(printf '%s\n' "$start_out" | awk -F= '$1=="WG_QA_SANDBOX"{sub(/^[^=]+=/,""); print}')"
    env_file="$(printf '%s\n' "$start_out" | awk -F= '$1=="WG_QA_INSTANCE_ENV"{sub(/^[^=]+=/,""); print}')"
    rt="$(printf '%s\n' "$start_out" | awk -F= '$1=="XDG_RUNTIME_DIR"{sub(/^[^=]+=/,""); print}')"
    ACTIVE_ENV="$env_file"

    local out_log="$sandbox/logs/out.log"
    local err_log="$sandbox/logs/err.log"

    local start_up end_up elapsed rc=0
    read -r start_up _ < /proc/uptime

    # Detach from any controlling PTY via setsid --wait so timeout's setpgid()
    # never triggers SIGTTIN/SIGTTOU job-control stops inside xvfb-run.
    (
        cd "$sandbox/cwd"
        env -u WAYLAND_DISPLAY \
            XDG_CONFIG_HOME="$sandbox/config" \
            XDG_DATA_HOME="$sandbox/data" \
            XDG_CACHE_HOME="$sandbox/cache" \
            XDG_RUNTIME_DIR="$rt" \
            GSETTINGS_BACKEND=memory \
            GDK_BACKEND=x11 \
            NO_AT_BRIDGE=1 \
            setsid --wait timeout -k 5 "$TIMEOUT_SEC" \
            xvfb-run -a -s "-screen 0 ${SCREEN}" \
            dbus-run-session -- gjs -m "$target" < /dev/null
    ) > "$out_log" 2> "$err_log" || rc=$?

    read -r end_up _ < /proc/uptime
    elapsed="$(python3 -c 'import sys; print(f"{max(0.0, float(sys.argv[2])-float(sys.argv[1])):.2f}s")' "$start_up" "$end_up")"

    # Grade strictly before tearing down logs.
    local reasons=()
    if [ "$rc" -ne 0 ]; then
        if [ "$rc" -eq 124 ]; then
            reasons+=("timeout>${TIMEOUT_SEC}s")
        else
            reasons+=("exit=${rc}")
        fi
    fi

    local sentinel_re='^[A-Z0-9][A-Z0-9 _-]* PASSED$'
    if [ -n "$SENTINEL_OVERRIDE" ]; then
        sentinel_re="$SENTINEL_OVERRIDE"
    elif [ "$label" = "ui-integration.js" ]; then
        sentinel_re='^UI INTEGRATION PASSED$'
    fi

    if ! grep -Eq "$sentinel_re" "$out_log" 2>/dev/null; then
        reasons+=("missing sentinel")
    fi

    if grep -Eq '^(FAIL |[0-9]+ (UI |TOKEN |CONTRAST )?FAILURE\(S\))' "$out_log" "$err_log" 2>/dev/null; then
        reasons+=("FAIL/FAILURE(S) reported")
    fi

    if grep -Eq 'JS ERROR|Adwaita-CRITICAL' "$err_log" 2>/dev/null; then
        reasons+=("stderr JS ERROR/Adwaita-CRITICAL")
    fi

    if [ ${#reasons[@]} -eq 0 ]; then
        PASSED=$((PASSED + 1))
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
        printf 'FAIL  %-28s (%s, %s)\n' "$label" "$joined" "$elapsed"
        echo "  --- stdout (${label}) ---" >&2
        grep -E '^(FAIL |PASS |.*PASSED$|.*FAILURE\(S\))' "$out_log" | tail -n 30 | sed 's/^/  | /' >&2 || true
        if ! grep -Eq '^(FAIL |PASS |.*PASSED$|.*FAILURE\(S\))' "$out_log" 2>/dev/null; then
            tail -n 30 "$out_log" | sed 's/^/  | /' >&2
        fi
        if [ -s "$err_log" ]; then
            echo "  --- stderr tail (${label}) ---" >&2
            tail -n 30 "$err_log" | sed 's/^/  | /' >&2
        fi
    fi

    if [ "$KEEP_LOGS" -eq 1 ]; then
        echo "  [app-t1] kept logs: $sandbox/logs" >&2
    fi

    reap_active
}

echo "=== WeatherGlass App T1 (${#RUN_LIST[@]} suite(s), screen=${SCREEN}) ==="
for item in "${RUN_LIST[@]}"; do
    IFS='|' read -r status label target <<< "$item"
    run_one "$status" "$label" "$target"
done

echo "────────────────────────────────────────"
if [ "$FAILED" -eq 0 ]; then
    echo "APP T1 PASSED (${PASSED}/${TOTAL} suites)"
    exit 0
else
    echo "APP T1 FAILED (${FAILED}/${TOTAL} suites failed; ${PASSED} passed)"
    exit 1
fi
