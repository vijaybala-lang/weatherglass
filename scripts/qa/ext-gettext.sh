#!/usr/bin/env bash
# scripts/qa/ext-gettext.sh — User-space GNU gettext bootstrap for worker hosts.
#
# Usage:
#   eval "$("$REPO/scripts/qa/ext-gettext.sh" "$FLOCKIT_SCRATCH_DIR/gettext")"
#
# Behavior:
#   - If xgettext, msgmerge and msgfmt are already runnable on PATH: print nothing
#     and exit 0.
#   - Otherwise download the 'gettext' deb via `apt-get download gettext` into <dir>,
#     extract it with `dpkg -x`, verify xgettext/msgmerge/msgfmt run, and print
#     exactly two shell `export` lines (PATH and LD_LIBRARY_PATH) to stdout.
#   - All diagnostic output goes to stderr so stdout stays safe for `eval`.
#   - Fails loudly if real gettext cannot be provisioned; never installs a no-op shim.

set -uo pipefail

usage() {
    cat <<'EOF' >&2
Usage: scripts/qa/ext-gettext.sh <dir>

Bootstraps real GNU gettext (xgettext, msgmerge, msgfmt) in user space when
missing from PATH, printing two `export` lines (PATH and LD_LIBRARY_PATH)
suitable for `eval`.
EOF
}

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
    usage
    exit 0
fi

# If all three GNU gettext tools are already runnable on PATH, emit nothing.
if command -v xgettext >/dev/null 2>&1 \
    && command -v msgmerge >/dev/null 2>&1 \
    && command -v msgfmt >/dev/null 2>&1 \
    && xgettext --version >/dev/null 2>&1 \
    && msgmerge --version >/dev/null 2>&1 \
    && msgfmt --version >/dev/null 2>&1; then
    exit 0
fi

if [ $# -ne 1 ] || [ -z "${1:-}" ]; then
    echo "ext-gettext.sh: gettext tools are missing from PATH; pass a target <dir>" >&2
    usage
    exit 2
fi

DIR="$1"
mkdir -p "$DIR" || {
    echo "ext-gettext.sh: failed to create directory: $DIR" >&2
    exit 1
}
DIR="$(cd "$DIR" && pwd)"

find_lib_dir() {
    local root="$1"
    local so_path
    so_path="$(find "$root" -type f -name 'libgettextsrc*.so*' 2>/dev/null | head -n 1 || true)"
    [ -n "$so_path" ] || return 1
    dirname "$so_path"
}

verify_extracted() {
    local bin_dir="$1"
    local lib_dir="$2"
    local tool
    for tool in xgettext msgmerge msgfmt; do
        [ -x "$bin_dir/$tool" ] || return 1
    done
    local run_ld="$lib_dir${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
    for tool in xgettext msgmerge msgfmt; do
        PATH="$bin_dir:$PATH" LD_LIBRARY_PATH="$run_ld" "$bin_dir/$tool" --version >/dev/null 2>&1 || return 1
    done
    return 0
}

emit_exports() {
    local bin_dir="$1"
    local lib_dir="$2"
    local q_bin q_lib
    q_bin="$(printf '%q' "$bin_dir")"
    q_lib="$(printf '%q' "$lib_dir")"
    printf 'export PATH=%s${PATH:+":$PATH"}\n' "$q_bin"
    printf 'export LD_LIBRARY_PATH=%s${LD_LIBRARY_PATH:+":$LD_LIBRARY_PATH"}\n' "$q_lib"
}

BIN_DIR="$DIR/usr/bin"

# Reuse an existing verified extraction in <dir> to avoid redundant downloads.
if LIB_DIR="$(find_lib_dir "$DIR")" && verify_extracted "$BIN_DIR" "$LIB_DIR"; then
    emit_exports "$BIN_DIR" "$LIB_DIR"
    exit 0
fi

command -v apt-get >/dev/null 2>&1 || {
    echo "ext-gettext.sh: apt-get not found; cannot download gettext into $DIR" >&2
    exit 1
}
command -v dpkg >/dev/null 2>&1 || {
    echo "ext-gettext.sh: dpkg not found; cannot extract gettext into $DIR" >&2
    exit 1
}

if ! ( cd "$DIR" && rm -f gettext_*.deb && apt-get download gettext ) >&2; then
    echo "ext-gettext.sh: 'apt-get download gettext' failed" >&2
    exit 1
fi

DEB="$(find "$DIR" -maxdepth 1 -type f -name 'gettext_*.deb' | sort | tail -n 1 || true)"
if [ -z "$DEB" ] || [ ! -f "$DEB" ]; then
    echo "ext-gettext.sh: no gettext_*.deb found in $DIR after apt-get download" >&2
    exit 1
fi

if ! dpkg -x "$DEB" "$DIR" >&2; then
    echo "ext-gettext.sh: 'dpkg -x $DEB $DIR' failed" >&2
    exit 1
fi

LIB_DIR="$(find_lib_dir "$DIR" || true)"
if [ -z "$LIB_DIR" ]; then
    echo "ext-gettext.sh: libgettextsrc shared library not found under $DIR after extraction" >&2
    exit 1
fi

if ! verify_extracted "$BIN_DIR" "$LIB_DIR"; then
    echo "ext-gettext.sh: extracted gettext binaries failed verification in $BIN_DIR (LD_LIBRARY_PATH=$LIB_DIR)" >&2
    # Run once with stderr visible so the caller sees any missing library or loader error.
    LD_LIBRARY_PATH="$LIB_DIR${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" "$BIN_DIR/xgettext" --version >&2 || true
    exit 1
fi

emit_exports "$BIN_DIR" "$LIB_DIR"
exit 0
