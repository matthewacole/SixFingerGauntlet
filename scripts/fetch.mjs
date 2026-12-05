// scripts/fetch.mjs — Avengers: Doomsday seat data fetcher
// Zero dependencies. Requires Node 18+ (global fetch).
//
// Outputs:
//   public/data/index.json          session index (no seat maps)
//   public/data/seats/{id}.json     seat map per session (lazy-loaded by the UI)
//   public/data/history.json        good-seat time series (sparse deltas)
//   public/data/seatstate.json      good-available seat ids per session (ledger baseline)
//   public/data/events.json         seat ledger: when a good seat appeared / was taken
//   public/data/seen.json           session id -> first/last seen (identity ledger)
//
// Cache:
//   cache/layouts/{theatreId}__{auditorium}.json   seat-layout, byte-identical per auditorium

import { mkdir, readFile, writeFile, readdir, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  makeEntry,
  observe,
  onSaleStamp,
  pruneWatch,
  shouldRebuild,
  shouldWatch,
} from "./lib/watch.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_DATA = path.join(ROOT, "public", "data");
const SEATS_DIR = path.join(PUBLIC_DATA, "seats");
const HISTORY_FILE = path.join(PUBLIC_DATA, "history.json");
const SEATSTATE_FILE = path.join(PUBLIC_DATA, "seatstate.json");
const EVENTS_FILE = path.join(PUBLIC_DATA, "events.json");
const SEEN_FILE = path.join(PUBLIC_DATA, "seen.json");
const WATCH_FILE = path.join(ROOT, "watch.json");
const LAYOUT_CACHE = path.join(ROOT, "cache", "layouts");

// How long a session id is remembered after it was last seen. Cineplex' API
// sometimes returns an incomplete showtime list for one poll (a theatre's whole
// day vanishes, then returns minutes later). Identity has to outlive a single
// snapshot or the same screening alerts twice: once when it appears, once when
// it comes back. A week is far beyond any such flicker.
// When this code first runs there is no seen.json, only the previous index. We
// know those sessions are not new, but not how old they are. Treat them as
// ancient: the alternative — using the previous snapshot's timestamp — badges
// every screening on the site as NEW for the first twelve hours.
const UNKNOWN_FIRST_SEEN = 0;

// How long a session id is remembered after it was last seen. Cineplex' API
// sometimes returns an incomplete showtime list for one poll (a theatre's whole
// day vanishes, then returns minutes later). Identity has to outlive a single
// snapshot or the same screening alerts twice: once when it appears, once when
// it comes back. A week is far beyond any such flicker.
const SEEN_MAX_AGE_DAYS = 7;

// Safety cap only — 30,000 samples is ~5 months at a 5-minute daytime cadence
// with 15-minute nights. The opening-week window produces well under 10,000.
const HISTORY_MAX_SAMPLES = 30000;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const THEATRICAL = "https://apis.cineplex.com/prod/cpx/theatrical/api";
const TICKETING = "https://apis.cineplex.com/prod/ticketing/api";
const API_KEY = "dcdac5601d864addbc2675a2e96cb1f8";

const HEADERS = {
  "Ocp-Apim-Subscription-Key": API_KEY,
  Accept: "application/json",
};

// Exactly 13 theatres: Toronto + Vaughan only.
const THEATRES = [
  7260, 7130, 7402, 7400, 7406, 7298, 7199, 7408, 7115, 7253, 7404, 7139, 7240,
];

// Opening week. Dec 17 = preview, Dec 18 = opening day.
const DATES = ["2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20", "2026-12-21"];

const FILM_MATCH = /avengers/i;
const FILM = {
  id: 34362,
  slug: "avengers-doomsday",
  title: "Avengers: Doomsday",
  runtime: 151,
  opens: "2026-12-18",
  preview: "2026-12-17",
};

const CONCURRENCY = 6;

// ---------------------------------------------------------------------------
// THE SEAT FILTER RULE (final, user-specified)
//
//  1. Filter out rows with double-letter labels (AA, BB, CC, ...).
//  2. Exception: Yonge-Dundas AVX #7 has no double-letter rows -> filter A-G.
//  3. Filter out every Wheelchair and Companion seat, in every house.
//
// Returns true if the seat should be EXCLUDED from counts, sorting and alerts.
// ---------------------------------------------------------------------------
function isFilteredOut(rowLabel, seatType, auditorium, theatreId) {
  const access = seatType === "Wheelchair" || seatType === "Companion";
  if (access) return true;

  const doubleLetter = /^[A-Z]{2}$/.test(rowLabel ?? "");
  if (doubleLetter) return true;

  if (
    theatreId === 7130 &&
    auditorium === "AVX #7" &&
    ["A", "B", "C", "D", "E", "F", "G"].includes(rowLabel)
  ) {
    return true;
  }

  return false;
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

class FetchError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function getJson(url, { allowNoContent = false } = {}) {
  const res = await fetch(url, { headers: HEADERS });

  // 204 = date not on sale yet. Normal, not an error.
  if (res.status === 204) {
    if (allowNoContent) return null;
    throw new FetchError(`204 No Content: ${url}`, 204);
  }
  if (!res.ok) {
    throw new FetchError(`HTTP ${res.status} for ${url}`, res.status);
  }
  return res.json();
}

// Bounded-concurrency map. Preserves input order.
async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await worker(items[i], i);
    }
  });
  await Promise.all(runners);
  return results;
}

// ---------------------------------------------------------------------------
// Previous run — index + identity ledger
// ---------------------------------------------------------------------------

async function readJsonOrNull(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

// `firstSeen` has to outlive a single snapshot. Cineplex' showtime API
// occasionally returns a partial day and restores it a few minutes later; if
// identity lived only in index.json the same screening would be "new" twice.
async function loadSeen() {
  const parsed = await readJsonOrNull(SEEN_FILE);
  if (parsed && parsed.v === 1 && parsed.sessions && typeof parsed.sessions === "object") {
    return parsed;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Step 1 — showtimes
// ---------------------------------------------------------------------------

async function fetchShowtimes() {
  const jobs = [];
  for (const theatreId of THEATRES) {
    for (const date of DATES) jobs.push({ theatreId, date });
  }

  const rows = await pool(jobs, CONCURRENCY, async ({ theatreId, date }) => {
    const url = `${THEATRICAL}/v1/showtimes?LocationId=${theatreId}&Date=${date}`;
    try {
      const data = await getJson(url, { allowNoContent: true });
      return { theatreId, date, data };
    } catch (err) {
      console.warn(`  ! showtimes ${theatreId} ${date}: ${err.message}`);
      return { theatreId, date, data: null, failed: true };
    }
  });

  // Theatres come back with names inside the showtimes payload.
  const theatreNames = new Map();
  const bySession = new Map();
  let rawRows = 0;
  let failed = 0;
  const failedJobs = [];

  for (const { theatreId, date, data, failed: isFailed } of rows) {
    if (isFailed) {
      failed++;
      failedJobs.push({ theatreId, date });
    }
    if (!data) continue;

    for (const location of data) {
      // Showtimes payload names it `theatre`, not `theatreName`.
      const name = location.theatre ?? location.theatreName ?? location.name;
      if (name && !theatreNames.has(theatreId)) theatreNames.set(theatreId, name);

      for (const dateEntry of location.dates ?? []) {
        for (const movie of dateEntry.movies ?? []) {
          if (!FILM_MATCH.test(movie.name ?? "")) continue;

          for (const experience of movie.experiences ?? []) {
            // experienceTypes lives on the EXPERIENCE, not on the session.
            const expTypes = Array.isArray(experience.experienceTypes)
              ? experience.experienceTypes
              : [];

            for (const session of experience.sessions ?? []) {
              rawRows++;
              const id = String(session.vistaSessionId);

              // Dedup: the same vistaSessionId repeats across experienceTypes
              // and areaCodes. Merge, never count twice.
              const existing = bySession.get(id);

              if (existing) {
                for (const t of expTypes) {
                  if (!existing.experienceTypes.includes(t)) existing.experienceTypes.push(t);
                }
                if (!existing.areaCodes.includes(session.areaCode)) {
                  existing.areaCodes.push(session.areaCode);
                }
                // Keep the lowest order so sorting stays stable.
                if ((experience.order ?? 99) < existing.order) existing.order = experience.order;
                continue;
              }

              bySession.set(id, {
                id,
                theatreId,
                auditorium: session.auditorium,
                start: session.showStartDateTime,
                date: (session.showStartDateTime ?? "").slice(0, 10),
                seatsRemaining: session.seatsRemaining ?? null,
                isSoldOut: Boolean(session.isSoldOut),
                experienceTypes: [...expTypes],
                areaCodes: [session.areaCode].filter(Boolean),
                // The API's own ticketingUrl uses areaCode as HOCategoryCode.
                hoCategoryCode: session.areaCode ?? "0000000001",
                order: experience.order ?? 99,
              });
            }
          }
        }
      }
    }
  }

  return {
    sessions: [...bySession.values()],
    theatreNames,
    rawRows,
    failedRequests: failed,
    failedJobs,
  };
}

// ---------------------------------------------------------------------------
// Step 2 — seat layout (cached per auditorium)
// ---------------------------------------------------------------------------

async function loadLayoutCache() {
  const cache = new Map();
  if (!existsSync(LAYOUT_CACHE)) return cache;
  for (const file of await readdir(LAYOUT_CACHE)) {
    if (!file.endsWith(".json")) continue;
    try {
      const raw = await readFile(path.join(LAYOUT_CACHE, file), "utf8");
      cache.set(file.replace(/\.json$/, ""), JSON.parse(raw));
    } catch {
      /* corrupt cache entry — refetch */
    }
  }
  return cache;
}

async function fetchLayoutForSession(theatreId, sessionId, auditorium, cache) {
  const key = `${theatreId}__${String(auditorium).replace(/[^\w#-]+/g, "_")}`;
  if (cache.has(key)) return cache.get(key);

  const url = `${TICKETING}/v1/theatre/${theatreId}/showtime/${sessionId}/seat-layout`;
  const layout = await getJson(url);
  cache.set(key, layout);

  await mkdir(LAYOUT_CACHE, { recursive: true });
  await writeFile(path.join(LAYOUT_CACHE, `${key}.json`), JSON.stringify(layout));
  return layout;
}

// ---------------------------------------------------------------------------
// Step 3 — seat availability (must be live, never cached)
// ---------------------------------------------------------------------------

async function fetchAvailability(theatreId, sessionId) {
  const url = `${TICKETING}/v1/theatre/${theatreId}/showtime/${sessionId}/seat-availability`;
  return getJson(url, { allowNoContent: true });
}

// ---------------------------------------------------------------------------
// Step 4 — merge layout + availability into a renderable seat map
// ---------------------------------------------------------------------------

function buildSeatMap(layout, availability, theatreId, auditorium) {
  const statuses = availability?.seatAvailabilities ?? {};
  const groups = ["standardSeats", "dboxSeats", "balconySeats"];

  const rows = [];
  const seenLabels = new Set();

  for (const group of groups) {
    for (const row of layout?.[group]?.rows ?? []) {
      // Aisle placeholders have label === null. Skip them.
      if (row.label == null) continue;

      // Row labels can repeat after group merging (7260 AVX #1 yields ...J,K,J,K).
      const dedupeKey = `${group}:${row.label}`;
      if (seenLabels.has(dedupeKey)) continue;
      seenLabels.add(dedupeKey);

      const seats = [];
      for (const seat of row.seats ?? []) {
        const filtered = isFilteredOut(row.label, seat.type, auditorium, theatreId);
        seats.push({
          id: seat.id,
          label: seat.label,
          column: seat.column,
          type: seat.type,
          status: statuses[seat.id] ?? "Unknown",
          filtered,
        });
      }

      rows.push({
        label: row.label,
        group,
        physicalNumber: row.physicalNumber,
        seats,
      });
    }
  }

  // Array order is front -> back within each group, but D-BOX rows are appended
  // last. Sort so the render is front-to-back by the screen, tolerating holes.
  const order = buildRowOrder(rows);

  const counts = { total: 0, open: 0, filtered: 0, openFiltered: 0, broken: 0 };
  for (const row of rows) {
    for (const seat of row.seats) {
      counts.total++;
      if (seat.status === "Broken") counts.broken++;
      if (seat.filtered) counts.filtered++;
      const isOpen = seat.status === "Available";
      if (isOpen) counts.open++;
      if (isOpen && seat.filtered) counts.openFiltered++;
    }
  }

  // "Good seats" = open AND not filtered.
  const goodSeats = counts.open - counts.openFiltered;

  // Contiguous blocks of usable seats, per physical row, largest first. The
  // browser only receives sparse seat IDs (1_10_10) which carry no column, so
  // adjacency — "can two of us sit together?" — has to be measured here, where
  // the full seat map is already in hand. Twelve entries is plenty for a party
  // picker and keeps index.json small.
  const runLengths = [];
  for (const row of rows) {
    let run = 0;
    let prev = null;
    for (const seat of [...row.seats].sort((a, b) => (a.column ?? 0) - (b.column ?? 0))) {
      const usable = seat.status === "Available" && !seat.filtered;
      if (usable) {
        run = prev !== null && seat.column === prev + 1 ? run + 1 : 1;
      } else if (run) {
        runLengths.push(run);
        run = 0;
      }
      prev = seat.column;
    }
    if (run) runLengths.push(run);
  }
  runLengths.sort((a, b) => b - a);
  counts.runs = runLengths.slice(0, 12);

  // Some auditoria (e.g. Empress Walk Aud #4) list D-BOX or balcony seats as
  // separate rows that reuse a standard row's label. They are distinct
  // physical rows, so keep both: the old `rows.find(label)` silently dropped
  // one group's seats from the map while the counts above still included
  // them — phantom "good seats" that could never be seen, tracked or alerted.
  // Within a repeated label, order by physical depth so D-BOX rows sit where
  // the theatre says they do.
  const ordered = [];
  for (const label of order) {
    ordered.push(
      ...rows
        .filter((r) => r.label === label)
        .sort((a, b) => (a.physicalNumber ?? 0) - (b.physicalNumber ?? 0)),
    );
  }

  return {
    theatreId,
    auditorium,
    rows: ordered,
    counts: { ...counts, goodSeats },
    legend: layout?.seatLegendTypes ?? ["Standard", "Companion", "Wheelchair"],
    totalRows: layout?.totalRows ?? rows.length,
    totalColumns: layout?.totalColumns ?? null,
  };
}

// Front-to-back row ordering. Merge by LABEL, never physicalNumber — the
// dbox/balcony groups carry their own physicalNumber that collides with
// standard numbering.
function buildRowOrder(rows) {
  const labels = [];
  const seen = new Set();

  // Front-block rows first: double-letter rows, then any special front block,
  // then single-letter rows in natural order. Aisle gaps are preserved by
  // keeping null-labelled slots out of the data entirely.
  const isDouble = (l) => /^[A-Z]{2}$/.test(l);

  const doubleRows = rows.filter((r) => isDouble(r.label)).map((r) => r.label);
  const singleRows = rows
    .filter((r) => !isDouble(r.label))
    .map((r) => r.label);

  // Yonge-Dundas AVX #7: D-BOX row H must sit behind row G, not at the end.
  const natural = (a, b) => a.localeCompare(b, "en", { numeric: true });

  const push = (l) => {
    if (l == null || seen.has(l)) return;
    seen.add(l);
    labels.push(l);
  };

  for (const l of [...doubleRows].sort(natural)) push(l);
  for (const l of singleRows) push(l);

  return labels;
}

// ---------------------------------------------------------------------------
// Step 5 — booking link
// ---------------------------------------------------------------------------

function bookingUrl(session) {
  const p = new URLSearchParams({
    deepLinkToSession: "true",
    filmSlug: FILM.slug,
    VistaSessionId: session.id,
    VistaHOCategoryCode: session.hoCategoryCode || "0000000001",
    LocationId: String(session.theatreId),
    IsSeriesShowtime: "False",
    utm_medium: "showtimesapi",
  });
  return `https://www.cineplex.com/Movie/${FILM.slug}?${p}`;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const generatedAt = new Date().toISOString();
  const runMs = Date.parse(generatedAt);

  console.log("Fetching showtimes…");
  const { sessions, theatreNames, rawRows, failedRequests, failedJobs } = await fetchShowtimes();
  console.log(
    `  ${rawRows} raw rows -> ${sessions.length} unique sessions (${failedRequests} failed requests)`,
  );

  if (sessions.length === 0) {
    console.error("No sessions found. Aborting without writing output.");
    process.exit(1);
  }

  // A failed showtime request for one (theatre, date) must not erase that day.
  // Dumping the previous snapshot of those sessions back in keeps the site whole
  // and stops the next healthy poll from announcing them all as new screenings.
  const prevIndex = await readJsonOrNull(path.join(PUBLIC_DATA, "index.json"));
  const carried = [];
  if (failedJobs.length && Array.isArray(prevIndex?.sessions)) {
    const freshKeys = new Set(sessions.map((s) => `${s.theatreId}|${s.date}`));
    const seenCarried = new Set();
    for (const job of failedJobs) {
      const key = `${job.theatreId}|${job.date}`;
      if (freshKeys.has(key)) continue; // another job covered this day
      for (const s of prevIndex.sessions) {
        if (String(s.theatreId) !== String(job.theatreId) || s.date !== job.date) continue;
        if (seenCarried.has(String(s.id))) continue;
        seenCarried.add(String(s.id));
        carried.push(s);
      }
    }
    if (carried.length) {
      console.warn(
        `  carried forward ${carried.length} sessions from ${failedJobs.length} failed theatre-day(s)`,
      );
      // Keep venue names when a whole theatre failed to answer.
      for (const s of carried) {
        if (!theatreNames.has(s.theatreId) && s.theatreName) {
          theatreNames.set(s.theatreId, s.theatreName);
        }
      }
    }
  }

  const cache = await loadLayoutCache();
  console.log(`Layout cache: ${cache.size} auditoria on disk`);

  // Resolve layout per unique (theatre, auditorium) using one real session id.
  const layoutKey = (s) => `${s.theatreId}__${String(s.auditorium).replace(/[^\w#-]+/g, "_")}`;
  const firstSessionByAuditorium = new Map();
  for (const s of sessions) {
    const k = layoutKey(s);
    if (!firstSessionByAuditorium.has(k)) firstSessionByAuditorium.set(k, s);
  }
  console.log(`Unique auditoria: ${firstSessionByAuditorium.size}`);

  const layoutFailures = new Set();
  for (const [key, s] of firstSessionByAuditorium) {
    if (cache.has(key)) continue;
    try {
      await fetchLayoutForSession(s.theatreId, s.id, s.auditorium, cache);
    } catch (err) {
      console.warn(`  ! layout ${key}: ${err.message}`);
      layoutFailures.add(key);
    }
  }
  console.log(
    `Layouts cached: ${[...firstSessionByAuditorium.keys()].filter((k) => cache.has(k)).length}/${firstSessionByAuditorium.size}`,
  );

  // Availability — must be live for every session.
  console.log(`Fetching availability for ${sessions.length} sessions…`);
  let availDone = 0;
  let availFailed = 0;

  await pool(sessions, CONCURRENCY, async (session) => {
    try {
      session._availability = await fetchAvailability(session.theatreId, session.id);
    } catch (err) {
      availFailed++;
      session._availability = null;
      session._availError = err.message;
    }
    availDone++;
    if (availDone % 50 === 0) process.stdout.write(`  ${availDone}/${sessions.length}\r`);
  });
  console.log(`  availability done (${availFailed} failed)`);

  // Build outputs
  const indexSessions = [];
  const seatFiles = new Set();
  const goodSeatsBySession = new Map();

  for (const session of sessions) {
    const key = layoutKey(session);
    const layout = cache.get(key);
    const theatreName = theatreNames.get(session.theatreId) ?? `Theatre ${session.theatreId}`;

    const isPreview = session.date === FILM.preview;

    if (layout && session._availability) {
      const seatMap = buildSeatMap(
        layout,
        session._availability,
        session.theatreId,
        session.auditorium,
      );

      await mkdir(SEATS_DIR, { recursive: true });
      await writeFile(
        path.join(SEATS_DIR, `${session.id}.json`),
        JSON.stringify(seatMap),
      );
      seatFiles.add(`${session.id}.json`);

      // Good = available AND not filtered. The ledger diffs these per session.
      const good = [];
      for (const row of seatMap.rows) {
        for (const seat of row.seats) {
          if (seat.status === "Available" && !seat.filtered) good.push([seat.id, seat.label]);
        }
      }
      goodSeatsBySession.set(String(session.id), good);

      // "On sale" means the ticketing system is serving this showing, not that
      // seats are left. A 204/404/empty response is listed-but-not-yet-
      // purchasable; a sold-out showtime is on sale with nothing left.
      //
      // The Dec 17 placeholders were the exception that proves the rule: the
      // API said `isSoldOut: true` while every seat still read Available. That
      // contradiction is not a real on-sale, so it starts a watch instead of
      // claiming a full room is purchasable.
      const contradictory = Boolean(session.isSoldOut) && seatMap.counts.open > 0;
      const onSale =
        !contradictory &&
        (Boolean(session.isSoldOut) ||
          (seatMap.counts.total > 0 && seatMap.counts.open > 0));

      indexSessions.push({
        id: session.id,
        theatreId: session.theatreId,
        theatreName,
        auditorium: session.auditorium,
        start: session.start,
        date: session.date,
        isPreview,
        experienceTypes: session.experienceTypes,
        order: session.order,
        isVip:
          /\bVIP\b/i.test(session.auditorium ?? "") ||
          session.experienceTypes.some((t) => /VIP/i.test(t)),
        isSoldOut: session.isSoldOut,
        hasSeatMap: true,
        onSale,
        notOnSale: contradictory,
        counts: seatMap.counts,
        bookingUrl: bookingUrl(session),
      });
    } else {
      // Degrade gracefully: keep the session, show raw number only.
      // Distinguish "Cineplex says this is not purchasable yet" (204 / no
      // layout) from a transient failure. Only the former starts a watch;
      // a network hiccup must not push a "not on sale yet" alert.
      const layoutFailed = layoutFailures.has(key);
      const availabilityServed = session._availability != null;
      const notOnSale = !availabilityServed && !session._availError && !layoutFailed;
      indexSessions.push({
        id: session.id,
        theatreId: session.theatreId,
        theatreName,
        auditorium: session.auditorium,
        start: session.start,
        date: session.date,
        isPreview,
        experienceTypes: session.experienceTypes,
        order: session.order,
        isVip:
          /\bVIP\b/i.test(session.auditorium ?? "") ||
          session.experienceTypes.some((t) => /VIP/i.test(t)),
        isSoldOut: session.isSoldOut,
        hasSeatMap: false,
        // No usable seat map: the showtime's own sold-out flag, or a 200
        // availability body we could not render, is the on-sale evidence.
        onSale: Boolean(session.isSoldOut) || availabilityServed,
        notOnSale,
        rawSeatsRemaining: session.seatsRemaining,
        counts: null,
        bookingUrl: bookingUrl(session),
        error:
          session._availError ??
          (!layout ? "layout unavailable" : "not on sale yet"),
      });
    }
  }

  // Carried-forward sessions keep their previous rendering verbatim. Their seat
  // files have to stay on disk, so register them before the cleanup below.
  for (const s of carried) {
    indexSessions.push(s);
    if (s.hasSeatMap) seatFiles.add(`${s.id}.json`);
  }

  // Identity: stamp the poll that first saw each session. Existing ids inherit
  // their timestamp from seen.json (or, on the very first run of this code, from
  // the previous index), so migrating does not announce 400 old screenings as
  // new. Ids missing everywhere are genuinely new this run.
  const seen = await loadSeen();
  const prevById = new Map((prevIndex?.sessions ?? []).map((s) => [String(s.id), s]));
  const seenSessions = { ...(seen?.sessions ?? {}) };

  for (const s of indexSessions) {
    const id = String(s.id);
    let first = seenSessions[id]?.[0];
    if (!Number.isFinite(first)) {
      const prev = prevById.get(id);
      const inherited = Date.parse(prev?.firstSeen ?? "");
      first = Number.isFinite(inherited)
        ? inherited
        : prev
          ? UNKNOWN_FIRST_SEEN
          : runMs;
    }
    s.firstSeen = new Date(first).toISOString();
    seenSessions[id] = [first, runMs];
  }

  // When each showing first became purchasable, for the site's "on sale now"
  // chip. Legacy snapshots get 0, not "now", so the first deploy after this
  // code does not badge every existing showing as freshly on sale.
  for (const s of indexSessions) {
    const prev = prevById.get(String(s.id));
    s.onSaleAt = onSaleStamp(s, prev, runMs);
  }

  // Watch list: new showings that are listed but not yet purchasable. The site
  // counts down 15 minutes; the record survives until a seat is actually taken
  // (notify.mjs sends the second alert) or the showing starts. "Seat map went
  // live" is not enough — three Dec 17 placeholders returned a full map and
  // were pulled an hour later without ever selling a seat.
  const watchPrev = await readJsonOrNull(WATCH_FILE);
  const watchSessions = { ...(watchPrev?.sessions ?? {}) };
  for (const s of indexSessions) {
    const id = String(s.id);
    const existing = watchSessions[id];
    if (!existing && shouldWatch(s, runMs)) {
      watchSessions[id] = makeEntry(s, runMs);
    } else if (!existing && shouldRebuild(s, runMs)) {
      // watch.json was lost but the showing is recent and still not on sale.
      // Rebuild the entry from the identity ledger so the second alert can
      // still fire; its countdown is anchored to the original firstSeen.
      watchSessions[id] = makeEntry(s, Date.parse(s.firstSeen));
    } else if (existing) {
      watchSessions[id] = observe(existing, s, runMs).entry;
    }
  }
  const watch = {
    v: 1,
    at: generatedAt,
    sessions: pruneWatch(watchSessions, runMs),
  };

  // Keep recently vanished ids for a week so a screening that flickers out of
  // the API and returns is not treated as new twice.
  for (const [id, v] of Object.entries(seenSessions)) {
    if (!Array.isArray(v) || !Number.isFinite(v[0]) || !Number.isFinite(v[1])) {
      delete seenSessions[id];
    } else if (runMs - v[1] > SEEN_MAX_AGE_DAYS * 86400000) {
      delete seenSessions[id];
    }
  }

  // Remove seat files for sessions that no longer exist.
  if (existsSync(SEATS_DIR)) {
    for (const file of await readdir(SEATS_DIR)) {
      if (!seatFiles.has(file)) await unlink(path.join(SEATS_DIR, file));
    }
  }

  indexSessions.sort((a, b) =>
    a.date === b.date
      ? a.start.localeCompare(b.start) || a.theatreName.localeCompare(b.theatreName)
      : a.date.localeCompare(b.date),
  );

  const index = {
    generatedAt,
    film: FILM,
    dates: DATES,
    theatres: THEATRES.map((id) => ({
      id,
      name: theatreNames.get(id) ?? `Theatre ${id}`,
    })),
    sessions: indexSessions,
    stats: {
      rawRows,
      uniqueSessions: sessions.length,
      withSeatMap: indexSessions.filter((s) => s.hasSeatMap).length,
      carriedForward: carried.length,
      auditoria: firstSessionByAuditorium.size,
      failedShowtimeRequests: failedRequests,
      failedAvailabilityRequests: availFailed,
      layoutFailures: [...layoutFailures],
    },
  };

  await mkdir(PUBLIC_DATA, { recursive: true });
  await writeFile(path.join(PUBLIC_DATA, "index.json"), JSON.stringify(index, null, 2));
  await writeFile(SEEN_FILE, `${JSON.stringify({ v: 1, at: generatedAt, sessions: seenSessions })}\n`);

  // Written after index.json so a crash cannot leave the site pointing at a
  // session the watch file has already forgotten.
  await writeFile(WATCH_FILE, `${JSON.stringify(watch, null, 2)}\n`);

  // History is best-effort: a failure here must never fail the data job.
  let historyStats = null;
  try {
    historyStats = await recordHistory(index.sessions, index.generatedAt);
  } catch (err) {
    console.warn(`[history] skipped: ${err.message}`);
  }

  // The seat ledger is best-effort too.
  let ledgerStats = null;
  try {
    ledgerStats = await recordLedger(goodSeatsBySession, index.sessions, index.generatedAt);
  } catch (err) {
    console.warn(`[ledger] skipped: ${err.message}`);
  }

  console.log("");
  console.log("Wrote public/data/index.json");
  console.log(`  sessions:        ${index.stats.withSeatMap}/${index.sessions.length} with seat maps`);
  console.log(`  seat files:      ${seatFiles.size}`);
  console.log(`  auditoria:       ${index.stats.auditoria}`);
  console.log(`  failed:          ${failedRequests} showtimes, ${availFailed} availability`);
  if (carried.length) console.log(`  carried forward: ${carried.length} sessions`);
  console.log(`  watch:           ${Object.keys(watch.sessions).length} pending`);

  const totalGood = index.sessions.reduce((n, s) => n + (s.counts?.goodSeats ?? 0), 0);
  console.log(`  good seats now:  ${totalGood}`);

  if (historyStats) {
    console.log(
      `  history:         ${historyStats.samples} samples · ${historyStats.changed} changed · ` +
        `${historyStats.bytes} bytes`,
    );
  }

  if (ledgerStats) {
    console.log(
      ledgerStats.baseline
        ? `  ledger:          baseline captured · ${ledgerStats.open} seats on watch`
        : `  ledger:          ${ledgerStats.appeared} appeared · ${ledgerStats.claimed} claimed · ` +
            `${ledgerStats.open} open · ${ledgerStats.bytes} bytes`,
    );
  }
}

// ---------------------------------------------------------------------------
// History: a sparse time series of good seats per session.
//
// Storing every session every 15 minutes would be ~9 MB by opening night.
// Most sessions do not change between runs, so only the deltas are kept:
//
//   { v: 1, baseAt, base: { sessionId: goodSeats }, samples: [{ t, d: {...} }] }
//
// Replaying `samples` over `base` reconstructs any point in time. The site
// derives date/theatre/showing series from that replay.
//
// Sessions with no seat map this run (counts === null) are carried forward
// untouched — a transient Cineplex failure must not look like seats vanishing.
// ---------------------------------------------------------------------------

async function recordHistory(sessions, nowIso) {
  const current = new Map();
  for (const s of sessions) {
    const n = s.counts?.goodSeats;
    if (Number.isFinite(n)) current.set(String(s.id), n);
  }

  let hist = null;
  try {
    const parsed = JSON.parse(await readFile(HISTORY_FILE, "utf8"));
    if (
      parsed &&
      parsed.v === 1 &&
      parsed.base &&
      typeof parsed.base === "object" &&
      Array.isArray(parsed.samples)
    ) {
      hist = parsed;
    }
  } catch {
    // Missing or corrupt file — start a fresh baseline rather than crash.
  }

  let changed = 0;

  if (!hist) {
    hist = {
      v: 1,
      baseAt: nowIso,
      base: Object.fromEntries(current),
      samples: [],
    };
    changed = current.size;
  } else {
    // Recover the last recorded state so the delta is against what the site
    // already knows, not against this run's own data.
    const prev = new Map(Object.entries(hist.base));
    for (const smp of hist.samples) {
      for (const [id, v] of Object.entries(smp.d ?? {})) prev.set(id, v);
    }

    const d = {};
    for (const [id, v] of current) {
      if (prev.get(id) !== v) d[id] = v;
    }
    changed = Object.keys(d).length;

    // An empty delta still gets a timestamp so the chart has a point for
    // every refresh — a flat line is information too.
    hist.samples.push({ t: nowIso, d });

    if (hist.samples.length > HISTORY_MAX_SAMPLES) {
      // Fold the oldest deltas into the baseline so replay stays correct.
      const drop = hist.samples.length - HISTORY_MAX_SAMPLES;
      for (let i = 0; i < drop; i++) {
        const smp = hist.samples[i];
        for (const [id, v] of Object.entries(smp.d ?? {})) hist.base[id] = v;
        hist.baseAt = smp.t;
      }
      hist.samples = hist.samples.slice(drop);
    }
  }

  const serialized = JSON.stringify(hist);
  await writeFile(HISTORY_FILE, serialized);

  return {
    samples: hist.samples.length,
    changed,
    bytes: serialized.length,
  };
}

// ---------------------------------------------------------------------------
// Ledger: which GOOD seats appeared, and when they were taken.
//
// seatstate.json is the previous run's set of good-available seat ids per
// session. Diffing it against this run's seat maps gives two events:
//
//   appeared : a good seat is available now but was not last run
//   claimed  : a seat that appeared while we were watching is gone now
//
// Events are append-only until Dec 31 (the whole run), stored compactly as
// [seatId, label, sessionId, appearedMs, claimedMs|null] — an object form
// would triple the file size for no benefit.
//
// Baseline seats (available before monitoring began) never generate events;
// they are not "newly available". Sessions without a seat map this run are
// carried forward untouched, so a Cineplex hiccup cannot claim 200 tickets.
// ---------------------------------------------------------------------------

// A session going from a healthy stock to zero in one poll is almost always
// an API glitch, not a sell-out. Below this many seats a full wipe is plausible.
const LEDGER_WIPE_GUARD = 25;

async function recordLedger(goodBySession, indexSessions, nowIso) {
  const nowMs = Date.parse(nowIso);
  const live = new Set(indexSessions.map((s) => String(s.id)));

  let seatState = null;
  try {
    const parsed = JSON.parse(await readFile(SEATSTATE_FILE, "utf8"));
    // v2: duplicate-label rows (D-BOX/balcony sharing a standard label) are now
    // rendered and tracked. A v1 file cannot be trusted as a diff baseline —
    // the newly visible seats were never in it — so reject it and take one
    // silent baseline instead of firing a burst of fake "appeared" events.
    if (parsed && parsed.v === 2 && parsed.sessions && typeof parsed.sessions === "object") {
      seatState = parsed;
    }
  } catch {
    // Missing or corrupt — this run becomes the baseline.
  }

  let tape = null;
  try {
    const parsed = JSON.parse(await readFile(EVENTS_FILE, "utf8"));
    if (parsed && parsed.v === 1 && Array.isArray(parsed.events)) tape = parsed;
  } catch {
    // Missing file — start an empty ledger.
  }

  const baseline = !seatState;
  const prevSessions = new Map(Object.entries(seatState?.sessions ?? {}));
  const events = tape?.events ?? [];

  // Index of currently-open entries, so a claim can close the right one.
  const openByKey = new Map();
  for (const e of events) {
    if (e[4] == null) openByKey.set(`${e[2]}:${e[0]}`, e);
  }

  let appeared = 0;
  let claimed = 0;
  const nextSessions = {};

  // Showings that no longer exist: close anything still open on them.
  for (const [sid, seats] of prevSessions) {
    if (live.has(sid)) continue;
    for (const seatId of seats) {
      const key = `${sid}:${seatId}`;
      const e = openByKey.get(key);
      if (e) {
        e[4] = nowMs;
        openByKey.delete(key);
        claimed++;
      }
    }
  }

  for (const sid of live) {
    const good = goodBySession.get(sid);

    if (!good) {
      // No seat map this run — carry the previous set forward untouched.
      if (prevSessions.has(sid)) nextSessions[sid] = prevSessions.get(sid);
      continue;
    }

    const prev = prevSessions.get(sid);
    if (baseline || !prev) {
      // First sighting of this session is the baseline, not news.
      nextSessions[sid] = good.map(([id]) => id);
      continue;
    }

    const prevSet = new Set(prev);
    const nowSet = new Set();

    for (const [id, label] of good) {
      nowSet.add(id);
      if (prevSet.has(id)) continue;

      const key = `${sid}:${id}`;
      if (openByKey.has(key)) continue; // already on the watch list
      const e = [id, label, sid, nowMs, null];
      events.push(e);
      openByKey.set(key, e);
      appeared++;
    }

    const suspicious = prevSet.size >= LEDGER_WIPE_GUARD && nowSet.size === 0;

    if (!suspicious) {
      for (const id of prev) {
        if (nowSet.has(id)) continue;
        const key = `${sid}:${id}`;
        const e = openByKey.get(key);
        if (e) {
          e[4] = nowMs;
          openByKey.delete(key);
          claimed++;
        }
      }
    }

    nextSessions[sid] = [...nowSet];
  }

  const stateOut = JSON.stringify({ v: 2, at: nowIso, sessions: nextSessions });
  const eventsOut = JSON.stringify({ v: 1, at: nowIso, events });

  await mkdir(PUBLIC_DATA, { recursive: true });
  await writeFile(SEATSTATE_FILE, stateOut);
  await writeFile(EVENTS_FILE, eventsOut);

  return {
    baseline,
    appeared,
    claimed,
    open: events.reduce((n, e) => n + (e[4] == null ? 1 : 0), 0),
    bytes: eventsOut.length,
  };
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
