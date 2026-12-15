// scripts/lib/artificial.mjs - pure state/format helpers for the Artificial watcher.
// Zero dependencies; also imported by cadence.mjs and notify-artificial.mjs.

import { THEATRES } from "./theatres.mjs";

export function dateRange(from, to) {
  const out = [];
  const start = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  for (let t = start.getTime(); t <= end.getTime(); t += 86400000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

export const ARTIFICIAL = Object.freeze({
  title: "Artificial",
  slug: "artificial",
  // Exact-ish match: Cineplex lists this film simply as "Artificial".
  match: /^artificial$/i,
  trackFrom: "2026-12-24",
  trackThrough: "2027-01-14",
  cineplexRelease: "2027-01-08",
  dates: Object.freeze(dateRange("2026-12-24", "2027-01-14")),
  theatres: THEATRES,
});

export const IDLE_SWEEP_MS = 15 * 60 * 1000;
export const ALERT_MAX_LINES = 10;
export const ALERT_MAX_BYTES = 3500;
export const ACTIVITY_MAX = 200;
export const SENT_MAX = 30;

export function bookingUrl(session) {
  const p = new URLSearchParams({
    deepLinkToSession: "true",
    filmSlug: ARTIFICIAL.slug,
    VistaSessionId: String(session.id),
    VistaHOCategoryCode: session.hoCategoryCode || "0000000001",
    LocationId: String(session.theatreId),
    IsSeriesShowtime: "False",
    utm_medium: "showtimesapi",
  });
  return `https://www.cineplex.com/Movie/${ARTIFICIAL.slug}?${p}`;
}

export function makeInitialData(generatedAt) {
  return {
    v: 1,
    film: {
      title: ARTIFICIAL.title,
      slug: ARTIFICIAL.slug,
      trackFrom: ARTIFICIAL.trackFrom,
      trackThrough: ARTIFICIAL.trackThrough,
      cineplexRelease: ARTIFICIAL.cineplexRelease,
    },
    generatedAt,
    // Sessions first bookable in the very first successful sweep are the
    // baseline and do not alert. Anything after this stamp can.
    baselineAt: generatedAt,
    theatres: THEATRES.map((id) => ({ id, name: null })),
    dates: [...ARTIFICIAL.dates],
    sessions: {},
    coverage: {},
    activity: [],
    sent: [],
    stats: {
      sweeps: 0,
      lastSweepFailures: 0,
      lastFullSweepAt: null,
      showtimeRequests: 0,
      failedShowtimeRequests: 0,
      availabilityRequests: 0,
      failedAvailabilityRequests: 0,
    },
  };
}

const fmtEvent = (at, type, s) => ({
  at,
  type,
  sessionId: String(s.id),
  date: s.date ?? null,
  start: s.start ?? null,
  theatreId: s.theatreId ?? null,
  theatreName: s.theatreName ?? "",
});

// Merge one completed sweep into the persistent tracker state. `results` is
// produced by scripts/artificial.mjs: one entry per theatre/date, with the
// parsed sessions and their availability probe attached.
export function applySweep(prev, { generatedAt, results }) {
  const data = prev && prev.v === 1 ? structuredClone(prev) : makeInitialData(generatedAt);
  data.generatedAt = generatedAt;
  data.coverage = data.coverage && typeof data.coverage === "object" ? data.coverage : {};
  data.sessions = data.sessions && typeof data.sessions === "object" ? data.sessions : {};
  data.activity = Array.isArray(data.activity) ? [...data.activity] : [];
  data.sent = Array.isArray(data.sent) ? [...data.sent] : [];
  data.stats = { ...makeInitialData(generatedAt).stats, ...(data.stats ?? {}) };
  data.stats.sweeps = Number(data.stats.sweeps) + 1;
  data.stats.lastFullSweepAt = generatedAt;

  const liveIds = new Set();
  const activity = data.activity;
  let showtimeRequests = 0;
  let failedShowtimeRequests = 0;
  let availabilityRequests = 0;
  let failedAvailabilityRequests = 0;

  for (const r of results) {
    showtimeRequests++;
    if (r.status === "error") failedShowtimeRequests++;

    if (!data.coverage[r.date]) data.coverage[r.date] = {};
    data.coverage[r.date][String(r.theatreId)] = {
      status: r.status,
      checkedAt: generatedAt,
      count: Array.isArray(r.sessions) ? r.sessions.length : 0,
    };

    if (r.theatreName) {
      const t = data.theatres.find((x) => Number(x.id) === Number(r.theatreId));
      if (t && (!t.name || /^Theatre \d+$/.test(t.name))) t.name = r.theatreName;
    }

    for (const raw of r.sessions ?? []) {
      const id = String(raw.id);
      if (!id || id === "undefined") continue;
      liveIds.add(id);

      const old = data.sessions[id];
      const rec = old ? { ...old } : {
        id,
        firstListedAt: generatedAt,
        firstBookableAt: null,
        notifiedAt: null,
      };

      rec.theatreId = Number(raw.theatreId);
      rec.theatreName = raw.theatreName || rec.theatreName || `Theatre ${raw.theatreId}`;
      rec.auditorium = raw.auditorium ?? "";
      rec.date = raw.date;
      rec.start = raw.start ?? rec.start ?? "";
      rec.experienceTypes = Array.isArray(raw.experienceTypes) ? [...raw.experienceTypes] : [];
      rec.hoCategoryCode = raw.hoCategoryCode || "0000000001";
      rec.isSoldOut = Boolean(raw.isSoldOut);
      rec.isVip =
        /\bVIP\b/i.test(rec.auditorium) || rec.experienceTypes.some((t) => /VIP/i.test(String(t)));
      rec.bookingUrl = bookingUrl(rec);
      rec.listedNow = true;
      rec.lastListedAt = generatedAt;
      // A showtime that vanished and came back keeps its original identity.
      if (!rec.firstListedAt) rec.firstListedAt = generatedAt;

      const av = raw.availability ?? {};
      if (av.requested) availabilityRequests++;
      if (av.error) {
        failedAvailabilityRequests++;
        // On a transport error, keep the last known bookable state. Do not
        // turn a real "on sale" back into "not bookable" because the API hiccuped.
      } else {
        rec.lastAvailabilityAt = generatedAt;
        if (av.bookable) {
          if (!rec.firstBookableAt) {
            rec.firstBookableAt = generatedAt;
            activity.push(fmtEvent(generatedAt, "bookable", rec));
          }
          rec.bookableNow = true;
          rec.lastBookableAt = generatedAt;
        } else {
          rec.bookableNow = false;
        }
      }

      if (!old) activity.push(fmtEvent(generatedAt, "listed", rec));
      data.sessions[id] = rec;
    }
  }

  // A session absent from this sweep is no longer listed/bookable, but its
  // first-list and first-bookable stamps survive. If it returns it will not
  // announce itself twice.
  for (const s of Object.values(data.sessions)) {
    if (!liveIds.has(String(s.id))) {
      s.listedNow = false;
      s.bookableNow = false;
    }
  }

  data.stats.showtimeRequests = Number(data.stats.showtimeRequests) + showtimeRequests;
  data.stats.failedShowtimeRequests = Number(data.stats.failedShowtimeRequests) + failedShowtimeRequests;
  data.stats.availabilityRequests = Number(data.stats.availabilityRequests) + availabilityRequests;
  data.stats.failedAvailabilityRequests =
    Number(data.stats.failedAvailabilityRequests) + failedAvailabilityRequests;
  data.stats.lastSweepFailures = failedShowtimeRequests + failedAvailabilityRequests;
  data.activity = activity.slice(-ACTIVITY_MAX);
  data.sent = data.sent.slice(-SENT_MAX);
  return data;
}

export function hasWaiting(data) {
  return Object.values(data?.sessions ?? {}).some((s) => s?.listedNow && !s?.bookableNow);
}

export function shouldSweep(data, nowMs = Date.now()) {
  if (!data || !Number.isFinite(Date.parse(data.generatedAt ?? ""))) return true;
  if (hasWaiting(data)) return true; // listed but not yet bookable: catch the flip quickly
  return nowMs - Date.parse(data.generatedAt) >= IDLE_SWEEP_MS;
}

// The only thing that produces a push: bookable, unalerted, after the baseline,
// and for a show that has not already started.
export function pendingBookable(data, nowMs = Date.now()) {
  const baseline = Date.parse(data?.baselineAt ?? "");
  return Object.values(data?.sessions ?? {})
    .filter((s) => {
      if (!s || !s.bookableNow || s.notifiedAt) return false;
      const first = Date.parse(s.firstBookableAt ?? "");
      if (!Number.isFinite(first) || !Number.isFinite(baseline) || first <= baseline) return false;
      const start = Date.parse(s.start ?? "");
      if (Number.isFinite(start) && start <= nowMs) return false;
      return true;
    })
    .sort((a, b) =>
      String(a.date).localeCompare(String(b.date)) ||
      String(a.start).localeCompare(String(b.start)) ||
      String(a.theatreName).localeCompare(String(b.theatreName)),
    );
}

const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function fmtDay(iso) {
  const d = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return String(iso);
  return `${DOW[d.getUTCDay()]} ${MONTH[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

export function fmtClock(start) {
  const m = /T(\d{2}):(\d{2})/.exec(String(start ?? ""));
  if (!m) return "time TBA";
  const h = Number(m[1]);
  const ap = h >= 12 ? "PM" : "AM";
  return `${h % 12 || 12}:${m[2]} ${ap}`;
}

export function shortName(name) {
  return String(name ?? "")
    .replace(/^Cineplex (Odeon |VIP )?Cinemas? /i, "")
    .replace(/^Cineplex Odeon /i, "")
    .replace(/^Scotiabank Theatre /i, "Scotiabank ")
    .replace(/ and VIP$/i, "")
    .replace(/\s*\(age restricted 19\+\)$/i, "")
    .replace(/\s*\(19\+\)$/i, "")
    .replace(/\s+Cinemas?$/i, "")
    .trim();
}

export function formatType(s) {
  const types = Array.isArray(s?.experienceTypes) ? s.experienceTypes.filter(Boolean) : [];
  if (types.length) return types.join(", ");
  return s?.auditorium || "Regular";
}

// One batched ntfy body. No listing alerts, no seat counts, no repeat pings.
export function formatAlert(data, pending, siteUrl = "") {
  const byDate = new Map();
  for (const s of pending) {
    if (!byDate.has(s.date)) byDate.set(s.date, []);
    byDate.get(s.date).push(s);
  }

  const lines = [];
  let shown = 0;
  for (const [date, list] of [...byDate.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (shown >= ALERT_MAX_LINES) break;
    lines.push(`BOOKABLE - ${fmtDay(date)}`);
    for (const s of [...list].sort((a, b) => String(a.start).localeCompare(String(b.start)))) {
      if (shown >= ALERT_MAX_LINES) break;
      lines.push(`  ${fmtClock(s.start)} - ${shortName(s.theatreName)} - ${formatType(s)}`);
      shown++;
    }
  }
  if (pending.length > shown) {
    lines.push(`... and ${pending.length - shown} more now bookable`);
  }
  if (siteUrl) lines.push(`Open tracker: ${siteUrl}`);

  let body =
    `Artificial: ${pending.length} screening${pending.length === 1 ? "" : "s"} now bookable` +
    `\n\n${lines.join("\n")}`;
  if (Buffer.byteLength(body, "utf8") > ALERT_MAX_BYTES) {
    body = body.slice(0, ALERT_MAX_BYTES - 60) + "\n... (truncated - see the tracker)";
  }
  return body;
}
