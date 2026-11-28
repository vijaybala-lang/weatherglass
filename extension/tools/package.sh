#!/usr/bin/env bash
# tools/package.sh — build the extensions.gnome.org upload zip.
#
#   tools/package.sh            rebuild locales, assemble dist/, run the
#                               review sanity checks, zip it
#
# Output: dist/<uuid>.zip — the file to upload. Fails loudly (exit 1) on
# anything EGO review dislikes: stale app names, absolute paths, a schema
# id that doesn't match the uuid, missing catalogs.

set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD
fail() { echo "package: FAIL: $*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

# cheapest gate first: every module must parse (and must EXIST)
if SYNTAX=$(gjs -m tools/syntax-check.mjs 2>&1); then :; fi
if grep -q FAILED <<<"$SYNTAX"; then
    echo "$SYNTAX" >&2
    fail 'syntax check failed'
fi

UUID=$(python3 -c "import json;print(json.load(open('metadata.json'))['uuid'])") \
    || fail 'metadata.json unreadable'
SCHEMA=$(python3 -c "import json;print(json.load(open('metadata.json'))['settings-schema'])")
[[ "$SCHEMA" == "org.gnome.shell.extensions.${UUID%@*}" ]] \
    || fail "settings-schema '$SCHEMA' does not match uuid '$UUID' (EGO requires org.gnome.shell.extensions.<first uuid part>)"
python3 -c "import json,sys; v=json.load(open('metadata.json'))['version']; sys.exit(0 if isinstance(v,int) else 1)" \
    || fail 'metadata version must be an integer for EGO update diffing'
# the upload validator demands every one of these — check them locally
python3 - <<'EOF' || exit 1
import json, sys
md = json.load(open('metadata.json'))
missing = [k for k in ('uuid', 'name', 'description', 'shell-version',
                       'version', 'url') if k not in md]
if missing:
    sys.exit(f"package: FAIL: metadata.json missing {missing} (EGO validator requires them)")
if not md['url'].startswith('https://'):
    sys.exit('package: FAIL: metadata url must be https')
EOF
[[ $? == 0 ]] || exit 1

have zip || fail 'zip not found'

echo "==> schema"
glib-compile-schemas schemas/

echo "==> locales"
tools/i18n-build.sh >/dev/null

echo "==> assembling dist/$UUID"
rm -rf dist
mkdir -p "dist/$UUID/schemas"
cp metadata.json extension.js prefs.js menu.js chart.js sky.js painter.js \
   ink-policy.js theme.js \
   weather.js aqi.js aqi-client.js aqi-secret.js aqi-view.js \
   moon.js animation.js stylesheet.css README.md LICENSE \
   "dist/$UUID/"
cp schemas/"$SCHEMA".gschema.xml "dist/$UUID/schemas/"
# EGO-P-006: ship XML ONLY. EGO compiles schemas itself (server-side at
# serve time; the Extensions app compiles locally on install), so a shipped
# gschemas.compiled is a review warning. This supersedes #53's shipping
# decision: gnome-shell never compiles at login -- CLI installs compile via
# ./install.sh (or the step in the release skill). The compile in package.sh
# still runs: it validates the XML, it just no longer ships its output.
cp -r locale "dist/$UUID/"

echo "==> sanity checks"
grep -rl "animated-weather" "dist/$UUID" \
    && fail 'old app name present in dist (see list above)'
if grep -rn "/home/\|/tmp/\|/usr/share" dist/"$UUID"/*.js \
        | grep -v "gnome-shell"; then
    fail 'absolute paths found in shipped JS'
fi
need=(metadata.json extension.js prefs.js stylesheet.css schemas/"$SCHEMA".gschema.xml LICENSE)
for f in "${need[@]}"; do
    [[ -f "dist/$UUID/$f" ]] || fail "missing $f"
done
# EGO-P-006: a compiled schema in the zip is a review warning, full stop
[[ -f "dist/$UUID/schemas/gschemas.compiled" ]] \
    && fail 'ships gschemas.compiled (EGO-P-006: 45+ packages compile it themselves)'
[[ -f "dist/$UUID/schemas/$SCHEMA.gschema.xml" ]] || fail 'schema xml name mismatch'
missing=0
while read -r lang; do
    [[ -f "dist/$UUID/locale/$lang/LC_MESSAGES/$UUID.mo" ]] \
        || { echo "  missing catalog: $lang" >&2; missing=1; }
done < po/LINGUAS
[[ $missing == 0 ]] || fail 'locale catalogs missing'

echo "==> zipping (flat: extension.js at the archive root — EGO's validator
##     rejects a uuid-folder layout with 'Missing extension.js')"
(cd "dist/$UUID" && zip -qr "../$UUID.zip" metadata.json extension.js prefs.js \
   menu.js chart.js sky.js painter.js ink-policy.js theme.js weather.js \
   aqi.js aqi-client.js aqi-secret.js aqi-view.js moon.js animation.js \
   stylesheet.css README.md LICENSE schemas locale)
# the validator greps for a root-level extension.js — assert it's really flat
unzip -l "dist/$UUID.zip" | awk '$4 == "extension.js"' | grep -q . \
    || fail 'zip has extension.js at a nested path — EGO rejects that'
FILES=$(unzip -l "dist/$UUID.zip" | tail -1 | awk '{print $2}')
echo "done: dist/$UUID.zip  ($(du -h "dist/$UUID.zip" | cut -f1), $FILES files)"

if [[ "${1:-}" != "--fast" ]]; then
    # the zip itself must install + boot, not just the directory tree
    echo "==> zipcheck (gnome-extensions install + headless boot + paint)"
    tools/zipcheck.sh
else
    echo "==> zipcheck skipped (--fast) — run tools/zipcheck.sh before uploading"
fi
echo "upload this at https://extensions.gnome.org/upload/ — the site asks"
echo "for name/description/screenshots; keep metadata version bumped per upload."
