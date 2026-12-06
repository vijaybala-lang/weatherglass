#!/usr/bin/env bash
# capture-fixtures.sh — Record live provider fixtures under
# app/tests/fixtures/providers/ with one request per endpoint and generate
# synthetic edge/error fixtures plus MANIFEST.json.
#
# Uses the app's exact identifying User-Agent (http.js USER_AGENT) and never
# alters it. Run explicitly when refreshing fixtures; T0/T1 tests never call
# this script and never touch the network.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
OUT_DIR="${1:-$REPO_ROOT/app/tests/fixtures/providers}"

USER_AGENT="dev.vijaybala.weatherglassapp/1.0 (standalone GJS app)"
DAYS=8

OM_CURRENT="temperature_2m,relative_humidity_2m,apparent_temperature,is_day,precipitation,weather_code,cloud_cover,pressure_msl,wind_speed_10m,wind_direction_10m,wind_gusts_10m,uv_index,visibility,cape"
OM_HOURLY="temperature_2m,precipitation_probability,precipitation,cloud_cover,wind_speed_10m,wind_direction_10m,weather_code,is_day,dew_point_2m"
OM_DAILY="weather_code,temperature_2m_max,temperature_2m_min,apparent_temperature_max,apparent_temperature_min,precipitation_probability_max,sunrise,sunset,uv_index_max,wind_speed_10m_max,wind_gusts_10m_max,wind_direction_10m_dominant,precipitation_sum,precipitation_hours,daylight_duration"

OM_MODELS=(
    best_match
    ecmwf_ifs
    ecmwf_ifs025
    icon_seamless
    gfs_seamless
    gem_global
    jma_seamless
    ukmo_global_deterministic_10km
)

mkdir -p \
    "$OUT_DIR/open-meteo" \
    "$OUT_DIR/met-norway" \
    "$OUT_DIR/noaa-nws/san-francisco" \
    "$OUT_DIR/noaa-nws/errors" \
    "$OUT_DIR/geocoding" \
    "$OUT_DIR/advisories"

CAPTURED_AT_ISO="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
CAPTURED_AT_MS="$(( $(date -u +%s) * 1000 ))"

fetch_one() {
    local url="$1"
    local dest="$2"
    local accept="${3:-application/json}"
    local expect_http="${4:-200}"
    local http_code
    http_code="$(curl --curves X25519 -sS -m 20 \
        -A "$USER_AGENT" \
        -H "Accept: $accept" \
        -o "$dest" \
        -w "%{http_code}" \
        "$url")"
    if [[ "$http_code" != "$expect_http" ]]; then
        echo "ERROR: $url returned HTTP $http_code (expected $expect_http)" >&2
        exit 1
    fi
    echo "CAPTURED [$http_code] ${dest#"$OUT_DIR/"}"
}

om_url() {
    local lat="$1" lon="$2" tz="$3" model="$4"
    local url="https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}"
    url+="&current=${OM_CURRENT}&hourly=${OM_HOURLY}&daily=${OM_DAILY}"
    url+="&timezone=${tz}&forecast_days=${DAYS}&temperature_unit=celsius&wind_speed_unit=kmh"
    if [[ "$model" != "best_match" ]]; then
        url+="&models=${model}"
    fi
    printf '%s' "$url"
}

echo "Recording live fixtures at $CAPTURED_AT_ISO into $OUT_DIR"

# 1. Open-Meteo: all 8 models for San Francisco (37.7749, -122.4194)
for model in "${OM_MODELS[@]}"; do
    fetch_one "$(om_url 37.7749 -122.4194 "America%2FLos_Angeles" "$model")" \
        "$OUT_DIR/open-meteo/${model}-san-francisco.json"
done

# 2. Open-Meteo best_match for Kathmandu, Bengaluru, Tokyo, London, Tromsø (polar)
fetch_one "$(om_url 27.7172 85.3240 "Asia%2FKathmandu" "best_match")" \
    "$OUT_DIR/open-meteo/best_match-kathmandu.json"
fetch_one "$(om_url 12.9716 77.5946 "Asia%2FKolkata" "best_match")" \
    "$OUT_DIR/open-meteo/best_match-bengaluru.json"
fetch_one "$(om_url 35.6895 139.6917 "Asia%2FTokyo" "best_match")" \
    "$OUT_DIR/open-meteo/best_match-tokyo.json"
fetch_one "$(om_url 51.5072 -0.1276 "Europe%2FLondon" "best_match")" \
    "$OUT_DIR/open-meteo/best_match-london.json"
fetch_one "$(om_url 69.6492 18.9553 "Europe%2FOslo" "best_match")" \
    "$OUT_DIR/open-meteo/best_match-tromso.json"

# 3. MET Norway complete endpoint (4-decimal coordinates)
fetch_one "https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=59.9139&lon=10.7522" \
    "$OUT_DIR/met-norway/oslo.json"
fetch_one "https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=27.7172&lon=85.3240" \
    "$OUT_DIR/met-norway/kathmandu.json"
fetch_one "https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=35.6895&lon=139.6917" \
    "$OUT_DIR/met-norway/tokyo.json"
fetch_one "https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=69.6492&lon=18.9553" \
    "$OUT_DIR/met-norway/tromso.json"

# 4. NOAA NWS San Francisco: /points -> hourly, daily, stations, nearest station latest obs
fetch_one "https://api.weather.gov/points/37.7749,-122.4194" \
    "$OUT_DIR/noaa-nws/san-francisco/points.json" "application/geo+json"

read -r NWS_HOURLY_URL NWS_DAILY_URL NWS_STATIONS_URL < <(python3 -c '
import json, sys
p = json.load(open(sys.argv[1]))["properties"]
print(p["forecastHourly"], p["forecast"], p["observationStations"])
' "$OUT_DIR/noaa-nws/san-francisco/points.json")

fetch_one "$NWS_HOURLY_URL" "$OUT_DIR/noaa-nws/san-francisco/hourly.json" "application/geo+json"
fetch_one "$NWS_DAILY_URL" "$OUT_DIR/noaa-nws/san-francisco/daily.json" "application/geo+json"
fetch_one "$NWS_STATIONS_URL" "$OUT_DIR/noaa-nws/san-francisco/stations.json" "application/geo+json"

NWS_STATION_ID="$(python3 -c '
import json, sys
d = json.load(open(sys.argv[1]))
feats = [
    (f["properties"].get("stationIdentifier") or f["properties"].get("stationId"),
     (f["properties"].get("distance") or {}).get("value", float("inf")))
    for f in d.get("features", [])
]
feats = [x for x in feats if x[0]]
feats.sort(key=lambda x: x[1])
print(feats[0][0])
' "$OUT_DIR/noaa-nws/san-francisco/stations.json")"

fetch_one "https://api.weather.gov/stations/${NWS_STATION_ID}/observations/latest" \
    "$OUT_DIR/noaa-nws/san-francisco/obs.json" "application/geo+json"

# 5. NOAA NWS live InvalidPoint 404 (Tokyo)
fetch_one "https://api.weather.gov/points/35.6895,139.6917" \
    "$OUT_DIR/noaa-nws/errors/points-404-invalidpoint.json" "application/problem+json" "404"

# 6. Geocoding: Kathmandu, San Francisco, empty
fetch_one "https://geocoding-api.open-meteo.com/v1/search?name=Kathmandu&count=6&language=en&format=json" \
    "$OUT_DIR/geocoding/kathmandu.json"
fetch_one "https://geocoding-api.open-meteo.com/v1/search?name=San%20Francisco&count=6&language=en&format=json" \
    "$OUT_DIR/geocoding/san-francisco.json"
fetch_one "https://geocoding-api.open-meteo.com/v1/search?name=ZzzNoSuchPlace99999&count=6&language=en&format=json" \
    "$OUT_DIR/geocoding/empty.json"

# 7. Synthetic fixtures (error bodies, null observations, advisories) and MANIFEST.json
python3 - "$OUT_DIR" "$CAPTURED_AT_ISO" "$CAPTURED_AT_MS" "$USER_AGENT" "$NWS_STATION_ID" <<'PYEOF'
import json
import os
import sys

out_dir, captured_iso, captured_ms_str, user_agent, nws_station_id = sys.argv[1:6]
captured_ms = int(captured_ms_str)

def write_json(rel, obj):
    path = os.path.join(out_dir, rel)
    with open(path, 'w', encoding='utf-8') as f:
        json.dump(obj, f, indent=2, ensure_ascii=False)
        f.write('\n')

def write_text(rel, text):
    path = os.path.join(out_dir, rel)
    with open(path, 'w', encoding='utf-8') as f:
        f.write(text)

# Open-Meteo synthetic model-400
write_json('open-meteo/model-400.json', {
    'error': True,
    'reason': 'No data is available for model jma_seamless at this location',
})

# Open-Meteo synthetic model-null-core (200 OK with null current.temperature_2m and first 24 hourly temps)
with open(os.path.join(out_dir, 'open-meteo/best_match-san-francisco.json'), encoding='utf-8') as f:
    sf_om = json.load(f)
null_core = json.loads(json.dumps(sf_om))
null_core['current']['temperature_2m'] = None
null_core['hourly']['temperature_2m'] = [None] * len(null_core['hourly']['temperature_2m'])
write_json('open-meteo/model-null-core.json', null_core)

# NOAA NWS synthetic obs-null (observation present with null measurements)
with open(os.path.join(out_dir, 'noaa-nws/san-francisco/obs.json'), encoding='utf-8') as f:
    sf_obs = json.load(f)
obs_null = json.loads(json.dumps(sf_obs))
props = obs_null.setdefault('properties', {})
props['timestamp'] = captured_iso
props['textDescription'] = ''
for k in ['temperature', 'dewpoint', 'windDirection', 'windSpeed', 'windGust',
          'barometricPressure', 'seaLevelPressure', 'visibility',
          'relativeHumidity', 'windChill', 'heatIndex', 'precipitationLastHour',
          'precipitationLast3Hours']:
    if isinstance(props.get(k), dict):
        props[k]['value'] = None
    else:
        props[k] = {'unitCode': 'wmoUnit:unknown', 'value': None}
props['cloudLayers'] = []
write_json('noaa-nws/san-francisco/obs-null.json', obs_null)

# NOAA NWS synthetic error bodies
write_json('noaa-nws/errors/points-404-other.json', {
    'correlationId': '00000000-0000-0000-0000-000000000404',
    'title': 'Not Found',
    'type': 'https://api.weather.gov/problems/NotFound',
    'status': 404,
    'detail': 'The requested endpoint was not found.',
})
write_json('noaa-nws/errors/points-403.json', {
    'correlationId': '00000000-0000-0000-0000-000000000403',
    'title': 'Forbidden',
    'type': 'https://api.weather.gov/problems/Forbidden',
    'status': 403,
    'detail': 'Access denied for User-Agent.',
})
write_json('noaa-nws/errors/points-429.json', {
    'correlationId': '00000000-0000-0000-0000-000000000429',
    'title': 'Too Many Requests',
    'type': 'https://api.weather.gov/problems/RateLimitExceeded',
    'status': 429,
    'detail': 'Rate limit exceeded.',
})
write_json('noaa-nws/errors/points-500.json', {
    'correlationId': '00000000-0000-0000-0000-000000000500',
    'title': 'Unexpected Problem',
    'type': 'https://api.weather.gov/problems/UnexpectedProblem',
    'status': 500,
    'detail': 'An unexpected problem has occurred.',
})
write_json('noaa-nws/errors/gridpoint-500.json', {
    'correlationId': '00000000-0000-0000-0000-000000001500',
    'title': 'Unexpected Problem',
    'type': 'https://api.weather.gov/problems/UnexpectedProblem',
    'status': 500,
    'detail': 'Gridpoint data temporarily unavailable.',
})
with open(os.path.join(out_dir, 'noaa-nws/san-francisco/points.json'), encoding='utf-8') as f:
    sf_pts = json.load(f)
pts_no_fc = json.loads(json.dumps(sf_pts))
pts_no_fc['properties']['forecast'] = None
pts_no_fc['properties']['forecastHourly'] = None
write_json('noaa-nws/errors/points-no-forecast.json', pts_no_fc)

# Advisories (synthetic, pinned around captured_iso with both active and expired alerts)
# Use a stable window relative to 2026-11-28T09:00:00Z / captured_iso
from datetime import datetime, timedelta, timezone
now_dt = datetime.strptime(captured_iso, '%Y-%m-%dT%H:%M:%SZ').replace(tzinfo=timezone.utc)
past_start = (now_dt - timedelta(hours=10)).strftime('%Y-%m-%dT%H:%M:%SZ')
past_end = (now_dt - timedelta(hours=2)).strftime('%Y-%m-%dT%H:%M:%SZ')
act_start = (now_dt - timedelta(hours=1)).strftime('%Y-%m-%dT%H:%M:%SZ')
act_end = (now_dt + timedelta(hours=12)).strftime('%Y-%m-%dT%H:%M:%SZ')
act_expires = (now_dt + timedelta(hours=3)).strftime('%Y-%m-%dT%H:%M:%SZ')

# NWS alerts (San Francisco, America/Los_Angeles -08:00): one active (ends > expires), one expired
sf_offset = timezone(timedelta(hours=-8))
def fmt_sf(dt):
    return dt.astimezone(sf_offset).strftime('%Y-%m-%dT%H:%M:%S-08:00')

write_json('advisories/nws.json', {
    'type': 'FeatureCollection',
    'features': [
        {
            'type': 'Feature',
            'properties': {
                'id': 'urn:oid:2.49.0.1.840.0.sf.active.1',
                'status': 'Actual',
                'messageType': 'Update',
                'category': 'Met',
                'event': 'Coastal Flood Advisory',
                'headline': 'Coastal Flood Advisory issued for San Francisco Bay Shoreline',
                'severity': 'Minor',
                'certainty': 'Likely',
                'urgency': 'Expected',
                'sent': fmt_sf(now_dt - timedelta(hours=2)),
                'effective': fmt_sf(now_dt - timedelta(hours=1)),
                'onset': fmt_sf(now_dt - timedelta(hours=1)),
                'expires': fmt_sf(now_dt + timedelta(hours=3)),
                'ends': fmt_sf(now_dt + timedelta(hours=12)),
                'areaDesc': 'San Francisco; San Francisco Bay Shoreline',
                'senderName': 'NWS San Francisco CA',
                'description': 'Minor flooding up to one foot above ground level\nin low-lying shoreline areas.\n\n* WHERE...San Francisco Bay Shoreline.',
                'instruction': 'Do not drive through flooded roadways.',
                'language': 'en',
            },
        },
        {
            'type': 'Feature',
            'properties': {
                'id': 'urn:oid:2.49.0.1.840.0.sf.expired.1',
                'status': 'Actual',
                'messageType': 'Alert',
                'category': 'Met',
                'event': 'High Wind Warning',
                'headline': 'High Wind Warning (expired)',
                'severity': 'Severe',
                'certainty': 'Observed',
                'urgency': 'Immediate',
                'sent': fmt_sf(now_dt - timedelta(hours=12)),
                'onset': fmt_sf(now_dt - timedelta(hours=10)),
                'expires': fmt_sf(now_dt - timedelta(hours=2)),
                'ends': fmt_sf(now_dt - timedelta(hours=2)),
                'areaDesc': 'San Francisco',
                'senderName': 'NWS San Francisco CA',
                'description': 'Strong gusts expected overnight.',
                'instruction': None,
                'language': 'en',
            },
        },
    ],
})

# MET Norway alerts (Oslo, Europe/Oslo +01:00): one active orange gale, one expired red storm
write_json('advisories/met-norway.json', {
    'lang': 'en',
    'type': 'FeatureCollection',
    'features': [
        {
            'type': 'Feature',
            'properties': {
                'id': '2.49.0.1.578.0.oslo.active.1',
                'status': 'Actual',
                'type': 'Alert',
                'event': 'gale',
                'eventAwarenessName': 'Gale',
                'area': 'Oslofjorden',
                'awareness_level': '3; orange; Severe',
                'riskMatrixColor': 'Orange',
                'severity': 'Moderate',
                'certainty': 'Likely',
                'title': f'Gale, orange level, Oslofjorden, {act_start}, {act_end}',
                'eventEndingTime': act_end,
                'description': 'Strong southwest gale gusts along the fjord.',
                'instruction': 'Secure loose objects.',
            },
        },
        {
            'type': 'Feature',
            'properties': {
                'id': '2.49.0.1.578.0.oslo.expired.1',
                'status': 'Actual',
                'type': 'Alert',
                'event': 'rain',
                'eventAwarenessName': 'Heavy Rain',
                'area': 'Oslofjorden',
                'awareness_level': '4; red; Extreme',
                'riskMatrixColor': 'Red',
                'severity': 'Extreme',
                'certainty': 'Observed',
                'title': f'Heavy Rain, red level, Oslofjorden, {past_start}, {past_end}',
                'eventEndingTime': past_end,
                'description': 'Expired heavy rain warning.',
                'instruction': None,
            },
        },
    ],
})

# ECCC Canada GeoMet alerts (Toronto 43.6532, -79.3832, America/Toronto -05:00): active + expired + outside polygon
write_json('advisories/eccc.json', {
    'type': 'FeatureCollection',
    'features': [
        {
            'type': 'Feature',
            'properties': {
                'id': 'eccc-toronto-active-1',
                'alert_name_en': 'freezing rain warning',
                'alert_name_fr': 'avertissement de pluie verglaçante',
                'alert_text_en': 'Freezing rain with ice build-up of 5 to 10 mm expected.',
                'alert_text_fr': 'Pluie verglaçante prévue.',
                'risk_colour_en': 'orange',
                'impact_en': 'Moderate',
                'confidence_en': 'High',
                'status_en': 'active',
                'publication_datetime': act_start,
                'validity_datetime': act_start,
                'event_end_datetime': act_end,
                'feature_name_en': 'City of Toronto',
            },
            'geometry': {
                'type': 'Polygon',
                'coordinates': [[[-79.7, 43.5], [-79.1, 43.5], [-79.1, 43.9], [-79.7, 43.9], [-79.7, 43.5]]],
            },
        },
        {
            'type': 'Feature',
            'properties': {
                'id': 'eccc-toronto-expired-1',
                'alert_name_en': 'wind warning',
                'alert_text_en': 'Expired wind warning.',
                'risk_colour_en': 'red',
                'impact_en': 'High',
                'confidence_en': 'High',
                'status_en': 'continued',
                'publication_datetime': past_start,
                'validity_datetime': past_start,
                'event_end_datetime': past_end,
                'feature_name_en': 'City of Toronto',
            },
            'geometry': {
                'type': 'Polygon',
                'coordinates': [[[-79.7, 43.5], [-79.1, 43.5], [-79.1, 43.9], [-79.7, 43.9], [-79.7, 43.5]]],
            },
        },
        {
            'type': 'Feature',
            'properties': {
                'id': 'eccc-montreal-outside-1',
                'alert_name_en': 'snowfall warning',
                'alert_text_en': 'Heavy snow in Montreal.',
                'risk_colour_en': 'yellow',
                'status_en': 'active',
                'publication_datetime': act_start,
                'validity_datetime': act_start,
                'event_end_datetime': act_end,
                'feature_name_en': 'Montreal',
            },
            'geometry': {
                'type': 'Polygon',
                'coordinates': [[[-74.0, 45.3], [-73.3, 45.3], [-73.3, 45.7], [-74.0, 45.7], [-74.0, 45.3]]],
            },
        },
    ],
})

# MeteoAlarm Atom + linked full CAP XML (London / GB, Europe/London +00:00, and Berlin / DE, Europe/Berlin +01:00)
write_text('advisories/meteoalarm.xml', f'''<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:cap="urn:oasis:names:tc:emergency:cap:1.2">
  <title>MeteoAlarm Germany</title>
  <entry>
    <title>Yellow Wind Warning issued for Germany - Berlin</title>
    <cap:identifier>2.49.0.0.276.0.DWD.berlin.active.1</cap:identifier>
    <cap:status>Actual</cap:status>
    <cap:message_type>Alert</cap:message_type>
    <cap:event>Wind Gusts</cap:event>
    <cap:severity>Moderate</cap:severity>
    <cap:certainty>Likely</cap:certainty>
    <cap:urgency>Expected</cap:urgency>
    <cap:sent>{act_start}</cap:sent>
    <cap:onset>{act_start}</cap:onset>
    <cap:expires>{act_end}</cap:expires>
    <cap:areaDesc>Stadt Berlin</cap:areaDesc>
    <link rel="related" type="application/cap+xml" href="https://feeds.meteoalarm.org/api/v1/warnings/feeds-germany/berlin-active-1.xml"/>
  </entry>
  <entry>
    <title>Red Storm Warning issued for Germany - Berlin</title>
    <cap:identifier>2.49.0.0.276.0.DWD.berlin.expired.1</cap:identifier>
    <cap:status>Actual</cap:status>
    <cap:message_type>Alert</cap:message_type>
    <cap:event>Severe Thunderstorm</cap:event>
    <cap:severity>Severe</cap:severity>
    <cap:certainty>Observed</cap:certainty>
    <cap:urgency>Immediate</cap:urgency>
    <cap:sent>{past_start}</cap:sent>
    <cap:onset>{past_start}</cap:onset>
    <cap:expires>{past_end}</cap:expires>
    <cap:areaDesc>Stadt Berlin</cap:areaDesc>
  </entry>
</feed>
''')

write_text('advisories/meteoalarm-cap.xml', f'''<?xml version="1.0" encoding="utf-8"?>
<alert xmlns="urn:oasis:names:tc:emergency:cap:1.2">
  <identifier>2.49.0.0.276.0.DWD.berlin.active.1</identifier>
  <sender>opendata@dwd.de</sender>
  <sent>{act_start}</sent>
  <status>Actual</status>
  <msgType>Alert</msgType>
  <info>
    <language>en-GB</language>
    <category>Met</category>
    <event>Wind Gusts</event>
    <urgency>Expected</urgency>
    <severity>Moderate</severity>
    <certainty>Likely</certainty>
    <onset>{act_start}</onset>
    <expires>{act_end}</expires>
    <senderName>Deutscher Wetterdienst</senderName>
    <headline>Official WARNING of WIND GUSTS</headline>
    <description>There is a risk of wind gusts up to 65 km/h from the west.</description>
    <instruction>Watch out for falling branches.</instruction>
    <parameter>
      <valueName>awareness_level</valueName>
      <value>2; yellow; Moderate</value>
    </parameter>
    <area>
      <areaDesc>Stadt Berlin</areaDesc>
      <polygon>52.33,13.08 52.33,13.76 52.68,13.76 52.68,13.08 52.33,13.08</polygon>
    </area>
  </info>
</alert>
''')

om_models = [
    'best_match', 'ecmwf_ifs', 'ecmwf_ifs025', 'icon_seamless',
    'gfs_seamless', 'gem_global', 'jma_seamless', 'ukmo_global_deterministic_10km',
]
files = {}
for m in om_models:
    files[f'open-meteo/{m}-san-francisco.json'] = {
        'kind': 'live', 'provider': 'open-meteo', 'model': m,
        'city': 'San Francisco', 'latitude': 37.7749, 'longitude': -122.4194,
        'timezone': 'America/Los_Angeles', 'capturedAtIso': captured_iso,
    }
for slug, name, lat, lon, tz in [
    ('kathmandu', 'Kathmandu', 27.7172, 85.3240, 'Asia/Kathmandu'),
    ('bengaluru', 'Bengaluru', 12.9716, 77.5946, 'Asia/Kolkata'),
    ('tokyo', 'Tokyo', 35.6895, 139.6917, 'Asia/Tokyo'),
    ('london', 'London', 51.5072, -0.1276, 'Europe/London'),
    ('tromso', 'Tromsø', 69.6492, 18.9553, 'Europe/Oslo'),
]:
    files[f'open-meteo/best_match-{slug}.json'] = {
        'kind': 'live', 'provider': 'open-meteo', 'model': 'best_match',
        'city': name, 'latitude': lat, 'longitude': lon,
        'timezone': tz, 'capturedAtIso': captured_iso,
    }
files['open-meteo/model-400.json'] = {
    'kind': 'synthetic', 'provider': 'open-meteo',
    'note': 'HTTP 400 with error:true triggering best_match model fallback',
}
files['open-meteo/model-null-core.json'] = {
    'kind': 'synthetic', 'provider': 'open-meteo',
    'note': 'HTTP 200 with all-null core temperature triggering best_match model fallback',
}

for slug, name, lat, lon, tz, nordic in [
    ('oslo', 'Oslo', 59.9139, 10.7522, 'Europe/Oslo', True),
    ('kathmandu', 'Kathmandu', 27.7172, 85.3240, 'Asia/Kathmandu', False),
    ('tokyo', 'Tokyo', 35.6895, 139.6917, 'Asia/Tokyo', False),
    ('tromso', 'Tromsø', 69.6492, 18.9553, 'Europe/Oslo', True),
]:
    files[f'met-norway/{slug}.json'] = {
        'kind': 'live', 'provider': 'met-norway',
        'city': name, 'latitude': lat, 'longitude': lon,
        'timezone': tz, 'nordic': nordic, 'capturedAtIso': captured_iso,
    }

for part in ['points', 'hourly', 'daily', 'stations', 'obs']:
    files[f'noaa-nws/san-francisco/{part}.json'] = {
        'kind': 'live', 'provider': 'noaa-nws', 'city': 'San Francisco',
        'latitude': 37.7749, 'longitude': -122.4194,
        'timezone': 'America/Los_Angeles', 'stationId': nws_station_id,
        'capturedAtIso': captured_iso,
    }
files['noaa-nws/san-francisco/obs-null.json'] = {
    'kind': 'synthetic', 'provider': 'noaa-nws', 'city': 'San Francisco',
    'note': 'Latest observation with null measurements to exercise hourly fallback',
}

files['noaa-nws/errors/points-404-invalidpoint.json'] = {
    'kind': 'live', 'provider': 'noaa-nws', 'status': 404,
    'city': 'Tokyo', 'latitude': 35.6895, 'longitude': 139.6917,
    'capturedAtIso': captured_iso,
}
for name, status, note in [
    ('points-404-other.json', 404, 'HTTP 404 with non-InvalidPoint problem type (transient)'),
    ('points-403.json', 403, 'HTTP 403 Forbidden (transient, no fallback)'),
    ('points-429.json', 429, 'HTTP 429 Too Many Requests (rate-limited, no fallback)'),
    ('points-500.json', 500, 'HTTP 500 Internal Server Error (transient, no fallback)'),
    ('gridpoint-500.json', 500, 'HTTP 500 on gridpoint forecast after /points 200 (transient)'),
    ('points-no-forecast.json', 200, 'HTTP 200 /points lacking forecast/forecastHourly URLs (unsupported-point)'),
]:
    files[f'noaa-nws/errors/{name}'] = {
        'kind': 'synthetic', 'provider': 'noaa-nws', 'status': status, 'note': note,
    }

for slug, q in [('kathmandu', 'Kathmandu'), ('san-francisco', 'San Francisco'), ('empty', 'ZzzNoSuchPlace99999')]:
    files[f'geocoding/{slug}.json'] = {
        'kind': 'live', 'source': 'open-meteo-geocoding', 'query': q,
        'capturedAtIso': captured_iso,
    }

for rel, src, note in [
    ('advisories/nws.json', 'noaa-nws', 'Active + expired NWS alerts for San Francisco (America/Los_Angeles)'),
    ('advisories/met-norway.json', 'met-norway', 'Active + expired MET Norway alerts for Oslo (Europe/Oslo)'),
    ('advisories/eccc.json', 'eccc-canada', 'Active + expired + out-of-polygon ECCC alerts for Toronto (America/Toronto)'),
    ('advisories/meteoalarm.xml', 'meteoalarm', 'Active + expired MeteoAlarm Atom alerts for Berlin (Europe/Berlin)'),
    ('advisories/meteoalarm-cap.xml', 'meteoalarm', 'Full CAP XML linked from MeteoAlarm Atom for Berlin'),
]:
    files[rel] = {
        'kind': 'synthetic', 'source': src, 'capturedAtIso': captured_iso, 'note': note,
    }

manifest = {
    'version': 1,
    'pinnedNowIso': captured_iso,
    'pinnedNowMs': captured_ms,
    'userAgent': user_agent,
    'files': files,
}
write_json('MANIFEST.json', manifest)
print(f'Wrote MANIFEST.json ({len(files)} fixtures, pinnedNowIso={captured_iso})')
PYEOF
