// node --test scripts/artificial.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import {
  ARTIFICIAL,
  applySweep,
  formatAlert,
  hasWaiting,
  makeInitialData,
  pendingBookable,
  shouldSweep,
} from "./lib/artificial.mjs";

const T0 = Date.parse("2026-12-15T12:00:00Z");
const T1 = Date.parse("2026-12-15T12:15:00Z");
const iso = (ms) => new Date(ms).toISOString();

function session(over = {}) {
  return {
    id: "1001",
    theatreId: 7199,
    theatreName: "Cineplex Cinemas Varsity and VIP",
    auditorium: "Auditorium 5",
    date: "2026-12-25",
    start: "2026-12-25T19:00:00",
    experienceTypes: ["Regular"],
    hoCategoryCode: "0000000001",
    isSoldOut: false,
    ...over,
  };
}

function result(status, sessions = [], over = {}) {
  return {
    theatreId: 7199,
    date: "2026-12-25",
    theatreName: "Cineplex Cinemas Varsity and VIP",
    status,
    sessions,
    ...over,
  };
}

test("dateRange covers Dec 24 - Jan 14 without gaps", () => {
  assert.equal(ARTIFICIAL.dates.length, 22);
  assert.equal(ARTIFICIAL.dates[0], "2026-12-24");
  assert.equal(ARTIFICIAL.dates.at(-1), "2027-01-14");
});

test("first sweep is the baseline: listed and already bookable do not alert", () => {
  const first = applySweep(makeInitialData(iso(T0)), {
    generatedAt: iso(T0),
    results: [result("listed", [session({ availability: { requested: true, bookable: true } })])],
  });
  assert.equal(first.sessions["1001"].firstListedAt, iso(T0));
  assert.equal(first.sessions["1001"].firstBookableAt, iso(T0));
  assert.deepEqual(pendingBookable(first, T0), []);
});

test("listed, then bookable, produces exactly one pending alert", () => {
  const first = applySweep(makeInitialData(iso(T0)), {
    generatedAt: iso(T0),
    results: [result("listed", [session({ availability: { requested: true, bookable: false } })])],
  });
  assert.deepEqual(pendingBookable(first, T0), []);

  const second = applySweep(first, {
    generatedAt: iso(T1),
    results: [result("listed", [session({ availability: { requested: true, bookable: true } })])],
  });
  const pending = pendingBookable(second, T1);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, "1001");
  assert.equal(second.sessions["1001"].firstBookableAt, iso(T1));
});

test("a flicker keeps first-seen identity and a sent ping is never repeated", () => {
  const first = applySweep(makeInitialData(iso(T0)), {
    generatedAt: iso(T0),
    results: [result("listed", [session({ availability: { requested: true, bookable: true } })])],
  });
  const gone = applySweep(first, { generatedAt: iso(T1), results: [result("no-film")] });
  assert.equal(gone.sessions["1001"].listedNow, false);
  assert.equal(gone.sessions["1001"].firstListedAt, iso(T0));

  const back = applySweep(gone, {
    generatedAt: iso(T1 + 60000),
    results: [result("listed", [session({ availability: { requested: true, bookable: true } })])],
  });
  assert.equal(back.sessions["1001"].firstListedAt, iso(T0));
  assert.equal(back.activity.filter((a) => a.type === "bookable").length, 1);

  back.sessions["1001"].notifiedAt = T1 + 60000;
  assert.deepEqual(pendingBookable(back, T1 + 120000), []);
});

test("availability transport error preserves the last known bookable state", () => {
  const first = applySweep(makeInitialData(iso(T0)), {
    generatedAt: iso(T0),
    results: [result("listed", [session({ availability: { requested: true, bookable: true } })])],
  });
  const errored = applySweep(first, {
    generatedAt: iso(T1),
    results: [result("listed", [session({ availability: { requested: true, error: true } })])],
  });
  assert.equal(errored.sessions["1001"].bookableNow, true);
  assert.equal(errored.stats.lastSweepFailures, 1); // no hot boost while the API is failing
  assert.equal(errored.stats.failedAvailabilityRequests, 1);
});

test("sweep cadence: idle every 15 min, hot while waiting", () => {
  const waiting = applySweep(makeInitialData(iso(T0)), {
    generatedAt: iso(T0),
    results: [result("listed", [session({ availability: { requested: true, bookable: false } })])],
  });
  assert.equal(hasWaiting(waiting), true);
  assert.equal(shouldSweep(waiting, T0 + 1000), true);
  waiting.sessions["1001"].bookableNow = true;
  assert.equal(hasWaiting(waiting), false);
  assert.equal(shouldSweep(waiting, T0 + 1000), false);
  assert.equal(shouldSweep(waiting, T0 + 16 * 60000), true);
});

test("formatAlert batches every pending screening into one capped body", () => {
  const data = makeInitialData(iso(T0));
  const pending = Array.from({ length: 12 }, (_, i) =>
    session({ id: String(2000 + i), start: `2026-12-25T${String(8 + i).padStart(2, "0")}:00:00` }),
  );
  const body = formatAlert(data, pending, "https://example.test/artificial.html");
  assert.match(body, /Artificial: 12 screenings now bookable/);
  assert.match(body, /BOOKABLE - Fri Dec 25/);
  assert.match(body, /\.\.\. and 2 more now bookable/);
  assert.match(body, /Open tracker: https:\/\/example\.test\/artificial\.html/);
  assert.ok(Buffer.byteLength(body, "utf8") <= 3500);
});
