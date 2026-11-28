#!/usr/bin/env bash
# scripts/qa/ext-shell-cards.sh — Worker-safe T2 card harness wrapper.
#
# Usage:
#   scripts/qa/ext-shell-cards.sh bless <out> <slug...|all>
#   scripts/qa/ext-shell-cards.sh check <out> <slug...|all>
#   scripts/qa/ext-shell-cards.sh diff --base <ref> [--manifest <file>] [--head <ref>] <out> [slug...|all]
#
# Guarantees:
#   - Always renders inside a throwaway copy of extension/ under /tmp (never the worktree).
#   - Serializes host-wide with flock /tmp/opencode/wg-shell.lock.
#   - Exports a short private XDG_RUNTIME_DIR under /tmp and reaps ONLY processes
#     carrying that runtime dir plus its FUSE mounts afterwards.
#   - Delegates the headless shell launch exclusively to tools/shell-golden.sh.

set -uo pipefail

# Unset inherited XDG_RUNTIME_DIR so parent/reaper never carries a target runtime dir.
unset XDG_RUNTIME_DIR

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
DEFAULT_MANIFEST="$HERE/ext-golden-manifest-108.txt"

usage() {
    cat <<'EOF'
Usage:
  scripts/qa/ext-shell-cards.sh [--repo <dir>] bless <out> <slug...|all>
  scripts/qa/ext-shell-cards.sh [--repo <dir>] check <out> <slug...|all>
  scripts/qa/ext-shell-cards.sh [--repo <dir>] diff --base <ref> [--manifest <file>] [--head <ref>] <out> [slug...|all]

Subcommands:
  bless   Render slugs into a throwaway copy of extension/ and grade structurally:
          no 'fatal' in wg-probe.json.final, one PNG per slug, zero 'JS ERROR' lines
          in the nested shell log.
  check   Render slugs into a throwaway copy of extension/ and compare against the
          checked-in goldens in that copy (host-gated on GNOME 51.1; foreign shells
          differ by environment).
  diff    Render <base> and HEAD (worktree by default, or --head <ref>) on this host
          and compare every slug with extension/tools/shot-diff. Exits 0 only if:
            - changed set equals the manifest's [rebless] block
            - HEAD-only set equals the manifest's [new] block
            - no slugs disappeared and every other slug is identical
          Prints the three sets (changed, new, identical).
EOF
}

# Build ancestor PID exclusion set so the reaper can never touch callers.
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

reap_rt() {
    local rt="$1"
    [ -n "$rt" ] || return 0
    [[ "$rt" =~ ^/tmp/wgqa-rt\.[A-Za-z0-9._-]+$ ]] || {
        echo "ext-shell-cards.sh: refusing to reap unsafe runtime dir: $rt" >&2
        return 2
    }

    local -a pids=()
    mapfile -t pids < <(find_rt_pids "$rt")
    if [ ${#pids[@]} -gt 0 ]; then
        kill -TERM "${pids[@]}" 2>/dev/null || true
        local _i
        for _i in $(seq 1 15); do
            mapfile -t pids < <(find_rt_pids "$rt")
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
    done < <(awk -v p="${rt}/" 'index($2, p) == 1 { print $2 }' /proc/mounts 2>/dev/null | sort -r)

    rm -rf "$rt"
}

ACTIVE_RT=""
WORK=""
cleanup() {
    if [ -n "$ACTIVE_RT" ]; then
        reap_rt "$ACTIVE_RT" || true
        ACTIVE_RT=""
    fi
    if [ -n "$WORK" ] && [[ "$WORK" =~ ^/tmp/wgqa-cards\.[A-Za-z0-9._-]+$ ]]; then
        rm -rf "$WORK"
        WORK=""
    fi
}
trap cleanup EXIT INT TERM

copy_worktree_extension() {
    local dest="$1"
    mkdir -p "$dest" || return 1
    tar -C "$REPO/extension" --exclude='./tools/out' -cf - . | tar -C "$dest" -xf -
}

copy_ref_extension() {
    local ref="$1"
    local parent_dir="$2"
    mkdir -p "$parent_dir" || return 1
    git -C "$REPO" archive "$ref" extension | tar -C "$parent_dir" -xf -
}

run_golden_in_copy() {
    local ext_copy="$1"
    local out_dir="$2"
    local verb="$3"
    shift 3
    local -a slugs=("$@")

    case "$ext_copy" in
        /tmp/wgqa-cards.*) ;;
        *)
            echo "ext-shell-cards.sh: refusing non-throwaway extension dir: $ext_copy" >&2
            return 2
            ;;
    esac

    mkdir -p "$out_dir" /tmp/opencode || return 1
    out_dir="$(cd "$out_dir" && pwd)"

    local rt
    rt="$(mktemp -d /tmp/wgqa-rt.XXXXXX)" || return 1
    chmod 700 "$rt"
    ACTIVE_RT="$rt"

    local rc=0
    (
        cd "$ext_copy" || exit 2
        XDG_RUNTIME_DIR="$rt" \
        WG_PROBE_OUT="$out_dir/wg-probe.json" \
        WG_PROBE_PNG="$out_dir/cards" \
        WG_PROBE_PNG_FILE="$out_dir/probe.png" \
        WG_PROBE_SRC="$out_dir/src" \
        WG_DIFF_OUT="$out_dir/diffs" \
        WG_CARD_VERB="$verb" \
            flock /tmp/opencode/wg-shell.lock bash -c '
                bash tools/shell-golden.sh card "$WG_CARD_VERB" "$@"
                rc=$?
                if [ -f /tmp/opencode/wg-nested.log ]; then
                    cp /tmp/opencode/wg-nested.log "$WG_PROBE_OUT.nested.log" 2>/dev/null || true
                fi
                if [ "$WG_CARD_VERB" = check ]; then
                    mkdir -p "$WG_DIFF_OUT"
                    if [ "$#" -eq 1 ] && [ "$1" = all ]; then
                        for f in /tmp/opencode/wg-card-diff-*.png; do
                            [ -e "$f" ] && mv "$f" "$WG_DIFF_OUT/" 2>/dev/null || true
                        done
                    else
                        for s in "$@"; do
                            f="/tmp/opencode/wg-card-diff-${s}.png"
                            [ -e "$f" ] && mv "$f" "$WG_DIFF_OUT/" 2>/dev/null || true
                        done
                    fi
                fi
                exit "$rc"
            ' ext-shell-cards "${slugs[@]}"
    ) > "$out_dir/run.log" 2>&1
    rc=$?

    reap_rt "$rt" || true
    ACTIVE_RT=""
    return "$rc"
}

grade_structural() {
    local out_dir="$1"
    shift
    python3 - "$out_dir" "$@" <<'PY'
import json
import os
import sys

out_dir = sys.argv[1]
req_slugs = sys.argv[2:]
report_path = os.path.join(out_dir, "wg-probe.json.final")
nested_log = os.path.join(out_dir, "wg-probe.json.nested.log")
cards_dir = os.path.join(out_dir, "cards")

errors = []

if not os.path.isfile(report_path):
    errors.append(f"missing final probe report: {report_path}")
    report = None
else:
    try:
        with open(report_path, "r", encoding="utf-8") as fh:
            report = json.load(fh)
    except Exception as exc:
        errors.append(f"unparseable probe report {report_path}: {exc}")
        report = None

expected_slugs = []
if report is not None:
    if "fatal" in report:
        errors.append(f"probe report contains fatal error: {report['fatal']}")
    cards = report.get("cards")
    if not isinstance(cards, dict) or len(cards) == 0:
        errors.append("probe report has missing or empty 'cards' registry")
    else:
        if len(req_slugs) == 1 and req_slugs[0] == "all":
            expected_slugs = sorted(cards.keys())
        else:
            seen = set()
            for slug in req_slugs:
                if slug not in seen:
                    seen.add(slug)
                    expected_slugs.append(slug)

if not expected_slugs and not errors:
    errors.append("resolved zero expected slugs")

actual_pngs = set()
if os.path.isdir(cards_dir):
    for entry in os.listdir(cards_dir):
        if entry.endswith(".png"):
            actual_pngs.add(entry[:-4])
else:
    errors.append(f"missing cards directory: {cards_dir}")

missing_pngs = []
empty_pngs = []
for slug in expected_slugs:
    p = os.path.join(cards_dir, f"{slug}.png")
    if not os.path.isfile(p):
        missing_pngs.append(slug)
    elif os.path.getsize(p) == 0:
        empty_pngs.append(slug)

if missing_pngs:
    errors.append(f"missing PNG(s) for {len(missing_pngs)} slug(s): {', '.join(missing_pngs)}")
if empty_pngs:
    errors.append(f"empty PNG(s) for {len(empty_pngs)} slug(s): {', '.join(empty_pngs)}")

extra_pngs = sorted(actual_pngs - set(expected_slugs))
if expected_slugs and extra_pngs:
    errors.append(f"unexpected extra PNG(s): {', '.join(extra_pngs)}")

js_error_lines = []
if not os.path.isfile(nested_log):
    errors.append(f"missing nested shell log: {nested_log}")
else:
    with open(nested_log, "r", encoding="utf-8", errors="replace") as fh:
        for idx, line in enumerate(fh, 1):
            if "JS ERROR" in line:
                js_error_lines.append(f"L{idx}: {line.rstrip()}")

if js_error_lines:
    preview = "; ".join(js_error_lines[:5])
    errors.append(f"{len(js_error_lines)} 'JS ERROR' line(s) in nested log ({preview})")

if errors:
    for err in errors:
        print(f"STRUCTURAL FAIL: {err}", file=sys.stderr)
    sys.exit(1)

print(f"structural: OK ({len(expected_slugs)} PNGs, 0 fatal, 0 JS ERROR)")
PY
}

compare_renders() {
    local base_cards="$1"
    local head_cards="$2"
    local manifest_path="$3"
    local diff_dir="$4"
    local shot_diff="$5"
    local threshold="$6"

    mkdir -p "$diff_dir"
    python3 - "$base_cards" "$head_cards" "$manifest_path" "$diff_dir" "$shot_diff" "$threshold" <<'PY'
import os
import subprocess
import sys

base_cards, head_cards, manifest_path, diff_dir, shot_diff, threshold = sys.argv[1:7]

def parse_manifest(path):
    rebless = set()
    new_set = set()
    section = None
    with open(path, "r", encoding="utf-8") as fh:
        for lineno, raw in enumerate(fh, 1):
            line = raw.strip()
            if not line:
                continue
            if line.startswith("#"):
                low = line.lower()
                if "[rebless]" in low or low == "# rebless":
                    section = "rebless"
                elif "[new]" in low or low == "# new":
                    section = "new"
                continue
            if section == "rebless":
                rebless.add(line)
            elif section == "new":
                new_set.add(line)
            else:
                raise ValueError(f"{path}:{lineno}: slug '{line}' appears before a # [rebless] or # [new] header")
    return rebless, new_set

def list_png_slugs(directory):
    if not os.path.isdir(directory):
        raise ValueError(f"cards directory missing: {directory}")
    return {f[:-4] for f in os.listdir(directory) if f.endswith(".png")}

try:
    expected_rebless, expected_new = parse_manifest(manifest_path)
    base_slugs = list_png_slugs(base_cards)
    head_slugs = list_png_slugs(head_cards)
except Exception as exc:
    print(f"diff: error: {exc}", file=sys.stderr)
    sys.exit(2)

only_in_head = sorted(head_slugs - base_slugs)
only_in_base = sorted(base_slugs - head_slugs)
common = sorted(base_slugs & head_slugs)

changed = []
identical = []
hard_errors = []

for slug in common:
    b_png = os.path.join(base_cards, f"{slug}.png")
    h_png = os.path.join(head_cards, f"{slug}.png")
    sheet = os.path.join(diff_dir, f"{slug}.png")
    proc = subprocess.run(
        [shot_diff, b_png, h_png, "--max-changed", "0", "--threshold", str(threshold), "--out", sheet],
        capture_output=True,
        text=True,
    )
    out = (proc.stdout or "") + (proc.stderr or "")
    if proc.returncode == 2:
        hard_errors.append(f"{slug}: shot-diff error: {out.strip()}")
    elif proc.returncode != 0 or "sizes differ:" in out:
        changed.append(slug)
    else:
        identical.append(slug)
        if os.path.exists(sheet):
            try:
                os.remove(sheet)
            except OSError:
                pass

def fmt_set(name, items):
    print(f"{name} ({len(items)}):")
    if items:
        for item in items:
            print(f"  {item}")
    else:
        print("  (none)")

fmt_set("changed", changed)
fmt_set("new", only_in_head)
fmt_set("identical", identical)
if only_in_base:
    fmt_set("removed", only_in_base)

if hard_errors:
    for err in hard_errors:
        print(f"DIFF ERROR: {err}", file=sys.stderr)
    sys.exit(2)

changed_set = set(changed)
new_set = set(only_in_head)
mismatches = []

unexpected_changed = sorted(changed_set - expected_rebless)
missing_changed = sorted(expected_rebless - changed_set)
unexpected_new = sorted(new_set - expected_new)
missing_new = sorted(expected_new - new_set)

if unexpected_changed:
    mismatches.append(f"unexpected changed ({len(unexpected_changed)}): {', '.join(unexpected_changed)}")
if missing_changed:
    mismatches.append(f"expected rebless slugs that did not change ({len(missing_changed)}): {', '.join(missing_changed)}")
if unexpected_new:
    mismatches.append(f"unexpected HEAD-only slugs ({len(unexpected_new)}): {', '.join(unexpected_new)}")
if missing_new:
    mismatches.append(f"expected new slugs missing from HEAD ({len(missing_new)}): {', '.join(missing_new)}")
if only_in_base:
    mismatches.append(f"slugs removed vs base ({len(only_in_base)}): {', '.join(only_in_base)}")

if mismatches:
    print("diff: FAIL — rendered sets do not match manifest:", file=sys.stderr)
    for m in mismatches:
        print(f"  - {m}", file=sys.stderr)
    sys.exit(1)

print(f"diff: PASS (changed={len(changed)}, new={len(only_in_head)}, identical={len(identical)})")
PY
}

# Parse optional leading --repo <dir>
while [ $# -gt 0 ]; do
    case "$1" in
        --repo=*)
            REPO="$(cd "${1#*=}" && pwd)"
            shift
            ;;
        --repo)
            [ $# -ge 2 ] || { echo "ext-shell-cards.sh: --repo requires a directory" >&2; exit 2; }
            REPO="$(cd "$2" && pwd)"
            shift 2
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            break
            ;;
    esac
done

[ $# -ge 1 ] || { usage >&2; exit 2; }
SUBCMD="$1"
shift

command -v flock >/dev/null 2>&1 || { echo "ext-shell-cards.sh: flock not found on PATH" >&2; exit 127; }
command -v python3 >/dev/null 2>&1 || { echo "ext-shell-cards.sh: python3 not found on PATH" >&2; exit 127; }
[ -d "$REPO/extension" ] || { echo "ext-shell-cards.sh: missing extension/ under $REPO" >&2; exit 2; }

WORK="$(mktemp -d /tmp/wgqa-cards.XXXXXX)" || exit 1

case "$SUBCMD" in
    bless|check)
        [ $# -ge 2 ] || {
            echo "ext-shell-cards.sh: $SUBCMD requires <out> <slug...|all>" >&2
            usage >&2
            exit 2
        }
        OUT="$1"
        shift
        SLUGS=("$@")
        mkdir -p "$OUT" || exit 1
        OUT="$(cd "$OUT" && pwd)"

        copy_worktree_extension "$WORK/extension" || {
            echo "ext-shell-cards.sh: failed to copy $REPO/extension" >&2
            exit 1
        }

        run_golden_in_copy "$WORK/extension" "$OUT" "$SUBCMD" "${SLUGS[@]}"
        gold_rc=$?

        grade_structural "$OUT" "${SLUGS[@]}"
        struct_rc=$?

        echo "ext-shell-cards $SUBCMD: golden_rc=$gold_rc structural_rc=$struct_rc report=$OUT/wg-probe.json.final pngs=$OUT/cards log=$OUT/run.log nested=$OUT/wg-probe.json.nested.log"
        if [ "$gold_rc" -ne 0 ] || [ "$struct_rc" -ne 0 ]; then
            exit 1
        fi
        exit 0
        ;;

    diff)
        BASE_REF=""
        HEAD_REF=""
        MANIFEST="$DEFAULT_MANIFEST"
        POSITIONAL=()

        while [ $# -gt 0 ]; do
            case "$1" in
                --base=*)
                    BASE_REF="${1#*=}"
                    shift
                    ;;
                --base)
                    [ $# -ge 2 ] || { echo "ext-shell-cards.sh: --base requires a git ref" >&2; exit 2; }
                    BASE_REF="$2"
                    shift 2
                    ;;
                --head=*)
                    HEAD_REF="${1#*=}"
                    shift
                    ;;
                --head)
                    [ $# -ge 2 ] || { echo "ext-shell-cards.sh: --head requires a git ref" >&2; exit 2; }
                    HEAD_REF="$2"
                    shift 2
                    ;;
                --manifest=*)
                    MANIFEST="${1#*=}"
                    shift
                    ;;
                --manifest)
                    [ $# -ge 2 ] || { echo "ext-shell-cards.sh: --manifest requires a file path" >&2; exit 2; }
                    MANIFEST="$2"
                    shift 2
                    ;;
                -h|--help)
                    usage
                    exit 0
                    ;;
                -*)
                    echo "ext-shell-cards.sh: unknown diff option: $1" >&2
                    usage >&2
                    exit 2
                    ;;
                *)
                    POSITIONAL+=("$1")
                    shift
                    ;;
            esac
        done

        [ -n "$BASE_REF" ] || { echo "ext-shell-cards.sh: diff requires --base <ref>" >&2; usage >&2; exit 2; }
        [ ${#POSITIONAL[@]} -ge 1 ] || { echo "ext-shell-cards.sh: diff requires <out>" >&2; usage >&2; exit 2; }
        OUT="${POSITIONAL[0]}"
        if [ ${#POSITIONAL[@]} -gt 1 ]; then
            SLUGS=("${POSITIONAL[@]:1}")
        else
            SLUGS=(all)
        fi

        [ -f "$MANIFEST" ] || { echo "ext-shell-cards.sh: manifest not found: $MANIFEST" >&2; exit 2; }
        git -C "$REPO" rev-parse --verify "${BASE_REF}^{commit}" >/dev/null 2>&1 || {
            echo "ext-shell-cards.sh: invalid --base ref: $BASE_REF" >&2
            exit 2
        }
        if [ -n "$HEAD_REF" ]; then
            git -C "$REPO" rev-parse --verify "${HEAD_REF}^{commit}" >/dev/null 2>&1 || {
                echo "ext-shell-cards.sh: invalid --head ref: $HEAD_REF" >&2
                exit 2
            }
        fi
        SHOT_DIFF="$REPO/extension/tools/shot-diff"
        [ -x "$SHOT_DIFF" ] || { echo "ext-shell-cards.sh: missing executable $SHOT_DIFF" >&2; exit 2; }

        mkdir -p "$OUT/base" "$OUT/head" "$OUT/diffs" || exit 1
        OUT="$(cd "$OUT" && pwd)"

        copy_ref_extension "$BASE_REF" "$WORK/base" || {
            echo "ext-shell-cards.sh: failed to extract extension/ at $BASE_REF" >&2
            exit 1
        }
        if [ -n "$HEAD_REF" ]; then
            copy_ref_extension "$HEAD_REF" "$WORK/head" || {
                echo "ext-shell-cards.sh: failed to extract extension/ at $HEAD_REF" >&2
                exit 1
            }
        else
            copy_worktree_extension "$WORK/head/extension" || {
                echo "ext-shell-cards.sh: failed to copy worktree extension/" >&2
                exit 1
            }
        fi

        echo "==> Rendering base ($BASE_REF)..."
        run_golden_in_copy "$WORK/base/extension" "$OUT/base" bless "${SLUGS[@]}"
        base_rc=$?
        grade_structural "$OUT/base" "${SLUGS[@]}"
        base_struct_rc=$?
        if [ "$base_rc" -ne 0 ] || [ "$base_struct_rc" -ne 0 ]; then
            echo "ext-shell-cards diff: base render failed (golden_rc=$base_rc structural_rc=$base_struct_rc log=$OUT/base/run.log)" >&2
            exit 1
        fi

        echo "==> Rendering head (${HEAD_REF:-worktree})..."
        run_golden_in_copy "$WORK/head/extension" "$OUT/head" bless "${SLUGS[@]}"
        head_rc=$?
        grade_structural "$OUT/head" "${SLUGS[@]}"
        head_struct_rc=$?
        if [ "$head_rc" -ne 0 ] || [ "$head_struct_rc" -ne 0 ]; then
            echo "ext-shell-cards diff: head render failed (golden_rc=$head_rc structural_rc=$head_struct_rc log=$OUT/head/run.log)" >&2
            exit 1
        fi

        compare_renders \
            "$OUT/base/cards" \
            "$OUT/head/cards" \
            "$MANIFEST" \
            "$OUT/diffs" \
            "$SHOT_DIFF" \
            "${WG_SHELL_THRESHOLD:-8}"
        exit $?
        ;;

    *)
        echo "ext-shell-cards.sh: unknown subcommand '$SUBCMD' (expected bless|check|diff)" >&2
        usage >&2
        exit 2
        ;;
esac
