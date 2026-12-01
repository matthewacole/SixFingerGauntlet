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
// Stepping:
//   • any failed request (showtimes, availability, layout) or a crashed run
//     moves the level UP one notch;
//   • a clean run moves it DOWN one notch, so recovery is 15 → 10 → 5 over
//     three good runs instead of a snap back that re-triggers throttling.
//
// 02:00–06:00 America/New_York always sleeps 780 (quiet hours). The level is
// still updated during that window, so a bad night does not greet the morning
// at five-minute speed.
//
// Usage: node scripts/cadence.mjs <fetch-step-outcome>
// Writes `sleep=NNN` and `level=N` to $GITHUB_OUTPUT — GitHub Actions does not
// read step outputs from stdout, and a missing output silently falls back to
// the chain's `|| 780` default. Also writes cadence.json, which the workflow
// commits with the data, and prints the same values for local runs.

import { appendFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CADENCE_FILE = path.join(ROOT, "cadence.json");
const INDEX_FILE = path.join(ROOT, "public", "data", "index.json");

const SLEEPS = [180, 480, 780];
const QUIET_SLEEP = 780;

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

const fetchOutcome = process.argv[2] ?? "success";
// CADENCE_NOW exists so the quiet-hours branch can be tested without waiting
// for 2 a.m.; production runs never set it.
const now = process.env.CADENCE_NOW ? new Date(process.env.CADENCE_NOW) : new Date();

const prev = await readJson(CADENCE_FILE);
let level = Number.isInteger(prev?.level) ? prev.level : 0;

const index = await readJson(INDEX_FILE);
const failures = countFailures(index);

// A crashed fetch never rewrites index.json, so its generatedAt is older than
// the previous cadence decision. Treat that as a failure too — otherwise a
// repeatedly crashing job would happily accelerate the chain.
const indexFresh =
  Boolean(index?.generatedAt) && Date.parse(index.generatedAt) >= Date.parse(prev?.at ?? 0);

const failed = fetchOutcome !== "success" || !indexFresh || failures > 0;

level = failed ? Math.min(level + 1, SLEEPS.length - 1) : Math.max(level - 1, 0);

const hour = Number(
  new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    hourCycle: "h23",
  }).format(now),
);
const quiet = hour >= 2 && hour < 6;
const sleep = quiet ? QUIET_SLEEP : SLEEPS[level];

const record = {
  level,
  sleep,
  quiet,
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
    `${failed ? "" : " · healthy"}${quiet ? " · quiet hours" : ""} → sleep ${sleep}s` +
    ` (~${Math.round((sleep + 120) / 60)}-minute cycle)`,
);
console.log(`sleep=${sleep}`);
console.log(`level=${level}`);
