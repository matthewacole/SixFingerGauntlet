// scripts/artificial.mjs - poll Cineplex for Artificial showtimes dated
// Dec 24, 2026 onward and record when each screening becomes bookable.
// Zero dependencies. Writes public/data/artificial.json only.
//
// "Listed" means the theatrical showtimes feed contains the film. "Bookable"
// means the ticketing seat-availability endpoint serves that session. The
// ntfy push (scripts/notify-artificial.mjs) fires only on the second event.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ARTIFICIAL,
  applySweep,
  makeInitialData,
  shouldSweep,
} from "./lib/artificial.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_PATH = path.join(ROOT, "public", "data", "artificial.json");

const THEATRICAL = "https://apis.cineplex.com/prod/cpx/theatrical/api";
const TICKETING = "https://apis.cineplex.com/prod/ticketing/api";
const API_KEY = "dcdac5601d864addbc2675a2e96cb1f8";
const HEADERS = {
  "Ocp-Apim-Subscription-Key": API_KEY,
  Accept: "application/json",
};
const CONCURRENCY = 6;

class FetchError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function getJson(url) {
  const res = await fetch(url, { headers: HEADERS });
  if (res.status === 204 || res.status === 404) return null;
  if (!res.ok) throw new FetchError(`HTTP ${res.status}`, res.status);
  return res.json();
}

async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        results[i] = await worker(items[i]);
      }
    }),
  );
  return results;
}

// Returns null for 204/404 (not yet on sale) so an availability failure can
// stay distinct from a normal "listed but tickets not live yet".
async function probeAvailability(theatreId, sessionId) {
  const url = `${TICKETING}/v1/theatre/${theatreId}/showtime/${sessionId}/seat-availability`;
  const res = await fetch(url, { headers: HEADERS });
  if (res.status === 204 || res.status === 404) {
    return { requested: true, bookable: false, error: false, status: res.status };
  }
  if (!res.ok) throw new FetchError(`HTTP ${res.status}`, res.status);
  const body = await res.json().catch(() => ({}));
  const seats = body?.seatAvailabilities;
  const count = seats && typeof seats === "object" ? Object.keys(seats).length : 0;
  return { requested: true, bookable: count > 0, error: false, status: res.status, seats: count };
}

function parseShowtimes(data, theatreId, date, fallbackName) {
  let theatreName = null;
  const sessions = new Map();

  for (const location of Array.isArray(data) ? data : []) {
    theatreName ??= location.theatre ?? location.theatreName ?? location.name ?? null;
    for (const dateEntry of location.dates ?? []) {
      for (const movie of dateEntry.movies ?? []) {
        if (!ARTIFICIAL.match.test(String(movie.name ?? ""))) continue;
        for (const experience of movie.experiences ?? []) {
          const types = Array.isArray(experience.experienceTypes)
            ? experience.experienceTypes.map(String)
            : [];
          for (const s of experience.sessions ?? []) {
            const id = String(s.vistaSessionId ?? "");
            if (!id || id === "undefined") continue;
            const existing = sessions.get(id);
            if (existing) {
              for (const t of types) if (!existing.experienceTypes.includes(t)) existing.experienceTypes.push(t);
              continue;
            }
            sessions.set(id, {
              id,
              theatreId: Number(theatreId),
              theatreName,
              auditorium: s.auditorium ?? "",
              date: String(s.showStartDateTime ?? date).slice(0, 10),
              start: s.showStartDateTime ?? "",
              experienceTypes: [...types],
              hoCategoryCode: s.areaCode ?? "0000000001",
              isSoldOut: Boolean(s.isSoldOut),
            });
          }
        }
      }
    }
  }

  return { theatreName: theatreName || fallbackName, sessions: [...sessions.values()] };
}

async function sweep() {
  const jobs = [];
  for (const theatreId of ARTIFICIAL.theatres) {
    for (const date of ARTIFICIAL.dates) jobs.push({ theatreId, date });
  }

  const results = await pool(jobs, CONCURRENCY, async ({ theatreId, date }) => {
    const url = `${THEATRICAL}/v1/showtimes?LocationId=${theatreId}&Date=${date}`;
    let data;
    try {
      data = await getJson(url);
    } catch (err) {
      return { theatreId, date, status: "error", sessions: [], message: err.message };
    }

    if (!data) return { theatreId, date, status: "not-on-sale", sessions: [] };

    const parsed = parseShowtimes(data, theatreId, date, `Theatre ${theatreId}`);
    if (!parsed.sessions.length) {
      return {
        theatreId,
        date,
        theatreName: parsed.theatreName,
        status: "no-film",
        sessions: [],
      };
    }

    // Availability has to be live for every listed session, not just new ones,
    // because "listed" and "bookable" can be days apart.
    const sessions = [];
    for (const session of parsed.sessions) {
      let availability;
      try {
        availability = await probeAvailability(theatreId, session.id);
      } catch (err) {
        availability = { requested: true, bookable: false, error: true, message: err.message };
      }
      sessions.push({ ...session, availability });
    }
    return {
      theatreId,
      date,
      theatreName: parsed.theatreName,
      status: "listed",
      sessions,
    };
  });

  return results;
}

async function readJsonOrNull(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

async function main() {
  const generatedAt = new Date().toISOString();
  const prev = await readJsonOrNull(DATA_PATH);

  if (process.env.ARTIFICIAL_FORCE !== "1" && !shouldSweep(prev, Date.parse(generatedAt))) {
    const last = prev?.generatedAt ?? "never";
    console.log(`Artificial: not due (last sweep ${last}; idle every 15 min, hot when waiting)`);
    return;
  }

  console.log(`Polling Artificial: ${ARTIFICIAL.theatres.length} theatres x ${ARTIFICIAL.dates.length} dates...`);
  const results = await sweep();
  const data = applySweep(prev ?? makeInitialData(generatedAt), { generatedAt, results });

  await mkdir(path.dirname(DATA_PATH), { recursive: true });
  await writeFile(DATA_PATH, `${JSON.stringify(data, null, 2)}\n`);

  const sessions = Object.values(data.sessions);
  const listed = sessions.filter((s) => s.listedNow).length;
  const bookable = sessions.filter((s) => s.bookableNow).length;
  const errors = results.filter((r) => r.status === "error").length;
  console.log(
    `Artificial: ${results.length} cells checked, ${errors} failed; ` +
      `${listed} listed, ${bookable} bookable, ${data.activity.length} activity entries retained.`,
  );
  console.log(`Wrote ${path.relative(ROOT, DATA_PATH)}`);
}

main().catch((err) => {
  // A failed sweep must never overwrite good data with an empty snapshot.
  console.error("Artificial poll failed:", err?.stack ?? err);
  process.exit(1);
});
