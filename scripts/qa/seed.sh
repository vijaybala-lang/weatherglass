#!/usr/bin/env bash
# scripts/qa/seed.sh — Write a deterministic v2 config.json and optional v1
# cache.json into an ephemeral QA sandbox.
#
# Safety rule: NEVER writes to ~/.config/weatherglass or ~/.cache/weatherglass.

set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

SANDBOX=""
ENV_FILE=""
CONFIG_HOME=""
CACHE_HOME=""

PRESET="default"
CITIES_JSON=""
EMPTY_CITIES=0
ACTIVE_CITY=""
UNITS=""
HOUR_FORMAT=""
REFRESH_MINUTES=""
WINDY_THRESHOLD=""
BACKDROP_STYLE=""
ANIMATE_SKY=""
ANIMATE_ICONS=""
SKY_FLOOR=""
SKY_FLOOR_SCENE=""
HOURLY_VIEW=""
CONDITION_STRIP=""
TEXT_EMPHASIS=""
TEXT_EMBOSS=""
PROVIDER=""
OM_MODEL=""
AUTO_LOCATION=""
WINDOW_SIZE=""
MAXIMIZED=""

WITH_CACHE=0
CACHE_FILE=""
CACHE_AGE_SEC="300"
CACHE_NOW_MS=""
QUIET=0

usage() {
    cat <<'EOF'
Usage: scripts/qa/seed.sh [target] [config-options] [cache-options]

Target (at least one, or active sandbox env):
  --sandbox <dir>         Sandbox root created by start-ephemeral.sh
  --env-file <path>       instance.env created by start-ephemeral.sh
  --config-home <dir>     Explicit private XDG_CONFIG_HOME (must not be ~/.config)
  --cache-home <dir>      Explicit private XDG_CACHE_HOME (must not be ~/.cache)

Config v2 options (all validated against app/src/store.js ENUMS & RANGES):
  --preset <name>         default | empty | single-nairobi | imperial | solid | accent | nws-us | met-norway
  --cities-json <arg>     JSON array string or path to JSON file of city objects
  --empty-cities          Seed cities: [] and activeCityId: ""
  --active-city <id>      Active city ID
  --units <val>           metric | imperial
  --hour-format <val>     auto | 12h | 24h
  --refresh <min>         5 | 10 | 15 | 30 | 60
  --windy-threshold <n>   Integer 0..120 (km/h)
  --backdrop <val>        animated | solid | accent
  --animate <bool>        Shorthand setting both --animate-sky and --animate-icons
  --animate-sky <bool>    true | false
  --animate-icons <bool>  true | false
  --sky-floor <bool>      true | false
  --sky-floor-scene <val> auto | hills | beach | chalet | koi | frogs
  --hourly-view <val>     chart | rich-pills | gauge-pills
  --condition-strip <val> icons | pills | off
  --text-emphasis <val>   normal | bold | large | both
  --text-emboss <bool>    true | false
  --provider <val>        open-meteo | met-norway | noaa-nws
  --om-model <val>        best_match | ecmwf_ifs | ecmwf_ifs025 | icon_seamless |
                          gfs_seamless | gem_global | jma_seamless |
                          ukmo_global_deterministic_10km
  --auto-location <bool>  true | false
  --window <WxH>          Window geometry (e.g. 1040x740, 390x844, 1440x900)
  --maximized <bool>      true | false

Cache v1 options:
  --with-cache            Generate deterministic schema-2 cache.json from default fixtures
  --cache-file <path>     Copy & validate an existing cache.json v1 file into sandbox
  --cache-age-sec <sec>   Age of generated cache entries in seconds (default: 300)
  --cache-now-ms <val>    Reference UTC ms for cache timestamps, or 'now'
                          (default: pinnedNowMs from fixtures/default/MANIFEST.json)
  --quiet                 Suppress informational output
  -h, --help              Show this help text
EOF
}

while [ $# -gt 0 ]; do
    case "$1" in
        --sandbox)        SANDBOX="$2"; shift 2 ;;
        --env-file)       ENV_FILE="$2"; shift 2 ;;
        --config-home)    CONFIG_HOME="$2"; shift 2 ;;
        --cache-home)     CACHE_HOME="$2"; shift 2 ;;
        --preset)         PRESET="$2"; shift 2 ;;
        --cities-json)    CITIES_JSON="$2"; shift 2 ;;
        --empty-cities)   EMPTY_CITIES=1; shift ;;
        --active-city)    ACTIVE_CITY="$2"; shift 2 ;;
        --units)          UNITS="$2"; shift 2 ;;
        --hour-format)    HOUR_FORMAT="$2"; shift 2 ;;
        --refresh)        REFRESH_MINUTES="$2"; shift 2 ;;
        --windy-threshold) WINDY_THRESHOLD="$2"; shift 2 ;;
        --backdrop)       BACKDROP_STYLE="$2"; shift 2 ;;
        --animate)        ANIMATE_SKY="$2"; ANIMATE_ICONS="$2"; shift 2 ;;
        --animate-sky)    ANIMATE_SKY="$2"; shift 2 ;;
        --animate-icons)  ANIMATE_ICONS="$2"; shift 2 ;;
        --sky-floor)      SKY_FLOOR="$2"; shift 2 ;;
        --sky-floor-scene) SKY_FLOOR_SCENE="$2"; shift 2 ;;
        --hourly-view)    HOURLY_VIEW="$2"; shift 2 ;;
        --condition-strip) CONDITION_STRIP="$2"; shift 2 ;;
        --text-emphasis)  TEXT_EMPHASIS="$2"; shift 2 ;;
        --text-emboss)    TEXT_EMBOSS="$2"; shift 2 ;;
        --provider)       PROVIDER="$2"; shift 2 ;;
        --om-model)       OM_MODEL="$2"; shift 2 ;;
        --auto-location)  AUTO_LOCATION="$2"; shift 2 ;;
        --window)         WINDOW_SIZE="$2"; shift 2 ;;
        --maximized)      MAXIMIZED="$2"; shift 2 ;;
        --with-cache)     WITH_CACHE=1; shift ;;
        --cache-file)     CACHE_FILE="$2"; shift 2 ;;
        --cache-age-sec)  CACHE_AGE_SEC="$2"; shift 2 ;;
        --cache-now-ms)   CACHE_NOW_MS="$2"; shift 2 ;;
        --quiet)          QUIET=1; shift ;;
        -h|--help)        usage; exit 0 ;;
        *)
            echo "seed.sh: unknown option: $1" >&2
            usage >&2
            exit 2 ;;
    esac
done

# --- resolve target XDG dirs --------------------------------------------------
if [ -n "$SANDBOX" ] && [ -f "$SANDBOX/instance.env" ] && [ -z "$ENV_FILE" ]; then
    ENV_FILE="$SANDBOX/instance.env"
fi

if [ -z "$ENV_FILE" ] && [ -z "$SANDBOX" ] && [ -z "$CONFIG_HOME" ]; then
    if [ -n "${WG_QA_INSTANCE_ENV:-}" ] && [ -f "${WG_QA_INSTANCE_ENV}" ]; then
        ENV_FILE="$WG_QA_INSTANCE_ENV"
    elif [ -n "${WG_QA_SANDBOX:-}" ] && [ -d "${WG_QA_SANDBOX}" ]; then
        SANDBOX="$WG_QA_SANDBOX"
    elif [ -n "${XDG_CONFIG_HOME:-}" ]; then
        CONFIG_HOME="$XDG_CONFIG_HOME"
        CACHE_HOME="${CACHE_HOME:-${XDG_CACHE_HOME:-}}"
    elif [ -n "${FLOCKIT_SCRATCH_DIR:-}" ] && [ -f "${FLOCKIT_SCRATCH_DIR%/}/.wgqa-current-env" ]; then
        ENV_FILE="$(head -n 1 "${FLOCKIT_SCRATCH_DIR%/}/.wgqa-current-env" | tr -d '\r\n')"
    fi
fi

if [ -n "$ENV_FILE" ] && [ -f "$ENV_FILE" ]; then
    parsed="$(env -i PATH="$PATH" bash -c '
        # shellcheck disable=SC1090
        source "$1" >/dev/null 2>&1 || exit 1
        printf "%s\n%s\n" "${XDG_CONFIG_HOME:-}" "${XDG_CACHE_HOME:-}"
    ' _ "$ENV_FILE")"
    [ -z "$CONFIG_HOME" ] && CONFIG_HOME="$(printf '%s\n' "$parsed" | sed -n '1p')"
    [ -z "$CACHE_HOME" ] && CACHE_HOME="$(printf '%s\n' "$parsed" | sed -n '2p')"
elif [ -n "$SANDBOX" ]; then
    [ -z "$CONFIG_HOME" ] && CONFIG_HOME="$SANDBOX/config"
    [ -z "$CACHE_HOME" ] && CACHE_HOME="$SANDBOX/cache"
fi

if [ -z "$CONFIG_HOME" ]; then
    echo "seed.sh: no sandbox or XDG_CONFIG_HOME specified (pass --sandbox or --env-file)" >&2
    exit 2
fi

if [ -z "$CACHE_HOME" ]; then
    CACHE_HOME="$(dirname "$CONFIG_HOME")/cache"
fi

# --- safety guard: never touch real ~/.config or ~/.cache ---------------------
check_safe_xdg() {
    local kind="$1" path="$2" forbidden="$3"
    python3 - "$kind" "$path" "$forbidden" <<'PY'
import os, sys
kind, target, forbidden = sys.argv[1], os.path.realpath(sys.argv[2]), os.path.realpath(sys.argv[3])
home = os.path.realpath(os.environ.get("HOME", ""))
if target in ("/", home, forbidden) or target.startswith(forbidden + os.sep):
    sys.stderr.write(f"seed.sh: REFUSING to write to real {kind} path: {target}\n")
    sys.exit(2)
PY
}

check_safe_xdg "XDG_CONFIG_HOME" "$CONFIG_HOME" "$HOME/.config"
if [ "$WITH_CACHE" -eq 1 ] || [ -n "$CACHE_FILE" ]; then
    check_safe_xdg "XDG_CACHE_HOME" "$CACHE_HOME" "$HOME/.cache"
fi

# --- build & validate deterministic v2 config.json ----------------------------
mkdir -p "$CONFIG_HOME/weatherglass"
chmod 700 "$CONFIG_HOME/weatherglass"
CFG_PATH="$CONFIG_HOME/weatherglass/config.json"

python3 - "$CFG_PATH" "$PRESET" "$CITIES_JSON" "$EMPTY_CITIES" "$ACTIVE_CITY" \
    "$UNITS" "$HOUR_FORMAT" "$REFRESH_MINUTES" "$WINDY_THRESHOLD" \
    "$BACKDROP_STYLE" "$ANIMATE_SKY" "$ANIMATE_ICONS" "$SKY_FLOOR" \
    "$SKY_FLOOR_SCENE" "$HOURLY_VIEW" "$CONDITION_STRIP" "$TEXT_EMPHASIS" \
    "$TEXT_EMBOSS" "$PROVIDER" "$OM_MODEL" "$AUTO_LOCATION" "$WINDOW_SIZE" \
    "$MAXIMIZED" <<'PY'
import json, os, re, sys

(
    cfg_path, preset, cities_json, empty_cities, active_city,
    units, hour_format, refresh_minutes, windy_threshold,
    backdrop_style, animate_sky, animate_icons, sky_floor,
    sky_floor_scene, hourly_view, condition_strip, text_emphasis,
    text_emboss, provider, om_model, auto_location, window_size,
    maximized
) = sys.argv[1:]

ENUMS = {
    "units": ["metric", "imperial"],
    "hourFormat": ["auto", "12h", "24h"],
    "refreshMinutes": [5, 10, 15, 30, 60],
    "backdropStyle": ["animated", "solid", "accent"],
    "skyFloorScene": ["auto", "hills", "beach", "chalet", "koi", "frogs"],
    "hourlyView": ["chart", "rich-pills", "gauge-pills"],
    "conditionStrip": ["icons", "pills", "off"],
    "textEmphasis": ["normal", "bold", "large", "both"],
    "provider": ["open-meteo", "met-norway", "noaa-nws"],
    "omModel": [
        "best_match", "ecmwf_ifs", "ecmwf_ifs025", "icon_seamless",
        "gfs_seamless", "gem_global", "jma_seamless",
        "ukmo_global_deterministic_10km",
    ],
}

DEFAULT_CITIES = [
    {
        "id": "city-bengaluru", "name": "Bengaluru", "admin1": "Karnataka",
        "country": "India", "countryCode": "IN",
        "latitude": 12.9716, "longitude": 77.5946, "timezone": "Asia/Kolkata",
    },
    {
        "id": "city-san-francisco", "name": "San Francisco", "admin1": "California",
        "country": "United States", "countryCode": "US",
        "latitude": 37.7749, "longitude": -122.4194, "timezone": "America/Los_Angeles",
    },
    {
        "id": "city-london", "name": "London", "admin1": "England",
        "country": "United Kingdom", "countryCode": "GB",
        "latitude": 51.5072, "longitude": -0.1276, "timezone": "Europe/London",
    },
    {
        "id": "city-tokyo", "name": "Tokyo", "admin1": "Tokyo",
        "country": "Japan", "countryCode": "JP",
        "latitude": 35.6895, "longitude": 139.6917, "timezone": "Asia/Tokyo",
    },
]

NAIROBI = {
    "id": "qa-nairobi", "name": "Nairobi", "admin1": "Nairobi County",
    "country": "Kenya", "countryCode": "KE",
    "latitude": -1.2921, "longitude": 36.8219, "timezone": "Africa/Nairobi",
}

def parse_bool(val, name):
    v = val.strip().lower()
    if v in ("true", "1", "yes", "on"):
        return True
    if v in ("false", "0", "no", "off"):
        return False
    raise SystemExit(f"seed.sh: invalid boolean for {name}: {val!r}")

cfg = {
    "version": 2,
    "cities": [dict(c) for c in DEFAULT_CITIES],
    "activeCityId": DEFAULT_CITIES[0]["id"],
    "autoLocation": False,
    "units": "metric",
    "hourFormat": "auto",
    "refreshMinutes": 15,
    "windyThresholdKmh": 30,
    "backdropStyle": "animated",
    "animateSky": True,
    "animateIcons": True,
    "skyFloor": False,
    "skyFloorScene": "auto",
    "hourlyView": "chart",
    "conditionStrip": "icons",
    "textEmphasis": "normal",
    "textEmboss": True,
    "provider": "open-meteo",
    "omModel": "best_match",
    "window": {"width": 1040, "height": 740, "maximized": False},
}

if preset == "default":
    pass
elif preset == "empty":
    cfg["cities"] = []
    cfg["activeCityId"] = ""
elif preset == "single-nairobi":
    cfg["cities"] = [dict(NAIROBI)]
    cfg["activeCityId"] = NAIROBI["id"]
    cfg["units"] = "imperial"
    cfg["refreshMinutes"] = 60
    cfg["animateSky"] = False
    cfg["animateIcons"] = False
elif preset == "imperial":
    cfg["units"] = "imperial"
    cfg["hourFormat"] = "12h"
    cfg["activeCityId"] = "city-san-francisco"
elif preset == "solid":
    cfg["backdropStyle"] = "solid"
    cfg["animateSky"] = False
    cfg["animateIcons"] = False
elif preset == "accent":
    cfg["backdropStyle"] = "accent"
    cfg["animateSky"] = False
    cfg["animateIcons"] = False
elif preset == "nws-us":
    cfg["provider"] = "noaa-nws"
    cfg["activeCityId"] = "city-san-francisco"
elif preset == "met-norway":
    cfg["provider"] = "met-norway"
    cfg["activeCityId"] = "city-london"
else:
    raise SystemExit(f"seed.sh: unknown preset: {preset!r}")

if empty_cities == "1":
    cfg["cities"] = []
    cfg["activeCityId"] = ""

if cities_json:
    if os.path.isfile(cities_json):
        with open(cities_json, "r", encoding="utf-8") as fh:
            parsed = json.load(fh)
    else:
        parsed = json.loads(cities_json)
    if not isinstance(parsed, list):
        raise SystemExit("seed.sh: --cities-json must decode to a JSON array")
    cfg["cities"] = parsed
    cfg["activeCityId"] = parsed[0]["id"] if parsed and "id" in parsed[0] else ""

if active_city:
    cfg["activeCityId"] = active_city

def set_enum(key, val, cast=str):
    if not val:
        return
    try:
        cv = cast(val)
    except ValueError:
        raise SystemExit(f"seed.sh: invalid value for {key}: {val!r}")
    if cv not in ENUMS[key]:
        raise SystemExit(f"seed.sh: {key}={cv!r} not in {ENUMS[key]}")
    cfg[key] = cv

set_enum("units", units)
set_enum("hourFormat", hour_format)
set_enum("refreshMinutes", refresh_minutes, int)
set_enum("backdropStyle", backdrop_style)
set_enum("skyFloorScene", sky_floor_scene)
set_enum("hourlyView", hourly_view)
set_enum("conditionStrip", condition_strip)
set_enum("textEmphasis", text_emphasis)
set_enum("provider", provider)
set_enum("omModel", om_model)

if windy_threshold:
    try:
        wt = int(windy_threshold)
    except ValueError:
        raise SystemExit(f"seed.sh: invalid --windy-threshold: {windy_threshold!r}")
    if wt < 0 or wt > 120:
        raise SystemExit(f"seed.sh: --windy-threshold must be in 0..120 (got {wt})")
    cfg["windyThresholdKmh"] = wt

if animate_sky:     cfg["animateSky"] = parse_bool(animate_sky, "--animate-sky")
if animate_icons:   cfg["animateIcons"] = parse_bool(animate_icons, "--animate-icons")
if sky_floor:       cfg["skyFloor"] = parse_bool(sky_floor, "--sky-floor")
if text_emboss:     cfg["textEmboss"] = parse_bool(text_emboss, "--text-emboss")
if auto_location:   cfg["autoLocation"] = parse_bool(auto_location, "--auto-location")
if maximized:       cfg["window"]["maximized"] = parse_bool(maximized, "--maximized")

if window_size:
    m = re.fullmatch(r"(\d+)x(\d+)", window_size)
    if not m:
        raise SystemExit(f"seed.sh: --window must be WxH (got {window_size!r})")
    w, h = int(m.group(1)), int(m.group(2))
    if not (360 <= w <= 8192 and 480 <= h <= 8192):
        raise SystemExit(f"seed.sh: --window out of bounds 360..8192 x 480..8192 (got {w}x{h})")
    cfg["window"]["width"] = w
    cfg["window"]["height"] = h

# Ensure activeCityId matches an existing city (or '@me' when autoLocation is enabled).
if cfg["activeCityId"] == "@me" and cfg["autoLocation"]:
    pass
elif cfg["cities"]:
    ids = [c.get("id") for c in cfg["cities"]]
    if cfg["activeCityId"] not in ids:
        cfg["activeCityId"] = ids[0]
else:
    cfg["activeCityId"] = ""

tmp_path = cfg_path + ".tmp"
with open(tmp_path, "w", encoding="utf-8") as fh:
    json.dump(cfg, fh, indent=2)
    fh.write("\n")
os.replace(tmp_path, cfg_path)
PY

# --- optional cache.json v1 seeding -------------------------------------------
CACHE_PATH="$CACHE_HOME/weatherglass/cache.json"
if [ -n "$CACHE_FILE" ]; then
    mkdir -p "$CACHE_HOME/weatherglass"
    chmod 700 "$CACHE_HOME/weatherglass"
    python3 - "$CACHE_FILE" "$CACHE_PATH" <<'PY'
import json, os, sys
src, dst = sys.argv[1], sys.argv[2]
with open(src, "r", encoding="utf-8") as fh:
    data = json.load(fh)
if not isinstance(data, dict) or data.get("version") != 1 or not isinstance(data.get("entries"), dict):
    raise SystemExit(f"seed.sh: --cache-file is not a valid cache.json v1: {src}")
tmp = dst + ".tmp"
with open(tmp, "w", encoding="utf-8") as fh:
    json.dump(data, fh, indent=2)
    fh.write("\n")
os.replace(tmp, dst)
PY
elif [ "$WITH_CACHE" -eq 1 ]; then
    mkdir -p "$CACHE_HOME/weatherglass"
    chmod 700 "$CACHE_HOME/weatherglass"
    helper_js="$(mktemp "${CACHE_HOME%/}/.seed-cache.XXXXXX.mjs")"
    trap 'rm -f "$helper_js"' EXIT
    cat > "$helper_js" <<'EOF'
import GLib from 'gi://GLib?version=2.0';
import System from 'system';

const [repo, cfgPath, cachePath, ageSecStr, nowMsArg] = ARGV;
const fileUrl = p => `file://${p}`;

const { openMeteoAdapter } = await import(fileUrl(`${repo}/app/src/providers/open-meteo.js`));
const { validateForecast } = await import(fileUrl(`${repo}/app/src/providers/contract.js`));
const { cityKey } = await import(fileUrl(`${repo}/app/src/store.js`));
const { CacheStore, entryIsUsable } = await import(fileUrl(`${repo}/app/src/cache.js`));

const readJson = p => JSON.parse(new TextDecoder().decode(GLib.file_get_contents(p)[1]));

const cfg = readJson(cfgPath);
const fixturesDir = `${repo}/app/tests/fixtures/default`;
const manifest = readJson(`${fixturesDir}/MANIFEST.json`);

const nowMs = nowMsArg === 'now'
    ? Math.floor(GLib.get_real_time() / 1000)
    : (nowMsArg ? Number(nowMsArg) : manifest.pinnedNowMs);
if (!Number.isFinite(nowMs)) {
    printerr(`seed.sh: invalid --cache-now-ms: ${nowMsArg}`);
    System.exit(2);
}

const ageSec = Number(ageSecStr);
if (!Number.isFinite(ageSec)) {
    printerr(`seed.sh: invalid --cache-age-sec: ${ageSecStr}`);
    System.exit(2);
}
const fetchedAtWallMs = Math.round(nowMs - ageSec * 1000);

// Index default fixtures by cityKey.
const fixtureByKey = new Map();
let fallbackFixture = null;
for (const [fname, meta] of Object.entries(manifest.files ?? {})) {
    if (meta.provider !== 'open-meteo') continue;
    const raw = readJson(`${fixturesDir}/${fname}`);
    const key = cityKey(meta.latitude, meta.longitude);
    fixtureByKey.set(key, raw);
    if (!fallbackFixture) fallbackFixture = raw;
}

const store = new CacheStore({ path: cachePath });
for (const city of cfg.cities ?? []) {
    const key = cityKey(city.latitude, city.longitude);
    let raw = fixtureByKey.get(key);
    if (!raw) {
        // Clone the baseline fixture onto the custom city's coordinates and IANA zone.
        raw = JSON.parse(JSON.stringify(fallbackFixture));
        raw.latitude = city.latitude;
        raw.longitude = city.longitude;
        if (city.timezone) raw.timezone = city.timezone;
    }
    const isNws = cfg.provider === 'noaa-nws';
    const data = openMeteoAdapter.parse(raw, {
        latitude: city.latitude,
        longitude: city.longitude,
        nowMs: fetchedAtWallMs,
        requestedProvider: cfg.provider,
        requestedOmModel: cfg.omModel,
        servedOmModel: 'best_match',
        providerFallback: isNws,
        nwsOutOfCoverage: false,
        attributionId: isNws ? 'open-meteo-nws-fallback' : 'open-meteo',
    });
    const violations = validateForecast(data);
    if (violations.length > 0) {
        printerr(`seed.sh: generated forecast failed schema-2 validation for ${city.name}: ${violations.join('; ')}`);
        System.exit(1);
    }
    const entry = {
        requestedProvider: cfg.provider,
        requestedOmModel: cfg.omModel,
        servedProvider: 'open-meteo',
        servedOmModel: 'best_match',
        providerFallback: isNws,
        modelFallback: false,
        nwsOutOfCoverage: false,
        cityKey: key,
        fetchedAtWallMs,
        data,
    };
    store.put(city.id, entry);
    // Sanity-verify usability when age is within [0, 48h].
    if (ageSec >= 0 && ageSec <= 48 * 3600) {
        const u = entryIsUsable(entry, {
            nowMs,
            provider: cfg.provider,
            omModel: cfg.omModel,
            cityKey: key,
        });
        if (!u.ok) {
            printerr(`seed.sh: generated cache entry unusable for ${city.name}: ${u.reason}`);
            System.exit(1);
        }
    }
}
store.flushSync();
EOF
    env -u WAYLAND_DISPLAY -u DISPLAY GSETTINGS_BACKEND=memory NO_AT_BRIDGE=1 \
        gjs -m "$helper_js" "$REPO" "$CFG_PATH" "$CACHE_PATH" "$CACHE_AGE_SEC" "$CACHE_NOW_MS"
    rm -f "$helper_js"
    trap - EXIT
fi

if [ "$QUIET" -eq 0 ]; then
    echo "SEEDED_CONFIG=$CFG_PATH"
    if [ "$WITH_CACHE" -eq 1 ] || [ -n "$CACHE_FILE" ]; then
        echo "SEEDED_CACHE=$CACHE_PATH"
    fi
fi
