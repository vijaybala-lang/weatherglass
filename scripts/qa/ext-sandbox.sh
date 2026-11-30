#!/usr/bin/env bash
# scripts/qa/ext-sandbox.sh — Per-run WeatherGlass extension QA sandbox.
#
# Usage:
#   scripts/qa/ext-sandbox.sh [--xvfb] \
#     [--keyring=unlocked|locked|uninitialised|absent] \
#     [--gsettings=memory|keyfile] [--keep=<dir>] -- <command...>
#
# Creates an isolated per-run sandbox:
#   - private D-Bus session bus (no service dirs in --keyring=absent via ext-noservice.conf)
#   - private HOME and XDG_{CONFIG,DATA,CACHE}_HOME directories
#   - short private XDG_RUNTIME_DIR under /tmp (/tmp/wgqa-rt.XXXXXX)
#   - optional Xvfb display (--xvfb)
#   - optional private Secret Service in unlocked, locked, uninitialised, or absent mode
#   - targeted reaper on exit that kills ONLY processes owned by this user whose
#     /proc/<pid>/environ carries this run's exact XDG_RUNTIME_DIR (never ancestors
#     or other sessions), unmounts leaked FUSE mounts under it, and removes it.

set -uo pipefail

# Unset any inherited XDG_RUNTIME_DIR so helper subshells never carry a target runtime dir.
unset XDG_RUNTIME_DIR

usage() {
    cat <<'EOF'
Usage: scripts/qa/ext-sandbox.sh [options] -- <command...>

Options:
  --xvfb                              Wrap command in xvfb-run (screen ${WG_SCREEN:-1280x900x24})
  --keyring=<mode>                    unlocked | locked | uninitialised | absent (default: absent)
  --gsettings=<backend>               memory | keyfile (default: memory)
  --keep=<dir>                        Keep sandbox HOME/XDG dir at <dir> across runs
  -h, --help                          Show this help text

Environment tuning:
  WG_TIMEOUT   Command timeout in seconds (default: 180)
  WG_SCREEN    Xvfb geometry when --xvfb is set (default: 1280x900x24)
EOF
}

XVFB=0
KEYRING=absent
GS=memory
KEEP=""

while [ $# -gt 0 ]; do
    case "$1" in
        --xvfb)
            XVFB=1
            shift
            ;;
        --keyring=*)
            KEYRING="${1#*=}"
            shift
            ;;
        --keyring)
            [ $# -ge 2 ] || { echo "ext-sandbox.sh: --keyring requires a value" >&2; exit 2; }
            KEYRING="$2"
            shift 2
            ;;
        --gsettings=*)
            GS="${1#*=}"
            shift
            ;;
        --gsettings)
            [ $# -ge 2 ] || { echo "ext-sandbox.sh: --gsettings requires a value" >&2; exit 2; }
            GS="$2"
            shift 2
            ;;
        --keep=*)
            KEEP="${1#*=}"
            shift
            ;;
        --keep)
            [ $# -ge 2 ] || { echo "ext-sandbox.sh: --keep requires a directory" >&2; exit 2; }
            KEEP="$2"
            shift 2
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        --)
            shift
            break
            ;;
        *)
            echo "ext-sandbox.sh: unknown option: $1" >&2
            usage >&2
            exit 2
            ;;
    esac
done

case "$KEYRING" in
    unlocked|locked|uninitialised|absent) ;;
    *)
        echo "ext-sandbox.sh: invalid --keyring mode '$KEYRING' (expected unlocked|locked|uninitialised|absent)" >&2
        exit 2
        ;;
esac

case "$GS" in
    memory|keyfile) ;;
    *)
        echo "ext-sandbox.sh: invalid --gsettings backend '$GS' (expected memory|keyfile)" >&2
        exit 2
        ;;
esac

if [ $# -eq 0 ]; then
    echo "ext-sandbox.sh: missing command after --" >&2
    usage >&2
    exit 2
fi

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

command -v dbus-run-session >/dev/null 2>&1 || {
    echo "ext-sandbox.sh: dbus-run-session not found on PATH" >&2
    exit 127
}
if [ "$XVFB" -eq 1 ]; then
    command -v xvfb-run >/dev/null 2>&1 || {
        echo "ext-sandbox.sh: --xvfb requested but xvfb-run not found on PATH" >&2
        exit 127
    }
fi
if [ "$KEYRING" = unlocked ] || [ "$KEYRING" = locked ]; then
    command -v gnome-keyring-daemon >/dev/null 2>&1 || {
        echo "ext-sandbox.sh: --keyring=$KEYRING requires gnome-keyring-daemon" >&2
        exit 127
    }
fi
if [ "$KEYRING" = locked ]; then
    command -v gdbus >/dev/null 2>&1 || {
        echo "ext-sandbox.sh: --keyring=locked requires gdbus" >&2
        exit 127
    }
fi
if [ "$KEYRING" = absent ] && [ ! -f "$HERE/ext-noservice.conf" ]; then
    echo "ext-sandbox.sh: missing $HERE/ext-noservice.conf" >&2
    exit 2
fi

if [ -n "$KEEP" ]; then
    mkdir -p "$KEEP" || exit 1
    Q="$(cd "$KEEP" && pwd)"
else
    Q="$(mktemp -d /tmp/wgqa-sb.XXXXXX)" || exit 1
fi
RT="$(mktemp -d /tmp/wgqa-rt.XXXXXX)" || exit 1
chmod 700 "$RT"
mkdir -p "$Q/home" "$Q/config" "$Q/data" "$Q/cache" "$Q/cwd"

# Build ancestor PID exclusion set so the reaper can never kill itself or callers.
declare -A EXCLUDE_PIDS=()
EXCLUDE_PIDS[1]=1
cur_pid="$$"
while [ -n "$cur_pid" ] && [ "$cur_pid" -gt 1 ] 2>/dev/null; do
    [ -n "${EXCLUDE_PIDS[$cur_pid]:-}" ] && break
    EXCLUDE_PIDS["$cur_pid"]=1
    stat_file="/proc/${cur_pid}/stat"
    [ -r "$stat_file" ] || break
    stat_line="$(cat "$stat_file" 2>/dev/null || true)"
    [ -n "$stat_line" ] || break
    after_comm="${stat_line##*) }"
    ppid="${after_comm#* }"
    ppid="${ppid%% *}"
    [ -n "$ppid" ] && [ "$ppid" -gt 0 ] 2>/dev/null || break
    cur_pid="$ppid"
done

find_rt_pids() {
    local rt="$1"
    local d pid
    for d in /proc/[0-9]*; do
        pid="${d#/proc/}"
        [ -n "${EXCLUDE_PIDS[$pid]:-}" ] && continue
        [ -O "$d" ] || continue
        [ -r "$d/environ" ] || continue
        if { grep -qzFx "XDG_RUNTIME_DIR=$rt" "$d/environ"; } 2>/dev/null; then
            printf '%s\n' "$pid"
        fi
    done
}

REAPED=0
reap_sandbox() {
    [ "$REAPED" -eq 0 ] || return 0
    REAPED=1

    if [[ "$RT" =~ ^/tmp/wgqa-rt\.[A-Za-z0-9._-]+$ ]]; then
        local -a pids=()
        mapfile -t pids < <(find_rt_pids "$RT")
        if [ ${#pids[@]} -gt 0 ]; then
            kill -TERM "${pids[@]}" 2>/dev/null || true
            local _i
            for _i in $(seq 1 15); do
                mapfile -t pids < <(find_rt_pids "$RT")
                [ ${#pids[@]} -eq 0 ] && break
                sleep 0.1
            done
            if [ ${#pids[@]} -gt 0 ]; then
                kill -KILL "${pids[@]}" 2>/dev/null || true
                sleep 0.2
            fi
        fi

        local mnt
        while IFS= read -r mnt; do
            [ -n "$mnt" ] || continue
            if command -v fusermount3 >/dev/null 2>&1; then
                fusermount3 -u "$mnt" 2>/dev/null || fusermount3 -uz "$mnt" 2>/dev/null || true
            elif command -v fusermount >/dev/null 2>&1; then
                fusermount -u "$mnt" 2>/dev/null || fusermount -uz "$mnt" 2>/dev/null || true
            fi
        done < <(awk -v p="${RT}/" 'index($2, p) == 1 { print $2 }' /proc/mounts 2>/dev/null | sort -r)

        rm -rf "$RT"
    fi

    if [ -z "$KEEP" ] && [[ "$Q" =~ ^/tmp/wgqa-sb\.[A-Za-z0-9._-]+$ ]]; then
        rm -rf "$Q"
    fi
}
trap reap_sandbox EXIT INT TERM

# Discover GNOME Shell typelib and shared-library directories without clobbering existing paths.
NEW_GI_TYPELIB_PATH="${GI_TYPELIB_PATH:-}"
NEW_LD_LIBRARY_PATH="${LD_LIBRARY_PATH:-}"
SHEW_TYPELIB="$(find /usr/lib /usr/lib64 -maxdepth 4 -name 'Shew-*.typelib' 2>/dev/null | head -n 1 || true)"
if [ -n "$SHEW_TYPELIB" ]; then
    SHEW_DIR="$(dirname "$SHEW_TYPELIB")"
    NEW_GI_TYPELIB_PATH="${SHEW_DIR}${NEW_GI_TYPELIB_PATH:+:$NEW_GI_TYPELIB_PATH}"
    SHELL_LIB_DIR="$SHEW_DIR"
    if [ "$(basename "$SHEW_DIR")" = "girepository-1.0" ]; then
        SHELL_LIB_DIR="$(dirname "$SHEW_DIR")"
        NEW_GI_TYPELIB_PATH="${SHELL_LIB_DIR}:${NEW_GI_TYPELIB_PATH}"
    fi
    NEW_LD_LIBRARY_PATH="${SHELL_LIB_DIR}${NEW_LD_LIBRARY_PATH:+:$NEW_LD_LIBRARY_PATH}"
fi

BUS=(dbus-run-session)
if [ "$KEYRING" = absent ]; then
    BUS=(dbus-run-session "--config-file=$HERE/ext-noservice.conf")
fi

read -r -d '' INNER <<'EOF' || true
set -u
if [ "$WG_KEYRING" = unlocked ] || [ "$WG_KEYRING" = locked ]; then
    printf 'qa-sandbox\n' | gnome-keyring-daemon --unlock --components=secrets >/dev/null 2>&1
    ready=0
    if command -v gdbus >/dev/null 2>&1; then
        for _i in $(seq 1 50); do
            owner_out="$(gdbus call --session \
                --dest org.freedesktop.DBus \
                --object-path /org/freedesktop/DBus \
                --method org.freedesktop.DBus.NameHasOwner \
                org.freedesktop.secrets 2>/dev/null || true)"
            case "$owner_out" in
                *true*)
                    ready=1
                    break
                    ;;
            esac
            sleep 0.1
        done
    else
        sleep 1
        ready=1
    fi
    if [ "$ready" -ne 1 ]; then
        echo "ext-sandbox.sh: org.freedesktop.secrets did not become ready" >&2
        exit 1
    fi
fi

if [ "$WG_KEYRING" = locked ]; then
    coll="/org/freedesktop/secrets/collection/login"
    alias_out="$(gdbus call --session \
        --dest org.freedesktop.secrets \
        --object-path /org/freedesktop/secrets \
        --method org.freedesktop.Secret.Service.ReadAlias \
        default 2>/dev/null || true)"
    case "$alias_out" in
        *"'/org/freedesktop/secrets/collection/"*"'"*)
            parsed="${alias_out#*\'}"
            parsed="${parsed%%\'*}"
            [ -n "$parsed" ] && coll="$parsed"
            ;;
    esac

    if ! gdbus call --session \
        --dest org.freedesktop.secrets \
        --object-path /org/freedesktop/secrets \
        --method org.freedesktop.Secret.Service.Lock \
        "[objectpath '$coll']" >/dev/null 2>&1; then
        echo "ext-sandbox.sh: failed to lock keyring collection $coll" >&2
        exit 1
    fi

    locked_state="$(gdbus call --session \
        --dest org.freedesktop.secrets \
        --object-path "$coll" \
        --method org.freedesktop.DBus.Properties.Get \
        org.freedesktop.Secret.Collection Locked 2>/dev/null || true)"
    case "$locked_state" in
        *true*) ;;
        *)
            echo "ext-sandbox.sh: collection $coll did not report Locked=true (got: $locked_state)" >&2
            exit 1
            ;;
    esac
fi

exec "$@"
EOF

RUN=("${BUS[@]}" -- bash -c "$INNER" ext-sandbox "$@")
if [ "$XVFB" -eq 1 ]; then
    RUN=(xvfb-run -a -s "-screen 0 ${WG_SCREEN:-1280x900x24}" "${RUN[@]}")
fi

ENV_ARGS=(
    -u WAYLAND_DISPLAY
    -u DBUS_SESSION_BUS_ADDRESS
)
if [ "$XVFB" -eq 0 ]; then
    ENV_ARGS+=(-u DISPLAY)
fi
ENV_ARGS+=(
    "HOME=$Q/home"
    "XDG_CONFIG_HOME=$Q/config"
    "XDG_DATA_HOME=$Q/data"
    "XDG_CACHE_HOME=$Q/cache"
    "XDG_RUNTIME_DIR=$RT"
    "GSETTINGS_BACKEND=$GS"
    "GDK_BACKEND=x11"
    "NO_AT_BRIDGE=1"
    "GIO_USE_VFS=local"
    "WG_KEYRING=$KEYRING"
    "WG_SANDBOX=$Q"
)
if [ -n "$NEW_GI_TYPELIB_PATH" ]; then
    ENV_ARGS+=("GI_TYPELIB_PATH=$NEW_GI_TYPELIB_PATH")
fi
if [ -n "$NEW_LD_LIBRARY_PATH" ]; then
    ENV_ARGS+=("LD_LIBRARY_PATH=$NEW_LD_LIBRARY_PATH")
fi

# Use --foreground so timeout does not create a background process group on a
# controlling PTY (which causes xvfb-run's `stty size` to stop on SIGTTOU);
# reap_sandbox cleans up every descendant carrying XDG_RUNTIME_DIR=$RT.
if [ "$XVFB" -eq 1 ] && [ -t 0 ]; then
    env "${ENV_ARGS[@]}" timeout --foreground -k 5 "${WG_TIMEOUT:-180}" "${RUN[@]}" </dev/null
    rc=$?
else
    env "${ENV_ARGS[@]}" timeout --foreground -k 5 "${WG_TIMEOUT:-180}" "${RUN[@]}"
    rc=$?
fi

reap_sandbox
exit "$rc"
