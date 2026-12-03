# WeatherGlass App Test Fixtures

Deterministic offline fixtures consumed by `FixtureTransport` (`app/tests/lib/fixture-transport.js`) across T0 and T1 test suites.

## Directory Layout

- `default/` — Baseline fixture set for the four default cities (`Bengaluru`, `San Francisco`, `London`, `Tokyo`) captured at one pinned instant via Open-Meteo `best_match`, one Open-Meteo geocoding result (`Berlin`), and empty advisory payloads for all four advisory sources (NOAA NWS, MET Norway, ECCC GeoMet, MeteoAlarm).
- `providers/` — Added by the `providers` workstream (8 Open-Meteo models, MET Norway, NOAA NWS, error bodies, and active/expired advisories).
- `location/` — Added by the `location` workstream (GeoClue / BigDataCloud / IP fixtures).

## `MANIFEST.json` Schema

Every fixture directory includes a `MANIFEST.json` documenting:

- `pinnedNowIso` / `pinnedNowMs`: UTC instant matching the capture window (used to seed `TestClock`).
- `userAgent`: Identifying user agent used during live capture.
- `files`: Per-file provenance map (`kind`: `"live"` or `"synthetic"`, `source`, `capturedAtIso`, and city/zone metadata where applicable).

## Rules

1. Never alter the app's identifying `USER_AGENT` when capturing live fixtures.
2. Fixture suites run through `FixtureTransport` — unmatched URLs always reject locally and never touch the network.
3. Keep live captures unmodified except for pretty-formatting if needed; synthesize only error bodies and empty collections.
