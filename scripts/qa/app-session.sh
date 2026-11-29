#!/usr/bin/env bash
# scripts/qa/app-session.sh — Run app/tests/offline-app.js or a given GJS driver
# inside an isolated Xvfb + private D-Bus sandbox at a requested window size
# and theme, capturing a PNG screenshot and optional WebM recording via ffmpeg
# x11grab.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$SCRIPT_DIR/../.." && pwd)"

DRIVER=""
SIZE="1040x740"
SIZE_EXPLICIT=0
THEME="light"
TEXT_SCALE=""
CLOCK_FORMAT=""
SCREENSHOT=""
VIDEO=""
VIDEO_SEC="4"
FPS="15"
WAIT_SEC="4"
READY_PATTERN=""
READY_TIMEOUT="30"
SENTINEL=""
TIMEOUT_SEC="120"
SANDBOX_ARG=""
ENV_FILE_ARG=""
KEEP_LOGS=0
EXTRA_ENV=()

usage() {
    cat <<'EOF'
Usage: scripts/qa/app-session.sh [options] [driver.js]

Options:
  --driver <path>         GJS entry/driver to run (default: app/tests/offline-app.js)
  --size <WxH>            Xvfb & target window size (default: 1040x740; e.g. 390x844, 600x800, 1440x900)
  --theme <mode>          light | dark | default (default: light; uses isolated GSettings keyfile)
  --text-scale <float>    Optional GNOME text-scaling-factor (e.g. 1.25) via isolated keyfile
  --clock-format <fmt>    Optional GNOME clock-format (12h | 24h) via isolated keyfile
  --screenshot <path.png> Capture a PNG frame via ffmpeg x11grab
  --png <path.png>        Alias for --screenshot
  --video <path.webm>     Capture a WebM clip via ffmpeg x11grab (VP9)
  --webm <path.webm>      Alias for --video
  --video-sec <sec>       Duration of WebM recording in seconds (default: 4)
  --fps <n>               Framerate for WebM recording (default: 15)
  --wait <sec>            Seconds to wait after launch before capture (default: 4)
  --ready-pattern <regex> Wait until stdout/stderr matches regex before capture
  --ready-timeout <sec>   Max seconds to wait for --ready-pattern (default: 30)
  --sentinel <regex>      Driver mode: wait for exit and grade on stdout sentinel + exit 0
  --timeout <sec>         Overall session timeout in seconds (default: 120)
  --sandbox <dir>         Reuse an existing sandbox (caller owns teardown)
  --env-file <path>       Reuse an existing instance.env (caller owns teardown)
  --env <KEY=VAL>         Pass extra environment variable to the app (repeatable)
  --keep-logs             Keep sandbox logs when creating a temporary sandbox
  -h, --help              Show this help text
EOF
}

while [ $# -gt 0 ]; do
    case "$1" in
        --driver)        DRIVER="$2"; shift 2 ;;
        --size)          SIZE="$2"; SIZE_EXPLICIT=1; shift 2 ;;
        --theme)         THEME="$2"; shift 2 ;;
        --text-scale)    TEXT_SCALE="$2"; shift 2 ;;
        --clock-format)  CLOCK_FORMAT="$2"; shift 2 ;;
        --screenshot|--png) SCREENSHOT="$2"; shift 2 ;;
        --video|--webm)  VIDEO="$2"; shift 2 ;;
        --video-sec)     VIDEO_SEC="$2"; shift 2 ;;
        --fps)           FPS="$2"; shift 2 ;;
        --wait)          WAIT_SEC="$2"; shift 2 ;;
        --ready-pattern) READY_PATTERN="$2"; shift 2 ;;
        --ready-timeout) READY_TIMEOUT="$2"; shift 2 ;;
        --sentinel)      SENTINEL="$2"; shift 2 ;;
        --timeout)       TIMEOUT_SEC="$2"; shift 2 ;;
        --sandbox)       SANDBOX_ARG="$2"; shift 2 ;;
        --env-file)      ENV_FILE_ARG="$2"; shift 2 ;;
        --env)           EXTRA_ENV+=("$2"); shift 2 ;;
        --keep-logs)     KEEP_LOGS=1; shift ;;
        -h|--help)       usage; exit 0 ;;
        -*)
            echo "app-session.sh: unknown option: $1" >&2
            usage >&2
            exit 2 ;;
        *)
            if [ -n "$DRIVER" ]; then
                echo "app-session.sh: unexpected extra positional argument: $1" >&2
                exit 2
            fi
            DRIVER="$1"; shift ;;
    esac
done

# --- validate inputs ----------------------------------------------------------
if [[ ! "$SIZE" =~ ^([0-9]+)x([0-9]+)$ ]]; then
    echo "app-session.sh: --size must be WxH (got $SIZE)" >&2
    exit 2
fi
WIN_W="${BASH_REMATCH[1]}"
WIN_H="${BASH_REMATCH[2]}"
if [ "$WIN_W" -lt 320 ] || [ "$WIN_H" -lt 320 ]; then
    echo "app-session.sh: --size too small: ${WIN_W}x${WIN_H}" >&2
    exit 2
fi

case "$THEME" in
    light|dark|default) ;;
    *) echo "app-session.sh: --theme must be light, dark, or default (got $THEME)" >&2; exit 2 ;;
esac

if [ -n "$CLOCK_FORMAT" ] && [ "$CLOCK_FORMAT" != "12h" ] && [ "$CLOCK_FORMAT" != "24h" ]; then
    echo "app-session.sh: --clock-format must be 12h or 24h (got $CLOCK_FORMAT)" >&2
    exit 2
fi

if [ -z "$DRIVER" ]; then
    DRIVER="$REPO/app/tests/offline-app.js"
elif [ ! -f "$DRIVER" ]; then
    if [ -f "$REPO/app/tests/$DRIVER" ]; then
        DRIVER="$REPO/app/tests/$DRIVER"
    elif [ -f "$REPO/app/src/$DRIVER" ]; then
        DRIVER="$REPO/app/src/$DRIVER"
    fi
fi

if [ ! -f "$DRIVER" ]; then
    echo "app-session.sh: driver script not found: $DRIVER" >&2
    exit 2
fi
DRIVER="$(python3 -c 'import os,sys; print(os.path.abspath(sys.argv[1]))' "$DRIVER")"

for cmd in gjs python3 xvfb-run dbus-run-session timeout setsid; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
        echo "app-session.sh: missing required tool: $cmd" >&2
        exit 1
    fi
done

if [ -n "$SCREENSHOT" ] || [ -n "$VIDEO" ]; then
    if ! command -v ffmpeg >/dev/null 2>&1; then
        echo "app-session.sh: ffmpeg is required for --screenshot / --video" >&2
        exit 1
    fi
fi

# Resolve output paths to absolute paths before cd into sandbox cwd.
if [ -n "$SCREENSHOT" ]; then
    SCREENSHOT="$(python3 -c 'import os,sys; print(os.path.abspath(sys.argv[1]))' "$SCREENSHOT")"
    mkdir -p "$(dirname "$SCREENSHOT")"
fi
if [ -n "$VIDEO" ]; then
    VIDEO="$(python3 -c 'import os,sys; print(os.path.abspath(sys.argv[1]))' "$VIDEO")"
    mkdir -p "$(dirname "$VIDEO")"
fi

# --- acquire or create sandbox ------------------------------------------------
OWN_SANDBOX=0
SANDBOX=""
ENV_FILE=""
RT=""

if [ -n "$SANDBOX_ARG" ] && [ -z "$ENV_FILE_ARG" ] && [ -f "$SANDBOX_ARG/instance.env" ]; then
    ENV_FILE_ARG="$SANDBOX_ARG/instance.env"
fi

if [ -n "$ENV_FILE_ARG" ]; then
    [ -f "$ENV_FILE_ARG" ] || { echo "app-session.sh: env file not found: $ENV_FILE_ARG" >&2; exit 2; }
    ENV_FILE="$ENV_FILE_ARG"
    parsed="$(env -i PATH="$PATH" bash -c '
        # shellcheck disable=SC1090
        source "$1" >/dev/null 2>&1 || exit 1
        printf "%s\n%s\n" "${WG_QA_SANDBOX:-}" "${XDG_RUNTIME_DIR:-}"
    ' _ "$ENV_FILE")"
    SANDBOX="$(printf '%s\n' "$parsed" | sed -n '1p')"
    RT="$(printf '%s\n' "$parsed" | sed -n '2p')"
elif [ -n "$SANDBOX_ARG" ]; then
    SANDBOX="$SANDBOX_ARG"
    mkdir -p "$SANDBOX/config" "$SANDBOX/data" "$SANDBOX/cache" "$SANDBOX/cwd" "$SANDBOX/logs"
    RT="$(mktemp -d /tmp/wgqa-rt.XXXXXX)"
    chmod 700 "$RT"
    OWN_SANDBOX=2 # owns RT only, not caller's sandbox dir
else
    start_out="$(bash "$SCRIPT_DIR/start-ephemeral.sh" --no-pointer --quiet)" || {
        echo "app-session.sh: sandbox bringup failed" >&2
        exit 1
    }
    SANDBOX="$(printf '%s\n' "$start_out" | awk -F= '$1=="WG_QA_SANDBOX"{sub(/^[^=]+=/,""); print}')"
    ENV_FILE="$(printf '%s\n' "$start_out" | awk -F= '$1=="WG_QA_INSTANCE_ENV"{sub(/^[^=]+=/,""); print}')"
    RT="$(printf '%s\n' "$start_out" | awk -F= '$1=="XDG_RUNTIME_DIR"{sub(/^[^=]+=/,""); print}')"
    OWN_SANDBOX=1
fi

cleanup() {
    if [ "$OWN_SANDBOX" -eq 1 ] && [ -n "$ENV_FILE" ]; then
        if [ "$KEEP_LOGS" -eq 1 ]; then
            bash "$SCRIPT_DIR/stop-ephemeral.sh" --keep-sandbox --quiet "$ENV_FILE" || true
        else
            bash "$SCRIPT_DIR/stop-ephemeral.sh" --quiet "$ENV_FILE" || true
        fi
    elif [ "$OWN_SANDBOX" -eq 2 ] && [ -n "$RT" ]; then
        bash "$SCRIPT_DIR/stop-ephemeral.sh" --quiet "$RT" || true
    fi
}
trap cleanup EXIT INT TERM

# --- configure isolated GSettings keyfile for theme / text scale / clock ------
GSETTINGS_MODE="memory"
if [ "$THEME" != "default" ] || [ -n "$TEXT_SCALE" ] || [ -n "$CLOCK_FORMAT" ]; then
    GSETTINGS_MODE="keyfile"
    keyfile_dir="$SANDBOX/config/glib-2.0/settings"
    mkdir -p "$keyfile_dir"
    {
        echo "[org/gnome/desktop/interface]"
        if [ "$THEME" = "dark" ]; then
            echo "color-scheme='prefer-dark'"
        elif [ "$THEME" = "light" ]; then
            echo "color-scheme='prefer-light'"
        fi
        if [ -n "$TEXT_SCALE" ]; then
            echo "text-scaling-factor=${TEXT_SCALE}"
        fi
        if [ -n "$CLOCK_FORMAT" ]; then
            echo "clock-format='${CLOCK_FORMAT}'"
        fi
    } > "$keyfile_dir/keyfile"
fi

# If a seeded config.json already exists and --size was explicitly requested,
# align its saved window geometry to the requested viewport size.
SEEDED_CFG="$SANDBOX/config/weatherglass/config.json"
if [ "$SIZE_EXPLICIT" -eq 1 ] && [ -f "$SEEDED_CFG" ]; then
    python3 - "$SEEDED_CFG" "$WIN_W" "$WIN_H" <<'PY'
import json, os, sys
p, w, h = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
with open(p, "r", encoding="utf-8") as fh:
    cfg = json.load(fh)
if isinstance(cfg, dict):
    cfg["window"] = {
        "width": max(360, min(8192, w)),
        "height": max(480, min(8192, h)),
        "maximized": False,
    }
    tmp = p + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(cfg, fh, indent=2)
        fh.write("\n")
    os.replace(tmp, p)
PY
fi

# --- inner runner executed inside Xvfb + private D-Bus ------------------------
INNER_SCRIPT="$SANDBOX/logs/session-inner.sh"
OUT_LOG="$SANDBOX/logs/app.out"
ERR_LOG="$SANDBOX/logs/app.err"
STATUS_FILE="$SANDBOX/logs/session.status"
: > "$OUT_LOG"
: > "$ERR_LOG"
rm -f "$STATUS_FILE"

cat > "$INNER_SCRIPT" <<'EOF'
#!/usr/bin/env bash
set -uo pipefail

DRIVER="$1"
WIN_W="$2"
WIN_H="$3"
WAIT_SEC="$4"
READY_PATTERN="$5"
READY_TIMEOUT="$6"
SCREENSHOT="$7"
VIDEO="$8"
VIDEO_SEC="$9"
FPS="${10}"
SENTINEL="${11}"
OUT_LOG="${12}"
ERR_LOG="${13}"
STATUS_FILE="${14}"

gjs -m "$DRIVER" > "$OUT_LOG" 2> "$ERR_LOG" &
APP_PID=$!

cleanup_app() {
    if kill -0 "$APP_PID" 2>/dev/null; then
        kill -TERM "$APP_PID" 2>/dev/null || true
        for _ in $(seq 1 20); do
            kill -0 "$APP_PID" 2>/dev/null || break
            sleep 0.1
        done
        kill -KILL "$APP_PID" 2>/dev/null || true
    fi
}
trap cleanup_app EXIT INT TERM

# Wait for readiness pattern (or fixed settle window) while checking app stays alive.
if [ -n "$READY_PATTERN" ]; then
    deadline=$(( $(date +%s) + READY_TIMEOUT ))
    ready=0
    while [ "$(date +%s)" -le "$deadline" ]; do
        if grep -Eq "$READY_PATTERN" "$OUT_LOG" "$ERR_LOG" 2>/dev/null; then
            ready=1
            break
        fi
        if ! kill -0 "$APP_PID" 2>/dev/null; then
            break
        fi
        sleep 0.2
    done
    if [ "$ready" -eq 0 ] && [ -z "$SENTINEL" ]; then
        echo "READY_TIMEOUT" > "$STATUS_FILE"
        exit 1
    fi
    # Brief frame settle after readiness mark before grabbing.
    sleep 0.4
elif [ "$WAIT_SEC" != "0" ]; then
    # Sleep in short steps so an early crash or quick driver exit is noticed promptly.
    steps=$(( WAIT_SEC * 5 ))
    for _ in $(seq 1 "$steps"); do
        kill -0 "$APP_PID" 2>/dev/null || break
        sleep 0.2
    done
fi

capture_rc=0
if [ -n "$SCREENSHOT" ] && kill -0 "$APP_PID" 2>/dev/null; then
    ffmpeg -loglevel error -y -f x11grab -video_size "${WIN_W}x${WIN_H}" \
        -i "$DISPLAY" -frames:v 1 "$SCREENSHOT" || capture_rc=$?
fi

if [ -n "$VIDEO" ] && kill -0 "$APP_PID" 2>/dev/null; then
    ffmpeg -loglevel error -y -f x11grab -framerate "$FPS" -video_size "${WIN_W}x${WIN_H}" \
        -i "$DISPLAY" -t "$VIDEO_SEC" -c:v libvpx-vp9 -b:v 600k "$VIDEO" || capture_rc=$?
fi

if [ -n "$SENTINEL" ]; then
    wait "$APP_PID"
    app_rc=$?
    trap - EXIT INT TERM
    printf 'DRIVER_RC=%s\nCAPTURE_RC=%s\n' "$app_rc" "$capture_rc" > "$STATUS_FILE"
    [ "$app_rc" -eq 0 ] && [ "$capture_rc" -eq 0 ]
    exit $?
else
    # Capture mode: verify app did not crash prior to capture, then terminate cleanly.
    if ! kill -0 "$APP_PID" 2>/dev/null; then
        wait "$APP_PID"
        app_rc=$?
        trap - EXIT INT TERM
        printf 'EXITED_EARLY=%s\nCAPTURE_RC=%s\n' "$app_rc" "$capture_rc" > "$STATUS_FILE"
        [ "$app_rc" -eq 0 ] && [ "$capture_rc" -eq 0 ]
        exit $?
    fi
    cleanup_app
    wait "$APP_PID" 2>/dev/null || true
    trap - EXIT INT TERM
    printf 'CAPTURED=1\nCAPTURE_RC=%s\n' "$capture_rc" > "$STATUS_FILE"
    exit "$capture_rc"
fi
EOF
chmod +x "$INNER_SCRIPT"

# --- run under Xvfb + private D-Bus -------------------------------------------
ENV_CMD=(
    env -u WAYLAND_DISPLAY
    "XDG_CONFIG_HOME=$SANDBOX/config"
    "XDG_DATA_HOME=$SANDBOX/data"
    "XDG_CACHE_HOME=$SANDBOX/cache"
    "XDG_RUNTIME_DIR=$RT"
    "GSETTINGS_BACKEND=$GSETTINGS_MODE"
    "GDK_BACKEND=x11"
    "NO_AT_BRIDGE=1"
    "WG_WINDOW_WIDTH=$WIN_W"
    "WG_WINDOW_HEIGHT=$WIN_H"
    "WG_THEME=$THEME"
)
if [ "$SIZE_EXPLICIT" -eq 1 ] || [ ! -f "$SEEDED_CFG" ]; then
    ENV_CMD+=(
        "WEATHERGLASS_WIDTH=$WIN_W"
        "WEATHERGLASS_HEIGHT=$WIN_H"
    )
fi
for kv in "${EXTRA_ENV[@]}"; do
    ENV_CMD+=("$kv")
done

WRAPPER_LOG="$SANDBOX/logs/wrapper.log"
rc=0
(
    cd "$SANDBOX/cwd"
    "${ENV_CMD[@]}" \
        setsid --wait timeout -k 5 "$TIMEOUT_SEC" \
        xvfb-run -a -s "-screen 0 ${WIN_W}x${WIN_H}x24" \
        dbus-run-session -- \
        bash "$INNER_SCRIPT" \
            "$DRIVER" "$WIN_W" "$WIN_H" "$WAIT_SEC" "$READY_PATTERN" "$READY_TIMEOUT" \
            "$SCREENSHOT" "$VIDEO" "$VIDEO_SEC" "$FPS" "$SENTINEL" \
            "$OUT_LOG" "$ERR_LOG" "$STATUS_FILE" < /dev/null
) > "$WRAPPER_LOG" 2>&1 || rc=$?

# --- grade results ------------------------------------------------------------
reasons=()
if [ "$rc" -ne 0 ]; then
    if [ "$rc" -eq 124 ]; then
        reasons+=("timeout>${TIMEOUT_SEC}s")
    else
        reasons+=("exit=${rc}")
    fi
fi

if [ -n "$SENTINEL" ]; then
    if ! grep -Eq "$SENTINEL" "$OUT_LOG" 2>/dev/null; then
        reasons+=("missing sentinel: ${SENTINEL}")
    fi
    if grep -Eq '^(FAIL |[0-9]+ (UI |TOKEN |CONTRAST )?FAILURE\(S\))' "$OUT_LOG" "$ERR_LOG" 2>/dev/null; then
        reasons+=("FAIL/FAILURE(S) reported")
    fi
fi

if grep -Eq 'JS ERROR|Adwaita-CRITICAL' "$ERR_LOG" 2>/dev/null; then
    reasons+=("stderr JS ERROR/Adwaita-CRITICAL")
fi

if [ -n "$SCREENSHOT" ] && [ ! -s "$SCREENSHOT" ]; then
    reasons+=("screenshot missing or empty: ${SCREENSHOT}")
fi

if [ -n "$VIDEO" ] && [ ! -s "$VIDEO" ]; then
    reasons+=("video missing or empty: ${VIDEO}")
fi

if [ ${#reasons[@]} -eq 0 ]; then
    echo "APP SESSION PASSED (driver=$(basename "$DRIVER"), size=${WIN_W}x${WIN_H}, theme=${THEME})"
    [ -n "$SCREENSHOT" ] && echo "SCREENSHOT=$SCREENSHOT"
    [ -n "$VIDEO" ] && echo "VIDEO=$VIDEO"
    exit 0
else
    joined=""
    for r in "${reasons[@]}"; do
        joined="${joined:+${joined}; }${r}"
    done
    echo "APP SESSION FAILED (${joined})" >&2
    if [ -s "$OUT_LOG" ]; then
        echo "  --- stdout tail ---" >&2
        tail -n 30 "$OUT_LOG" | sed 's/^/  | /' >&2
    fi
    if [ -s "$ERR_LOG" ]; then
        echo "  --- stderr tail ---" >&2
        tail -n 30 "$ERR_LOG" | sed 's/^/  | /' >&2
    fi
    if [ -s "$WRAPPER_LOG" ]; then
        echo "  --- wrapper tail ---" >&2
        tail -n 20 "$WRAPPER_LOG" | sed 's/^/  | /' >&2
    fi
    exit 1
fi
