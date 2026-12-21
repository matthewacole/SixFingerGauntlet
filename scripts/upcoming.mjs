// scripts/upcoming.mjs - build a static catalogue of upcoming Cineplex films
// and events, plus any screenings already on sale at the 13 tracked
// Toronto/Vaughan theatres. Catalogue-only titles never expose screening times.
//
// Zero dependencies. Writes public/data/upcoming.json only.

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { THEATRES } from "./lib/theatres.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_PATH = path.join(ROOT, "public", "data", "upcoming.json");

const THEATRICAL = "https://apis.cineplex.com/prod/cpx/theatrical/api";
const API_KEY = "dcdac5601d864addbc2675a2e96cb1f8";
const HEADERS = {
  "Ocp-Apim-Subscription-Key": API_KEY,
  Accept: "application/json",
};
const CONCURRENCY = 6;

class FetchError extends Error {
  constructor(message, status) {
    this.status = status;
    super(message);
  }
}

async function getJson(url, timeoutMs = 20000) {
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(timeoutMs) });
  if (res.status === 204 || res.status === 404) return null;
  if (!res.ok) throw new FetchError(`HTTP ${res.status}`, res.status);
  return res.json();
}

async function pool(items, limit, worker) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        out[i] = await worker(items[i]);
      }
    }),
  );
  return out;
}

function todayEastern() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (type) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function isoDate(value) {
  return String(value ?? "").slice(0, 10);
}

function norm(value) {
  return String(value ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\(.*?\)/g, "")
    .replace(/[^a-z0-9]+/gi, " ")
    .trim()
    .toLowerCase();
}

function posterOf(item) {
  return (
    item.largePosterImageUrl ||
    item.mediumPosterImageUrl ||
    item.smallPosterImageUrl ||
    null
  );
}

function ratingInfoOf(item) {
  const ratings = Array.isArray(item.ratings) ? item.ratings : [];
  const chosen = ratings.find((r) => r?.provinceCode === "ON") || ratings[0];
  const warnings = [...new Set(ratings.flatMap((r) => (Array.isArray(r?.warnings) ? r.warnings : [])))].filter(Boolean);
  return {
    rating: String(chosen?.rating ?? "").trim(),
    ratingDescription: String(chosen?.ratingDescription ?? "").trim(),
    contentWarnings: warnings,
  };
}

// Cineplex returns a Brightcove reference ID, not a playable URL. A public
// player iframe resolves it directly, so no policy key or extra API call is
// needed on the site. This is the ad-free player Cineplex exposes in its bundle.
function trailerUrl(ref) {
  const id = String(ref ?? "").trim();
  if (!id) return null;
  return `https://players.brightcove.net/823022174001/D4C5Q0axA_default/index.html?videoId=${encodeURIComponent(id)}`;
}

function catalogueItem(item, kind) {
  const id = String(item.id ?? "");
  if (!id || !item.name) return null;
  const ratingInfo = ratingInfoOf(item);
  const runtime = Number(item.runtimeInMinutes);
  return {
    key: `${kind === "event" ? "e" : "m"}-${id}`,
    kind,
    id,
    name: String(item.name),
    slug: String(item.filmUrl ?? ""),
    releaseDate: isoDate(item.releaseDate),
    // Cineplex uses 999-style values as placeholders for announced titles
    // whose runtime has not been set yet.
    runtime: runtime > 0 && runtime < 600 ? runtime : null,
    genres: Array.isArray(item.genres) ? item.genres.filter(Boolean) : [],
    rating: ratingInfo.rating || String(item.localRating ?? item.ratingDescription ?? ""),
    ratingDescription: ratingInfo.ratingDescription,
    contentWarnings: ratingInfo.contentWarnings,
    language: String(item.language ?? ""),
    distributor: String(item.distributor ?? "").trim(),
    poster: posterOf(item),
    detailUrl: String(item.detailPageUrl ?? ""),
    hasPosterImage: Boolean(item.hasPosterImage),
    trailer: trailerUrl(item.brightcoveVideoId),
    synopsis: "",
    starring: "",
    director: "",
    producers: "",
    writers: "",
    advisory: "",
    isUpcoming: isoDate(item.releaseDate) >= todayEastern(),
  };
}

// /v1/movies/details is the only catalogue endpoint with synopsis, cast and
// credits. It works for events too, even though /v1/events/details does not.
async function enrichWithDetails(titles) {
  let failures = 0;
  await pool(titles, CONCURRENCY, async (meta) => {
    let detail = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        detail = await getJson(
          `${THEATRICAL}/v1/movies/details?Id=${encodeURIComponent(meta.id)}`,
          15000,
        );
        break;
      } catch (err) {
        if (attempt === 1) {
          failures++;
          console.warn(`details failed for ${meta.name} (${meta.id}): ${err.message}`);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 600));
      }
    }
    if (!detail) return;

    const detailRuntime = Number(detail.runtimeInMinutes);
    if (detailRuntime > 0 && detailRuntime < 600) meta.runtime = detailRuntime;

    const synopsis = String(detail.synopsis ?? "").trim();
    if (synopsis) meta.synopsis = synopsis;

    const trailer = trailerUrl(detail.brightCoveVideoId ?? detail.brightcoveVideoId);
    if (trailer) meta.trailer = trailer;

    const ratingInfo = ratingInfoOf(detail);
    if (ratingInfo.rating) meta.rating = ratingInfo.rating;
    if (ratingInfo.ratingDescription) meta.ratingDescription = ratingInfo.ratingDescription;
    if (ratingInfo.contentWarnings.length) meta.contentWarnings = ratingInfo.contentWarnings;

    for (const field of ["starring", "director", "producers", "writers", "warning"]) {
      const value = String(detail[field] ?? "").trim();
      if (!value) continue;
      if (field === "warning") meta.advisory = value;
      else meta[field] = value;
    }
  });
  return failures;
}

function bookingUrl(meta, session, theatreId) {
  const base = meta.detailUrl || `https://www.cineplex.com/movie/${meta.slug || "movie"}`;
  const url = new URL(base);
  url.searchParams.set("deepLinkToSession", "true");
  url.searchParams.set("filmSlug", meta.slug || "");
  url.searchParams.set("VistaSessionId", String(session.id));
  url.searchParams.set("VistaHOCategoryCode", session.areaCode || "0000000001");
  url.searchParams.set("LocationId", String(theatreId));
  url.searchParams.set("IsSeriesShowtime", "False");
  url.searchParams.set("utm_medium", "showtimesapi");
  return url.toString();
}

function purchasable(session) {
  return (
    session.isShowtimeEnabledOnline !== false &&
    !session.isSoldOut &&
    !session.isInThePast &&
    Number(session.seatsRemaining ?? 0) > 0
  );
}

function mergeSession(existing, session, types) {
  for (const t of types) {
    if (t && !existing.experienceTypes.includes(t)) existing.experienceTypes.push(t);
  }
  // Prefer the non-D-BOX category code when the same Vista session appears
  // under both D-BOX and regular categories.
  if (/^0*4$/.test(existing.areaCode) && session.areaCode && !/^0*4$/.test(String(session.areaCode))) {
    existing.areaCode = String(session.areaCode);
  }
}

async function buildCatalogue() {
  const [movieData, eventData] = await Promise.all([
    getJson(`${THEATRICAL}/v1/movies`),
    getJson(`${THEATRICAL}/v1/events`),
  ]);
  if (!movieData || !movieData.items) throw new Error("Movie catalogue is unavailable");
  if (!eventData || !eventData.items) throw new Error("Event catalogue is unavailable");

  const titles = new Map();
  const byId = new Map();
  const byName = new Map();
  const metas = [
    ...eventData.items.map((m) => catalogueItem(m, "event")),
    ...movieData.items.map((m) => catalogueItem(m, "film")),
  ].filter(Boolean);

  // Cineplex sometimes lists the same title in both the film and event feeds.
  // Keep one card per name, preferring the event entry.
  for (const meta of metas) {
    const n = norm(meta.name);
    if (n && byName.has(n)) continue;
    titles.set(meta.key, meta);
    byId.set(meta.id, meta.key);
    if (n) byName.set(n, meta.key);
  }
  return { titles, byId, byName };
}

function matchTitle(movie, catalogue) {
  return (
    catalogue.byId.get(String(movie.id ?? "")) ||
    catalogue.byName.get(norm(movie.name))
  );
}

async function sweepShowtimes() {
  const dateResults = await pool(THEATRES, CONCURRENCY, async (theatreId) => {
    try {
      const dates = await getJson(`${THEATRICAL}/v1/dates/bookable?LocationId=${theatreId}`);
      return { theatreId, dates: Array.isArray(dates) ? dates.map(isoDate) : [] };
    } catch (err) {
      console.warn(`dates/bookable failed for ${theatreId}: ${err.message}`);
      return { theatreId, dates: [], error: true };
    }
  });

  const jobs = [];
  for (const r of dateResults) {
    for (const date of r.dates) jobs.push({ theatreId: r.theatreId, date });
  }

  let failures = 0;
  const sessions = new Map();
  const theatreNames = new Map();

  await pool(jobs, CONCURRENCY, async ({ theatreId, date }) => {
    let data;
    try {
      data = await getJson(`${THEATRICAL}/v1/showtimes?LocationId=${theatreId}&Date=${date}`);
    } catch (err) {
      failures++;
      return;
    }
    if (!data) return;

    for (const location of Array.isArray(data) ? data : [data]) {
      if (location.theatre || location.theatreName) {
        theatreNames.set(String(theatreId), String(location.theatre ?? location.theatreName));
      }
      for (const day of location.dates ?? []) {
        for (const movie of day.movies ?? []) {
          const key = matchTitle(movie, catalogue);
          if (!key) continue;
          const meta = catalogue.titles.get(key);
          for (const experience of movie.experiences ?? []) {
            const types = Array.isArray(experience.experienceTypes)
              ? experience.experienceTypes.map(String)
              : [];
            for (const s of experience.sessions ?? []) {
              const id = String(s.vistaSessionId ?? "");
              if (!id || id === "undefined" || !purchasable(s)) continue;
              const mapKey = `${key}|${id}`;
              const existing = sessions.get(mapKey);
              if (existing) {
                mergeSession(existing, s, types);
                continue;
              }
              const areaCode = String(s.areaCode ?? "0000000001");
              const start = String(s.showStartDateTime ?? `${date}T00:00:00`);
              sessions.set(mapKey, {
                titleKey: key,
                id,
                theatreId,
                date: isoDate(start) === date ? date : isoDate(start),
                start,
                areaCode,
                experienceTypes: [...types],
                auditorium: String(s.auditorium ?? ""),
                seatsRemaining: Number(s.seatsRemaining ?? 0),
                bookingUrl: bookingUrl(meta, { id, areaCode }, theatreId),
              });
            }
          }
        }
      }
    }
  });

  return { sessions: [...sessions.values()], theatreNames, failures, jobs: jobs.length };
}

let catalogue;
async function main() {
  const generatedAt = new Date().toISOString();
  catalogue = await buildCatalogue();

  const sweep = await sweepShowtimes();
  const byTitle = new Map();
  for (const s of sweep.sessions) {
    if (!byTitle.has(s.titleKey)) byTitle.set(s.titleKey, []);
    byTitle.get(s.titleKey).push(s);
  }

  const titles = [];
  for (const meta of catalogue.titles.values()) {
    const screenings = (byTitle.get(meta.key) ?? []).sort(
      (a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start),
    );
    if (!meta.isUpcoming && !screenings.length) continue;
    titles.push({
      ...meta,
      state: screenings.length ? "on-sale" : "catalogue",
      screeningCount: screenings.length,
      screenings,
    });
  }

  const detailFailures = await enrichWithDetails(titles);

  titles.sort((a, b) => {
    if (a.state !== b.state) return a.state === "on-sale" ? -1 : 1;
    return a.releaseDate.localeCompare(b.releaseDate) || a.name.localeCompare(b.name);
  });

  const data = {
    v: 1,
    generatedAt,
    scope: {
      region: "Toronto & Vaughan",
      theatres: THEATRES,
      theatreNames: Object.fromEntries(sweep.theatreNames),
    },
    stats: {
      films: titles.filter((t) => t.kind === "film").length,
      events: titles.filter((t) => t.kind === "event").length,
      onSale: titles.filter((t) => t.state === "on-sale").length,
      catalogueOnly: titles.filter((t) => t.state === "catalogue").length,
      withSynopsis: titles.filter((t) => t.synopsis).length,
      withTrailer: titles.filter((t) => t.trailer).length,
      localSessions: sweep.sessions.length,
      showtimeRequests: sweep.jobs,
      failedShowtimeRequests: sweep.failures,
      failedDetailRequests: detailFailures,
    },
    titles,
  };

  await mkdir(path.dirname(DATA_PATH), { recursive: true });
  await writeFile(DATA_PATH, `${JSON.stringify(data)}\n`);

  console.log(
    `Upcoming: ${data.stats.films} films, ${data.stats.events} events; ` +
      `${data.stats.onSale} on sale (${data.stats.localSessions} local sessions), ` +
      `${data.stats.catalogueOnly} catalogue-only; ` +
      `${data.stats.withSynopsis} descriptions, ${data.stats.withTrailer} trailers.`,
  );
  console.log(
    `Upcoming: ${sweep.jobs} showtime requests (${sweep.failures} failed), ` +
      `${titles.length} detail requests (${detailFailures} failed).`,
  );
  console.log(`Wrote ${path.relative(ROOT, DATA_PATH)}`);
}

main().catch((err) => {
  console.error("Upcoming catalogue build failed:", err?.stack ?? err);
  process.exit(1);
});
