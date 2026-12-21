# Doomsday watch — historical record

The Avengers: Doomsday seat watch ran from November 30 through December 21, 2026 and has been sunset. Its data is frozen here as a historical record and is no longer refreshed.

## Frozen data

- `public/data/index.json` — final Doomsday snapshot, generated `2026-12-21T21:39:59.703Z`: 13 theatres, 138 unique showtimes, 73 auditoriums, 154 raw feed rows.
- `public/data/history.json` — good-seat history samples.
- `public/data/events.json` — seat-event ledger.
- `public/data/seatstate.json`, `public/data/seen.json`, `public/data/sent.json` — final notification and visibility state.
- `public/data/seats/*.json` — 138 per-showtime seat snapshots.

## Retired code

- `archive/doomsday/index.html` and `archive/doomsday/app.js` — the original Doomsday page, kept for provenance.
- `scripts/fetch.mjs`, `scripts/notify.mjs`, `scripts/backfill.mjs`, `scripts/cadence.mjs` — retained in the repo but no longer called by any workflow.

The live site now centres on the upcoming films/events catalogue. Doomsday data remains available from the repo at the paths above, and a short summary is linked from the site’s History tab.
