// scripts/lib/watch.mjs — pure helpers for the two-stage "new screening" watch.
//
// A new showtime can appear in Cineplex' schedule before its seat map works.
// The site counts down 15 minutes from firstSeen, and fetch.mjs keeps a small
// record per showing until one of two things happens:
//
//   • the first seat is actually taken  -> notify.mjs sends "now on sale"
//   • the showing starts / ages out     -> the record is dropped
//
// "Seat map went live" is deliberately NOT the trigger. On 2026-12-03 three
// Yonge-Eglinton placeholders returned a full-open map, never sold a seat, and
// were pulled an hour later. A real sale is the only cheap proof that the
// on-sale is genuine.
//
// No I/O here: everything takes plain session/watch objects so it can be
// unit-tested without git history or the network.

export const WATCH_WINDOW_MS = 15 * 60 * 1000;

// If watch.json is lost (a crash between the seen and watch writes, or a bad
// merge), rebuild entries for not-on-sale showings first seen in the last day.
// Older placeholders are not resurrected: their 15-minute window is long gone.
export const REBUILD_WINDOW_MS = 24 * 60 * 60 * 1000;

// A showing that never sells stays on watch until it starts. The cap only
// stops an abandoned record from living forever if its date is far away.
export const WATCH_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

// A first map that already shows this many seats gone is treated as proof of
// an on-sale. Small layouts can have a couple of permanently unavailable
// seats, so a shortfall of one or two is not enough evidence.
export const ALREADY_SOLD_MARGIN = 3;

// A session is worth watching only if it is new in this poll, not yet on sale,
// and has not started. `firstSeen` is stamped by fetch.mjs from seen.json, so
// a showing that flickers out and returns is not "new" again.
export function shouldWatch(session, runMs) {
  // Only a definitive "listed, not yet purchasable" response starts a watch.
  // A failed availability/layout request is unknown, not an on-sale promise.
  if (session?.onSale !== false || session?.notOnSale !== true) return false;
  const first = Date.parse(session.firstSeen ?? "");
  const start = Date.parse(session.start ?? "");
  return first === runMs && Number.isFinite(start) && start > runMs;
}

// A watch entry normally appears on the poll that first sees the showing. If
// watch.json was lost, this recovers it from index.json for a recent showing
// that is still listed-but-not-purchasable. It never creates a second entry
// for an id already in the watch file.
export function shouldRebuild(session, runMs) {
  if (session?.onSale !== false || session?.notOnSale !== true) return false;
  const first = Date.parse(session.firstSeen ?? "");
  const start = Date.parse(session.start ?? "");
  return (
    Number.isFinite(first) &&
    runMs - first >= 0 &&
    runMs - first <= REBUILD_WINDOW_MS &&
    Number.isFinite(start) &&
    start > runMs
  );
}

export function makeEntry(session, runMs) {
  return {
    firstSeen: runMs,
    until: runMs + WATCH_WINDOW_MS,
    date: session.date ?? null,
    theatreId: Number(session.theatreId) || null,
    start: session.start ?? null,
    status: "waiting",
    baseOpen: null,
    baseGood: null,
    mapAt: null,
    firstSaleAt: null,
    notifiedOnSale: false,
  };
}

// Fold one poll into an existing watch entry. Returns { entry, sale } where
// `sale` is true on the poll that first proves a seat was taken.
export function observe(entry, session, runMs) {
  const e = { ...entry };

  // Stop watching once the showing has started. notify.mjs also refuses to
  // alert on a started showtime; pruning here keeps watch.json tidy.
  const startMs = Date.parse(e.start ?? "");
  if (Number.isFinite(startMs) && runMs >= startMs) {
    return { entry: e, sale: false, ended: true };
  }

  if (!session?.onSale) {
    if (e.status === "waiting" && runMs >= Number(e.until)) e.status = "expired";
    return { entry: e, sale: false };
  }

  if (e.status !== "live") {
    e.status = "live";
    e.mapAt = runMs;
  }

  const c = session.counts;
  if (!c || !Number.isFinite(c.open)) return { entry: e, sale: false };

  if (e.baseOpen == null) {
    e.baseOpen = c.open;
    e.baseGood = Number.isFinite(c.goodSeats) ? c.goodSeats : null;

    // The map may resolve after some seats have already gone. That is proof
    // the on-sale is real, not a placeholder with a full room.
    const maxOpen = (Number(c.total) || 0) - (Number(c.broken) || 0);
    if (
      !session.isSoldOut &&
      c.open > 0 &&
      maxOpen > 0 &&
      c.open <= maxOpen - ALREADY_SOLD_MARGIN
    ) {
      e.firstSaleAt = runMs;
      return { entry: e, sale: true };
    }
    return { entry: e, sale: false };
  }

  if (e.firstSaleAt == null && !session.isSoldOut) {
    const openDrop = c.open < e.baseOpen;
    const goodDrop =
      e.baseGood != null &&
      Number.isFinite(c.goodSeats) &&
      c.goodSeats < e.baseGood;
    if (openDrop || goodDrop) {
      e.firstSaleAt = runMs;
      return { entry: e, sale: true };
    }
  }

  return { entry: e, sale: false };
}

// Drop entries whose showing has started or whose record is implausibly old.
export function pruneWatch(sessions, nowMs) {
  const out = {};
  for (const [id, e] of Object.entries(sessions ?? {})) {
    if (!e || !Number.isFinite(Number(e.firstSeen))) continue;
    const startMs = Date.parse(e.start ?? "");
    if (Number.isFinite(startMs) && nowMs >= startMs) continue;
    if (nowMs - Number(e.firstSeen) > WATCH_MAX_AGE_MS) continue;
    out[id] = e;
  }
  return out;
}

// When this showing first became purchasable, for the site's "on sale now"
// chip. A brand-new live showing gets this poll; one that was waiting gets the
// poll that flipped it; a legacy snapshot (no `onSale` field) gets 0 so the
// first deploy does not badge every existing showing as "just on sale".
export function onSaleStamp(session, prev, runMs) {
  if (!session?.onSale) return null;
  if (!prev) return runMs;
  if (prev.onSale === true) {
    return Number.isFinite(prev.onSaleAt) ? prev.onSaleAt : 0;
  }
  if (prev.onSale === false) return runMs;
  return 0;
}
