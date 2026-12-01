// scripts/backfill.mjs — rebuild the seat ledger from git history.
//
// Every refresh commit stores the full seat maps, and the good-seat rule has
// never changed (status "Available" and not filtered), so the whole
// appear/claim history back to the first commit is recoverable seat-by-seat.
// This is what makes the "Newly available" pane real history instead of
// "since we deployed the ledger".
//
// Usage (local only — CI checkouts are shallow):
//   node scripts/backfill.mjs
//
// It is a FULL REGENERATION, not a merge: events.json and seatstate.json are
// rebuilt from scratch out of the commits themselves. Re-running is therefore
// always safe and always catches up, including whatever the live pipeline has
// committed since the last run (its events are derivable the same way).
//
// The algorithm mirrors recordLedger() in fetch.mjs:
//   • the first commit's good seats are the baseline — no events before it;
//   • a seat present now but not last commit "appeared"; present last commit
//     but not now was "claimed";
//   • a session whose seat map is missing carries its state forward (a
//     Cineplex hiccup must not claim tickets);
//   • a session going from >= 25 good seats to 0 in one hop is treated as an
//     API glitch, not a sell-out (wipe guard) — seats neither appear nor claim;
//   • a showing that disappears closes anything still open on it.
//
// Known gaps (no commits = no data collected): Nov 30 21:03 → Dec 1 09:43 and
// Dec 1 09:43 → 13:47 UTC. Seats that changed across a gap get their event
// stamped at the first observation after it.

import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEATSTATE_FILE = path.join(ROOT, "public", "data", "seatstate.json");
const EVENTS_FILE = path.join(ROOT, "public", "data", "events.json");
const SEATS_DIR = "public/data/seats";
const INDEX_FILE = "public/data/index.json";

const LEDGER_WIPE_GUARD = 25;

const git = (...args) =>
  execFileSync("git", args, {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });

const gitTry = (...args) => {
  try {
    return git(...args);
  } catch {
    return null;
  }
};

function lines(text) {
  return (text ?? "").split(/\r?\n/).filter(Boolean);
}

function listIndexCommits() {
  return lines(git("log", "--reverse", "--format=%H", "--", INDEX_FILE));
}

function show(sha, file) {
  return gitTry("show", `${sha}:${file}`);
}

function parseIndex(sha) {
  const raw = show(sha, INDEX_FILE);
  if (!raw) throw new Error(`cannot read ${INDEX_FILE} at ${sha.slice(0, 7)}`);
  return JSON.parse(raw);
}

function listSeatFiles(sha) {
  return lines(git("ls-tree", "-r", "--name-only", sha, "--", SEATS_DIR));
}

function changedSeatFiles(prevSha, sha) {
  return lines(git("diff", "--name-only", "--diff-filter=AMD", prevSha, sha, "--", SEATS_DIR));
}

// The exact rule from fetch.mjs: available and not filtered, with the label
// captured at that moment (labels never change for a given seat).
function goodSeats(map) {
  const out = [];
  for (const row of map.rows ?? []) {
    for (const seat of row.seats ?? []) {
      if (seat.status === "Available" && !seat.filtered) out.push([seat.id, seat.label]);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------

const commits = listIndexCommits();
if (commits.length < 2) {
  console.error("Need at least two index.json commits to replay.");
  process.exit(1);
}

let events = [];
const openByKey = new Map(); // "sessionId:seatId" -> open event
const sessions = new Map(); // sessionId -> [seatId] (current good seats)
let appeared = 0;
let claimed = 0;
let lastIndex = null;

// --- Baseline: the first commit's available good seats, no events. ---
const baseSha = commits[0];
const baseIndex = parseIndex(baseSha);
lastIndex = baseIndex;
const baseLive = new Set(baseIndex.sessions.map((s) => String(s.id)));

for (const file of listSeatFiles(baseSha)) {
  const sid = path.basename(file, ".json");
  if (!baseLive.has(sid)) continue;
  const raw = show(baseSha, file);
  if (!raw) continue;
  sessions.set(sid, goodSeats(JSON.parse(raw)).map(([id]) => id));
}
console.log(
  `baseline ${baseSha.slice(0, 7)} (${baseIndex.generatedAt}): ` +
    `${sessions.size} sessions, ${[...sessions.values()].reduce((n, a) => n + a.length, 0)} good seats`,
);

// --- Replay every later commit, applying only the seat maps that changed. ---
let prevSha = baseSha;
for (const sha of commits.slice(1)) {
  const index = parseIndex(sha);
  lastIndex = index;
  const nowMs = Date.parse(index.generatedAt);
  const live = new Set(index.sessions.map((s) => String(s.id)));

  // Showings that no longer exist: close anything still open on them.
  for (const [sid, seats] of sessions) {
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
    sessions.delete(sid);
  }

  for (const file of changedSeatFiles(prevSha, sha)) {
    const sid = path.basename(file, ".json");
    if (!live.has(sid)) continue;
    const raw = show(sha, file);
    if (!raw) continue; // deleted while still listed — carry forward, as live does
    const good = goodSeats(JSON.parse(raw));
    const prev = sessions.get(sid);
    if (!prev) {
      // First sighting of a session is its baseline, not news.
      sessions.set(sid, good.map(([id]) => id));
      continue;
    }

    const prevSet = new Set(prev);
    const nowIds = good.map(([id]) => id);
    const nowSet = new Set(nowIds);

    for (const [id, label] of good) {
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

    sessions.set(sid, nowIds);
  }

  prevSha = sha;
}

// --- Write full regenerations. ---
const sorted = new Map([...sessions.entries()].sort(([a], [b]) => a.localeCompare(b)));
const seatstate = JSON.stringify({
  v: 1,
  at: lastIndex.generatedAt,
  sessions: Object.fromEntries(sorted),
});
const tape = JSON.stringify({ v: 1, at: lastIndex.generatedAt, events });

await writeFile(SEATSTATE_FILE, seatstate);
await writeFile(EVENTS_FILE, tape);

const open = events.reduce((n, e) => n + (e[4] == null ? 1 : 0), 0);

console.log(`replayed ${commits.length} commits through ${lastIndex.generatedAt}`);
console.log(`  sessions: ${sessions.size}`);
console.log(`  appeared: ${appeared}`);
console.log(`  claimed:  ${claimed}`);
console.log(`  open:     ${open}`);
console.log(`  events:   ${events.length} (${tape.length} bytes)`);
console.log(`  state:    ${seatstate.length} bytes`);
