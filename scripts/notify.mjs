// scripts/notify.mjs — diff seat data against state.json and push ntfy alerts.
// Zero dependencies. Requires Node 18+ (global fetch).
//
// Env:
//   NTFY_TOPIC   ntfy.sh topic name (GitHub repo secret). Missing -> sends nothing.
//   NTFY_DRY=1   print the built message instead of sending (local testing).
//                Never commits state.json, so the next real run still alerts.
//
// A confirmed send also appends one entry to public/data/sent.json:
//   { v: 1, entries: [[sentMs, priority, count, [sessionIds], headline], …] }
// The site reads it for the "Last ping" line and the "pinged" chip. The log is
// capped at 60 entries. A dry run writes nothing.
//
// Non-negotiable rules (see plan §8):
//   1. Send FIRST, commit state.json only after ntfy confirms HTTP 200.
//      A lost alert is unrecoverable; a lost state write is not.
//   2. One batched message per run — never one per theatre.
//   3. Never fail the data job: always exit 0, catch everything.
//   4. Phantom-jump guard: stale data or recovery from a stale run means
//      baseline reset only — a count going 0 -> N after a failure is not a jump.
//   5. Body capped well under ntfy's 4096-byte limit (over it, the message
//      silently becomes an attachment).
//   6. "New" is an identity question, not a snapshot question. fetch.mjs stamps
//      firstSeen once and keeps it in seen.json, so a screening that flickers
//      out of the API for a poll does not alert again when it returns.

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INDEX_PATH = path.join(ROOT, "public", "data", "index.json");
const CONFIG_PATH = path.join(ROOT, "public", "data", "alert-config.json");
const STATE_PATH = path.join(ROOT, "state.json");
const EVENTS_PATH = path.join(ROOT, "public", "data", "events.json");
const SENT_PATH = path.join(ROOT, "public", "data", "sent.json");
const SENT_MAX = 60;         // audit-log entries kept (newest last)

const DEFAULT_CONFIG = {
  enabled: true,
  theatres: [7130, 7260, 7402, 7400],
  excludeFormats: [],
  threshold: 1,
  priorityDates: ["2026-12-17"],
  dates: ["2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20", "2026-12-21"],
  siteUrl: "",
};

const STALE_AFTER_MIN = 30; // daytime runs every 3–5 min, nights every ~15: 30 = 6+ missed
const MAX_BODY = 3500;      // ntfy hard cap is 4096 bytes
const MAX_NEW_LINES = 10;   // showing lines under the per-date NEW headers
const MAX_JUMP_LINES = 8;
const MAX_SEAT_LABELS = 6;  // labels per jump line; "+N" covers the rest

const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
                "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const log = (...a) => console.log("[notify]", ...a);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function loadJson(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

async function writeJson(file, obj) {
  await writeFile(file, JSON.stringify(obj, null, 2) + "\n");
}

function fmtDay(iso) {
  const d = new Date(`${iso}T12:00:00`);
  return `${DOW[d.getDay()]} ${MONTHS[d.getMonth()]} ${d.getDate()}`;
}

function fmtTime(iso) {
  const d = new Date(iso);
  let h = d.getHours();
  const m = String(d.getMinutes()).padStart(2, "0");
  const ap = h >= 12 ? "PM" : "AM";
  h = h % 12 || 12;
  return `${h}:${m} ${ap}`;
}

function shortName(name) {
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

// Snapshot of every session in the index — the next run's comparison baseline.
function buildBaseline(index, dataStale) {
  const sessions = {};
  for (const s of index.sessions ?? []) {
    sessions[s.id] = s.counts?.goodSeats ?? null;
  }
  return {
    generatedAt: index.generatedAt ?? null,
    dataStale,
    committedAt: new Date().toISOString(),
    sessions,
  };
}

// Alert audit log: only called after ntfy returns HTTP 200. Missing or
// corrupted sent.json is treated as empty — the push already succeeded.
async function recordSent(entry) {
  const prev = (await loadJson(SENT_PATH)) ?? { v: 1, entries: [] };
  const entries = Array.isArray(prev.entries) ? prev.entries : [];
  entries.push([entry.sentMs, entry.priority, entry.count, entry.sessionIds, entry.headline]);
  await writeJson(SENT_PATH, { v: 1, entries: entries.slice(-SENT_MAX) });
}

// ---------------------------------------------------------------------------
// Main — never throws, never exits non-zero.
// ---------------------------------------------------------------------------

async function main() {
  const cfg = { ...DEFAULT_CONFIG, ...(await loadJson(CONFIG_PATH) ?? {}) };
  const index = await loadJson(INDEX_PATH);
  const events = await loadJson(EVENTS_PATH);

  if (!index || !Array.isArray(index.sessions)) {
    log("no usable index.json — nothing to do");
    return;
  }

  const prev = await loadJson(STATE_PATH);
  const ageMin = (Date.now() - new Date(index.generatedAt).getTime()) / 60000;
  const dataStale = !(ageMin >= 0 && ageMin <= STALE_AFTER_MIN);
  const baseline = buildBaseline(index, dataStale);

  // --- Guard 1: first run. Establish baseline, alert nothing. ---
  if (!prev || !prev.sessions) {
    await writeJson(STATE_PATH, baseline);
    log("first run — baseline written, no alerts");
    return;
  }

  // --- Guard 2: data is stale right now. Update baseline, alert nothing. ---
  if (dataStale) {
    await writeJson(STATE_PATH, baseline);
    log(`data is ${ageMin.toFixed(0)} min old — baseline updated, no alerts`);
    return;
  }

  // --- Guard 3: recovering from a stale run. The jump from old/zero data back
  // to live counts is a phantom — reset baseline silently. ---
  if (prev.dataStale) {
    await writeJson(STATE_PATH, baseline);
    log("phantom guard: recovering from a stale run — baseline reset, no alerts");
    return;
  }

  if (cfg.enabled === false) {
    await writeJson(STATE_PATH, baseline);
    log("alerts disabled in config");
    return;
  }

  // --- Scope: only configured theatres and dates are alerting. ---
  const wantTheatres = new Set((cfg.theatres ?? []).map(Number));
  const wantDates = new Set(cfg.dates ?? []);
  const avoid = (cfg.excludeFormats ?? []).map((f) => String(f).toLowerCase());

  const isExcluded = (s) =>
    (s.experienceTypes ?? []).some((t) => avoid.includes(String(t).toLowerCase()));

  const scope = (index.sessions ?? []).filter(
    (s) => wantTheatres.has(Number(s.theatreId)) && wantDates.has(s.date),
  );

  const news = [];
  const jumps = [];
  const prevSessions = prev.sessions ?? {};
  // Timestamp this snapshot was taken. fetch.mjs stamps `firstSeen` with it for
  // a session it has never seen before, so identity survives an API flicker:
  // a screening that drops out of one poll and returns is not new again.
  const runMs = Date.parse(index.generatedAt);

  for (const s of scope) {
    if (isExcluded(s)) continue;                 // never alerts; baseline still records it

    const cur = s.counts?.goodSeats ?? null;
    const had = Object.prototype.hasOwnProperty.call(prevSessions, s.id);

    if (!had) {
      const first = Date.parse(s.firstSeen ?? "");
      // Older indexes carry no firstSeen — fall back to snapshot membership.
      if (!Number.isFinite(first) || first === runMs) news.push(s);
      continue;
    }
    if (cur == null || prevSessions[s.id] == null) continue; // unknown on either side — baseline only

    const delta = cur - prevSessions[s.id];
    if (delta >= (cfg.threshold ?? 1)) {
      jumps.push({ s, before: prevSessions[s.id], cur, delta });
    }
  }

  // No triggers: commit the new baseline quietly.
  if (news.length === 0 && jumps.length === 0) {
    await writeJson(STATE_PATH, baseline);
    log("no triggers");
    return;
  }

  // Seats that opened during THIS poll, straight from the ledger. recordLedger
  // stamps appearedMs with index.generatedAt, so an exact match is the safe
  // join: a stale events.json (fetch crashed, index unchanged) matches nothing
  // and the lines simply go out without seat labels.
  const opened = new Map(); // sessionId -> { labels: string[], total: number }
  for (const e of events?.events ?? []) {
    if (e[3] !== runMs) continue;
    const sid = String(e[2]);
    let rec = opened.get(sid);
    if (!rec) opened.set(sid, (rec = { labels: [], total: 0 }));
    rec.total++;
    if (rec.labels.length < MAX_SEAT_LABELS) rec.labels.push(String(e[1]));
  }
  const openedNote = (s) => {
    const rec = opened.get(String(s.id));
    if (!rec || rec.total === 0) return "";
    const extra = rec.total - rec.labels.length;
    return ` · opened ${rec.labels.join(", ")}${extra > 0 ? ` +${extra}` : ""}`;
  };

  // A party picker can't exist in a push notification, so state the largest
  // contiguous block instead: "fits 2" means two people can actually sit
  // together. Older indexes without `runs` stay silent rather than guess.
  const pairNote = (s) => {
    const runs = s.counts?.runs;
    if (!Array.isArray(runs) || (s.counts?.goodSeats ?? 0) === 0) return "";
    const best = runs[0] ?? 0;
    return best >= 2 ? ` · fits ${Math.min(best, 4)}` : " · singles only";
  };

  // --- Build ONE batched message. ---
  const prioDates = new Set(cfg.priorityDates ?? []);
  const lines = [];
  let urgent =
    news.some((s) => prioDates.has(s.date)) ||
    jumps.some((j) => prioDates.has(j.s.date));

  // Group new screenings under their date. A schedule drop (Cineplex publishing
  // a whole day, or adding a late show to several venues) reads as one block
  // instead of a flat list of near-identical lines.
  const newsByDate = new Map();
  for (const s of news) {
    if (!newsByDate.has(s.date)) newsByDate.set(s.date, []);
    newsByDate.get(s.date).push(s);
  }

  let newShown = 0;
  for (const [date, list] of [...newsByDate.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (newShown >= MAX_NEW_LINES) break;
    lines.push(`NEW · ${fmtDay(date)}`);
    for (const s of list) {
      if (newShown >= MAX_NEW_LINES) break;
      const good = s.counts?.goodSeats;
      lines.push(
        `  · ${fmtTime(s.start)} · ${shortName(s.theatreName)} · ${s.auditorium}` +
        (good == null ? "" : ` · ${good} good seat${good === 1 ? "" : "s"}`) +
        pairNote(s),
      );
      newShown++;
    }
  }
  const newsHidden = news.length - newShown;
  if (newsHidden > 0) {
    lines.push(`…and ${newsHidden} more new screening${newsHidden === 1 ? "" : "s"}`);
  }

  for (const j of jumps.slice(0, MAX_JUMP_LINES)) {
    lines.push(
      `+${j.delta} seats · ${fmtDay(j.s.date)} · ${shortName(j.s.theatreName)} · ` +
      `${fmtTime(j.s.start)} · ${j.s.auditorium} (${j.before} → ${j.cur})` +
      openedNote(j.s) +
      pairNote(j.s),
    );
  }
  if (jumps.length > MAX_JUMP_LINES) {
    lines.push(`…and ${jumps.length - MAX_JUMP_LINES} more jumps`);
  }

  const count = news.length + jumps.length;
  const parts = [];
  if (news.length) parts.push(`${news.length} new screening${news.length === 1 ? "" : "s"}`);
  if (jumps.length) parts.push(`${jumps.length} seat jump${jumps.length === 1 ? "" : "s"}`);
  let body = `Doomsday: ${parts.join(" · ")}\n\n${lines.join("\n")}`;

  if (Buffer.byteLength(body, "utf8") > MAX_BODY) {
    body = body.slice(0, MAX_BODY - 60) + "\n…(truncated — see the site for the rest)";
  }

  // Local testing: show exactly what would be sent, commit nothing. State is
  // always written only after a confirmed send, so a dry run cannot lose an
  // alert — the next real run recomputes the same triggers.
  const priority = urgent ? "urgent" : "high";
  if (process.env.NTFY_DRY === "1") {
    log(`dry run (priority ${priority}) — body:\n${body}\n--- end of body ---`);
    log("dry run: nothing sent, state NOT committed");
    return;
  }

  // Log the exact text being pushed. ntfy's cache deletes messages after 12
  // hours, so the run log is the only lasting record of what was actually sent.
  log(`sending (priority ${priority}, ${Buffer.byteLength(body, "utf8")} bytes):\n${body}`);

  // --- Delivery. Send first; commit state only on confirmed success. ---
  const topic = process.env.NTFY_TOPIC?.trim();
  if (!topic || !/^[A-Za-z0-9_-]{1,64}$/.test(topic)) {
    log("NTFY_TOPIC missing or invalid — alerts pending, state NOT committed");
    return;
  }

  const total = news.length + jumps.length;
  const single = total === 1 ? (news[0] ?? jumps[0].s) : null;
  const actionUrl = single?.bookingUrl || cfg.siteUrl || "";

  const headers = {
    // HTTP header values must be Latin-1 — no em dashes or other Unicode.
    Title: urgent ? "URGENT: Six Finger Gauntlet" : "Six Finger Gauntlet",
    Priority: priority,
    Tags: urgent ? "rotating_light" : "tada",
  };
  if (actionUrl) headers.Actions = `view, Book now, ${actionUrl}`;

  try {
    const res = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
      method: "POST",
      headers,
      body,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      log(`ntfy ${res.status} — state NOT committed, will retry next run: ${text.slice(0, 200)}`);
      return;
    }

    const ack = await res.json().catch(() => ({}));
    await writeJson(STATE_PATH, baseline);

    // Audit log for the UI ("Last ping …" + per-showing "pinged" chip).
    // Best-effort: a failed audit write must never retract a delivered alert.
    try {
      await recordSent({
        sentMs: Date.now(),
        priority: headers.Priority,
        count,
        sessionIds: [...new Set([...news, ...jumps.map((j) => j.s)].map((s) => String(s.id)))],
        headline: body.split("\n")[0],
      });
    } catch (err) {
      log(`sent.json write failed (alert already delivered): ${err?.message ?? err}`);
    }

    log(
      `sent ${count} trigger(s) as ${headers.Priority} (id ${ack.id ?? "?"}) — state committed`,
    );
  } catch (err) {
    log(`ntfy failed (${err?.message ?? err}) — state NOT committed, will retry next run`);
  }
}

// Always exit 0: alerts must never fail the data job.
main()
  .catch((err) => log("unexpected error (swallowed):", err?.stack ?? err))
  .finally(() => process.exit(0));
