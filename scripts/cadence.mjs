// scripts/cadence.mjs — decide how long the refresh chain should sleep next.
//
// The workflow is self-chaining, so the poll rate is just a sleep duration
// computed here at the end of every run. Values are sleep time, not cycle
// time: a fetch + deploy costs ~2 minutes on top.
//
//   level 0 → sleep 180  (~5-minute cycle)   ← normal
//   level 1 → sleep 480  (~10-minute cycle)  ← first step back
//   level 2 → sleep 780  (~15-minute cycle)  ← second step back
//
// Opening week (Dec 16–21 2026, America/New_York) polls harder:
//
//   level 0 → sleep 60   (~3-minute cycle)
//   level 1 → sleep 180  (~5-minute cycle)
//   level 2 → sleep 480  (~10-minute cycle)
//
// The level is shared across both ladders, so a bad run on Dec 15 carries
// its caution into Dec 16 and vice versa. Only the chosen ladder changes.
//
// Stepping:
//   • any failed request (showtimes, availability, layout) or a crashed run
//     moves the level UP one notch;
//   • a clean run moves it DOWN one notch, so recovery is 15 → 10 → 5 over
//     three good runs instead of a snap back that re-triggers throttling.
//
// 02:00–06:00 America/New_York always sleeps 780 (quiet hours), opening week
// included. The level is still updated during that window, so a bad night
// does not greet the morning at three-minute speed.
//
// Usage: node scripts/cadence.mjs <fetch-step-outcome>
// Writes `sleep=NNN` and `level=N` to $GITHUB_OUTPUT — GitHub Actions does not
// read step outputs from stdout, and a missing output silently falls back to
// the chain's `|| 780` default. Also writes cadence.json, which the workflow
// commits with the data, and prints the same values for local runs.

import { appendFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { hasWaiting } from "./lib/artificial.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CADENCE_FILE = path.join(ROOT, "cadence.json");
const INDEX_FILE = path.join(ROOT, "public", "data", "index.json");
const ARTIFICIAL_FILE = path.join(ROOT, "public", "data", "artificial.json");
const WATCH_FILE = path.join(ROOT, "watch.json");

const SLEEPS = [180, 480, 780];
const OPENING_SLEEPS = [60, 180, 480];
const OPENING_FIRST = "2026-12-16";
const OPENING_LAST = "2026-12-21";
const QUIET_SLEEP = 780;

// While a new showing is waiting for its on-sale, poll at the opening-week
// speed even outside opening week. The chain still costs ~2 minutes per cycle,
// so this buys ~5 checks in the 15-minute window rather than a true 1-minute
// poll. Never boost during quiet hours or while the API is failing.
const BOOST_SLEEP = 60;

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

function countFailures(index) {
  const s = index?.stats ?? {};
  const layouts = Array.isArray(s.layoutFailures) ? s.layoutFailures.length : 0;
  return (
    (Number(s.failedShowtimeRequests) || 0) +
    (Number(s.failedAvailabilityRequests) || 0) +
    layouts
  );
}

// The workflow marks which watchers are active. After Dec 31 only the
// Artificial tracker keeps the chain alive, so a skipped Doomsday fetch must
// not look like a failed one.
const doomsdayActive = process.env.DOOMSDAY_ACTIVE === "true";
const artificialActive = process.env.ARTIFICIAL_ACTIVE === "true";
const fetchOutcome = doomsdayActive ? process.argv[2] ?? "success" : "success";
// CADENCE_NOW exists so the quiet-hours branch can be tested without waiting
// for 2 a.m.; production runs never set it.
const now = process.env.CADENCE_NOW ? new Date(process.env.CADENCE_NOW) : new Date();

const prev = await readJson(CADENCE_FILE);
let level = Number.isInteger(prev?.level) ? prev.level : 0;

const index = doomsdayActive ? await readJson(INDEX_FILE) : null;
const failures = doomsdayActive ? countFailures(index) : 0;
const artificial = artificialActive ? await readJson(ARTIFICIAL_FILE) : null;
const watch = await readJson(WATCH_FILE);
// A crashed fetch never rewrites index.json, so its generatedAt is older than
// the previous cadence decision. Treat that as a failure too — otherwise a
// repeatedly crashing job would happily accelerate the chain.
const indexFresh =
  !doomsdayActive ||
  (Boolean(index?.generatedAt) && Date.parse(index.generatedAt) >= Date.parse(prev?.at ?? 0));

const failed = doomsdayActive && (fetchOutcome !== "success" || !indexFresh || failures > 0);

// An Artificial screening that is listed but not yet bookable is the one
// moment worth polling hard: tickets can open without any advance warning.
// Cumulative failure counts are useless here, so use only the last sweep.
const artificialWaiting = artificialActive && hasWaiting(artificial);
const artificialHealthy = (Number(artificial?.stats?.lastSweepFailures) || 0) === 0;
const artificialHot = artificialWaiting && artificialHealthy;

// Calendar date in the same zone the quiet-hours check uses. en-CA formats as
// YYYY-MM-DD, which compares correctly as a string.
const etDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
}).format(now);
const opening = etDate >= OPENING_FIRST && etDate <= OPENING_LAST;
const ladder = opening ? OPENING_SLEEPS : SLEEPS;

level = failed ? Math.min(level + 1, ladder.length - 1) : Math.max(level - 1, 0);

const hour = Number(
  new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    hourCycle: "h23",
  }).format(now),
);
const quiet = hour >= 2 && hour < 6;

// A waiting watch entry means a new showing is listed but not purchasable yet.
// Poll harder for its 15-minute window, but only on a healthy chain: a boost
// while the API is already failing just burns through the backoff.
const nowMs = now.getTime();
const watching = Object.values(watch?.sessions ?? {}).some(
  (e) =>
    e &&
    Number(e.until) > nowMs &&
    !e.firstSaleAt &&
    (e.status === "waiting" || e.status === "live"),
);
const boost = watching && !quiet && level === 0;

// Doomsday still owns the short healthy hop while it is active. Once it has
// finished, idle Artificial sweeps use the slow 15-minute hop; a waiting
// screening borrows the 60-second hop regardless of which film is active.
const sleep = quiet
  ? QUIET_SLEEP
  : artificialHot
    ? BOOST_SLEEP
    : doomsdayActive
      ? ladder[level]
      : 780;

const record = {
  level,
  sleep,
  quiet,
  opening,
  boost,
  watching,
  artificialWaiting,
  artificialHot,
  failures,
  failed,
  at: now.toISOString(),
};
await writeFile(CADENCE_FILE, `${JSON.stringify(record, null, 2)}\n`);

// The chain job reads needs.refresh.outputs.sleep, which is populated only from
// $GITHUB_OUTPUT. Absent locally, which is fine — the printed lines are for
// humans there.
if (process.env.GITHUB_OUTPUT) {
  await appendFile(process.env.GITHUB_OUTPUT, `sleep=${sleep}\nlevel=${level}\n`);
}

console.log(
  `cadence: level ${level} · ${failures} failed request${failures === 1 ? "" : "s"}` +
    `${failed ? "" : " · healthy"}${opening ? " · opening week" : ""}` +
    `${boost ? " · new-screening boost" : ""}${quiet ? " · quiet hours" : ""}` +
    ` → sleep ${sleep}s` +
    ` (~${Math.round((sleep + 120) / 60)}-minute cycle)`,
);
console.log(`sleep=${sleep}`);
console.log(`level=${level}`);
