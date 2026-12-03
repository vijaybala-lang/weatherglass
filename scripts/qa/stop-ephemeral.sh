#!/usr/bin/env bash
# scripts/qa/stop-ephemeral.sh — Reap an ephemeral QA sandbox safely.
#
# Kills ONLY processes owned by the current user whose /proc/<pid>/environ
# carries the exact sandbox XDG_RUNTIME_DIR, excluding this script and all of
# its ancestor PIDs. Unmounts any leaked FUSE mounts (doc/gvfs) under that
# runtime directory and removes both the runtime directory and sandbox dir.
# Never runs unscoped pkill of gjs or gnome-shell.

set -uo pipefail

# Save then unset XDG_RUNTIME_DIR immediately so child commands spawned below
# cannot inherit the target sandbox runtime dir into their own /proc/environ.
ORIG_XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-}"
unset XDG_RUNTIME_DIR

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TARGET=""
KEEP_SANDBOX=0
QUIET=0

usage() {
    cat <<'EOF'
Usage: scripts/qa/stop-ephemeral.sh [options] [sandbox-dir | instance.env | /tmp/wgqa-rt.XXXXXX]

Options:
  --keep-sandbox   Reap processes, FUSE mounts and runtime dir, but keep sandbox files/logs
  --quiet          Suppress informational output
  -h, --help       Show this help text

If no positional target is given, resolves in order:
  1. $WG_QA_INSTANCE_ENV
  2. $WG_QA_SANDBOX/instance.env
  3. $FLOCKIT_SCRATCH_DIR/.wgqa-current-env
  4. $XDG_RUNTIME_DIR (only if matching /tmp/wgqa-rt.*)
EOF
}

while [ $# -gt 0 ]; do
    case "$1" in
        --keep-sandbox)
            KEEP_SANDBOX=1; shift ;;
        --quiet)
            QUIET=1; shift ;;
        -h|--help)
            usage; exit 0 ;;
        -*)
            echo "stop-ephemeral.sh: unknown option: $1" >&2
            usage >&2
            exit 2 ;;
        *)
            if [ -n "$TARGET" ]; then
                echo "stop-ephemeral.sh: unexpected extra argument: $1" >&2
                exit 2
            fi
            TARGET="$1"; shift ;;
    esac
done

log_info() {
    [ "$QUIET" -eq 0 ] && echo "[qa-reap] $*" >&2 || true
}

ENV_FILE=""
SANDBOX=""
RT=""
POINTER_FILE=""
[ -n "${FLOCKIT_SCRATCH_DIR:-}" ] && POINTER_FILE="${FLOCKIT_SCRATCH_DIR%/}/.wgqa-current-env"

if [ -z "$TARGET" ]; then
    if [ -n "${WG_QA_INSTANCE_ENV:-}" ] && [ -f "${WG_QA_INSTANCE_ENV}" ]; then
        TARGET="$WG_QA_INSTANCE_ENV"
    elif [ -n "${WG_QA_SANDBOX:-}" ] && [ -d "${WG_QA_SANDBOX}" ]; then
        TARGET="$WG_QA_SANDBOX"
    elif [ -n "$POINTER_FILE" ] && [ -f "$POINTER_FILE" ]; then
        TARGET="$(head -n 1 "$POINTER_FILE" | tr -d '\r\n')"
    elif [[ "$ORIG_XDG_RUNTIME_DIR" =~ ^/tmp/wgqa-rt\.[A-Za-z0-9._-]+$ ]]; then
        TARGET="$ORIG_XDG_RUNTIME_DIR"
    else
        log_info "no active sandbox target found; nothing to reap"
        exit 0
    fi
fi

if [[ "$TARGET" =~ ^/tmp/wgqa-rt\.[A-Za-z0-9._-]+$ ]]; then
    RT="$TARGET"
elif [ -d "$TARGET" ] && [ -f "$TARGET/instance.env" ]; then
    SANDBOX="$TARGET"
    ENV_FILE="$TARGET/instance.env"
elif [ -f "$TARGET" ]; then
    ENV_FILE="$TARGET"
elif [ -d "$TARGET" ]; then
    SANDBOX="$TARGET"
else
    # Target was already removed; clear stale pointer if it pointed here.
    if [ -n "$POINTER_FILE" ] && [ -f "$POINTER_FILE" ]; then
        cur="$(head -n 1 "$POINTER_FILE" | tr -d '\r\n')"
        [ "$cur" = "$TARGET" ] && rm -f "$POINTER_FILE"
    fi
    log_info "target already absent: $TARGET"
    exit 0
fi

if [ -n "$ENV_FILE" ] && [ -f "$ENV_FILE" ]; then
    parsed="$(env -i PATH="$PATH" bash -c '
        # shellcheck disable=SC1090
        source "$1" >/dev/null 2>&1 || exit 1
        printf "%s\n%s\n" "${WG_QA_SANDBOX:-}" "${XDG_RUNTIME_DIR:-}"
    ' _ "$ENV_FILE")" || {
        echo "stop-ephemeral.sh: failed to parse $ENV_FILE" >&2
        exit 2
    }
    parsed_sandbox="$(printf '%s\n' "$parsed" | sed -n '1p')"
    parsed_rt="$(printf '%s\n' "$parsed" | sed -n '2p')"
    [ -z "$SANDBOX" ] && SANDBOX="$parsed_sandbox"
    [ -z "$RT" ] && RT="$parsed_rt"
fi

# --- strict validation of runtime dir -----------------------------------------
if [ -n "$RT" ]; then
    if [[ ! "$RT" =~ ^/tmp/wgqa-rt\.[A-Za-z0-9._-]+$ ]] || [[ "$RT" == *..* ]]; then
        echo "stop-ephemeral.sh: refusing unsafe runtime dir: $RT" >&2
        exit 2
    fi
fi

# --- build ancestor exclusion set ($$ up to PID 1) ----------------------------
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
    # Everything after the final ')' starts with: state ppid ...
    after_comm="${stat_line##*) }"
    ppid="${after_comm#* }"
    ppid="${ppid%% *}"
    [ -n "$ppid" ] && [ "$ppid" -gt 0 ] 2>/dev/null || break
    cur_pid="$ppid"
done

find_sandbox_pids() {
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

# --- reap processes and FUSE mounts under $RT ---------------------------------
if [ -n "$RT" ]; then
    mapfile -t pids < <(find_sandbox_pids "$RT")
    if [ ${#pids[@]} -gt 0 ]; then
        log_info "sending SIGTERM to ${#pids[@]} sandbox process(es) for $RT"
        kill -TERM "${pids[@]}" 2>/dev/null || true
        for _ in $(seq 1 20); do
            mapfile -t pids < <(find_sandbox_pids "$RT")
            [ ${#pids[@]} -eq 0 ] && break
            sleep 0.1
        done
        if [ ${#pids[@]} -gt 0 ]; then
            log_info "sending SIGKILL to ${#pids[@]} remaining sandbox process(es) for $RT"
            kill -KILL "${pids[@]}" 2>/dev/null || true
            sleep 0.2
        fi
    fi

    # Unmount leaked doc / gvfs FUSE mounts (deepest first).
    while IFS= read -r mnt; do
        [ -n "$mnt" ] || continue
        log_info "unmounting leaked FUSE mount: $mnt"
        if command -v fusermount3 >/dev/null 2>&1; then
            fusermount3 -u "$mnt" 2>/dev/null || fusermount3 -uz "$mnt" 2>/dev/null || true
        elif command -v fusermount >/dev/null 2>&1; then
            fusermount -u "$mnt" 2>/dev/null || fusermount -uz "$mnt" 2>/dev/null || true
        fi
    done < <(awk -v prefix="${RT}/" 'index($2, prefix) == 1 { print $2 }' /proc/mounts 2>/dev/null | sort -r)

    if [ -e "$RT" ]; then
        rm -rf "$RT" || {
            echo "stop-ephemeral.sh: failed to remove $RT" >&2
            exit 1
        }
    fi
fi

# --- remove sandbox directory (only if marked by start-ephemeral.sh) ----------
if [ "$KEEP_SANDBOX" -eq 0 ] && [ -n "$SANDBOX" ] && [ -d "$SANDBOX" ]; then
    resolved_sandbox="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$SANDBOX")"
    resolved_home="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$HOME")"
    resolved_repo="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$REPO")"
    case "$resolved_sandbox" in
        /|"$resolved_home"|"$resolved_home/.config"|"$resolved_home/.config/"*|"$resolved_repo")
            echo "stop-ephemeral.sh: refusing to remove unsafe sandbox dir: $SANDBOX" >&2
            exit 2 ;;
    esac
    if [ -f "$SANDBOX/.wgqa-sandbox" ]; then
        rm -rf "$SANDBOX" || {
            echo "stop-ephemeral.sh: failed to remove $SANDBOX" >&2
            exit 1
        }
    else
        echo "stop-ephemeral.sh: refusing to remove unmarked directory (missing .wgqa-sandbox): $SANDBOX" >&2
        exit 2
    fi
fi

# Clear pointer file if it referred to the reaped env file.
if [ -n "$POINTER_FILE" ] && [ -f "$POINTER_FILE" ] && [ -n "$ENV_FILE" ]; then
    cur="$(head -n 1 "$POINTER_FILE" | tr -d '\r\n')"
    if [ "$cur" = "$ENV_FILE" ]; then
        rm -f "$POINTER_FILE"
    fi
fi

log_info "sandbox reaped cleanly"
exit 0
