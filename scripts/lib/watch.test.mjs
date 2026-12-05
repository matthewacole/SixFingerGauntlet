// node --test scripts/lib/watch.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import {
  ALREADY_SOLD_MARGIN,
  WATCH_WINDOW_MS,
  makeEntry,
  observe,
  onSaleStamp,
  pruneWatch,
  shouldRebuild,
  shouldWatch,
} from "./watch.mjs";

const RUN = Date.parse("2026-12-05T12:00:00Z");
const iso = (ms) => new Date(ms).toISOString();

function session(over = {}) {
  return {
    id: "1",
    date: "2026-12-17",
    theatreId: 7400,
    start: "2026-12-17T19:10:00",
    firstSeen: iso(RUN),
    onSale: false,
    notOnSale: true,
    isSoldOut: false,
    counts: null,
    ...over,
  };
}

function map(open, total = 100, broken = 0, goodSeats = open) {
  return { total, open, broken, goodSeats };
}

test("shouldWatch: only a genuinely new, not-on-sale, future showing", () => {
  assert.equal(shouldWatch(session(), RUN), true);
  assert.equal(shouldWatch(session({ onSale: true, notOnSale: false }), RUN), false);
  assert.equal(shouldWatch(session({ firstSeen: iso(RUN - 60000) }), RUN), false);
  assert.equal(shouldWatch(session({ start: iso(RUN - 1000) }), RUN), false);
});

test("shouldWatch: a transient failure is not a not-on-sale promise", () => {
  assert.equal(shouldWatch(session({ notOnSale: false }), RUN), false);
});

test("shouldRebuild: recovers a recent lost entry, not an ancient one", () => {
  assert.equal(shouldRebuild(session({ firstSeen: iso(RUN - 3600_000) }), RUN), true);
  assert.equal(shouldRebuild(session({ firstSeen: iso(RUN - 25 * 3600_000) }), RUN), false);
  assert.equal(shouldRebuild(session({ onSale: true, notOnSale: false }), RUN), false);
  assert.equal(shouldRebuild(session({ start: iso(RUN - 1000) }), RUN), false);
});

test("makeEntry: starts waiting with a 15-minute window", () => {
  const e = makeEntry(session(), RUN);
  assert.equal(e.status, "waiting");
  assert.equal(e.firstSeen, RUN);
  assert.equal(e.until, RUN + WATCH_WINDOW_MS);
  assert.equal(e.firstSaleAt, null);
  assert.equal(e.notifiedOnSale, false);
});

test("observe: no map keeps waiting, then expires after the window", () => {
  const e = makeEntry(session(), RUN);
  const before = observe(e, session(), RUN + 60000);
  assert.equal(before.entry.status, "waiting");
  assert.equal(before.sale, false);

  const after = observe(e, session(), RUN + WATCH_WINDOW_MS);
  assert.equal(after.entry.status, "expired");
  assert.equal(after.sale, false);
});

test("observe: a live map records the baseline but does not alert", () => {
  const e = makeEntry(session(), RUN);
  const { entry, sale } = observe(e, session({ onSale: true, counts: map(100) }), RUN + 60000);
  assert.equal(entry.status, "live");
  assert.equal(entry.baseOpen, 100);
  assert.equal(entry.baseGood, 100);
  assert.equal(entry.mapAt, RUN + 60000);
  assert.equal(sale, false);
});

test("observe: the first seat taken fires the second alert", () => {
  const e = { ...makeEntry(session(), RUN), status: "live", baseOpen: 100, baseGood: 100 };
  const { entry, sale } = observe(e, session({ onSale: true, counts: map(99) }), RUN + 120000);
  assert.equal(sale, true);
  assert.equal(entry.firstSaleAt, RUN + 120000);
});

test("observe: a full-open placeholder never fires", () => {
  const e = makeEntry(session(), RUN);
  const live = observe(e, session({ onSale: true, counts: map(328, 328) }), RUN + 60000);
  assert.equal(live.sale, false);
  const later = observe(live.entry, session({ onSale: true, counts: map(328, 328) }), RUN + 120000);
  assert.equal(later.sale, false);
  assert.equal(later.entry.firstSaleAt, null);
});

test("observe: a map that already shows seats gone is proof of an on-sale", () => {
  const e = makeEntry(session(), RUN);
  const { sale, entry } = observe(
    e,
    session({ onSale: true, counts: map(100 - ALREADY_SOLD_MARGIN, 100) }),
    RUN + 60000,
  );
  assert.equal(sale, true);
  assert.equal(entry.firstSaleAt, RUN + 60000);
});

test("observe: a shortfall below the margin is treated as noise", () => {
  const e = makeEntry(session(), RUN);
  const { sale } = observe(
    e,
    session({ onSale: true, counts: map(100 - (ALREADY_SOLD_MARGIN - 1), 100) }),
    RUN + 60000,
  );
  assert.equal(sale, false);
});

test("observe: a sold-out showing does not produce a buy-now alert", () => {
  const e = { ...makeEntry(session(), RUN), status: "live", baseOpen: 100, baseGood: 100 };
  const { sale, entry } = observe(
    e,
    session({ onSale: true, isSoldOut: true, counts: map(0) }),
    RUN + 120000,
  );
  assert.equal(sale, false);
  assert.equal(entry.firstSaleAt, null);
});

test("observe: a started showing ends the watch", () => {
  const e = makeEntry(session({ start: iso(RUN + 1000) }), RUN);
  const { ended } = observe(e, session({ onSale: true, counts: map(100) }), RUN + 2000);
  assert.equal(ended, true);
});

test("pruneWatch: drops started and very old entries", () => {
  const fresh = { ...makeEntry(session(), RUN), firstSeen: RUN };
  const started = { ...makeEntry(session({ start: iso(RUN - 1000) }), RUN), firstSeen: RUN };
  const old = { ...makeEntry(session(), RUN), firstSeen: RUN - 15 * 24 * 3600 * 1000 };
  const out = pruneWatch({ a: fresh, b: started, c: old }, RUN);
  assert.deepEqual(Object.keys(out), ["a"]);
});

test("onSaleStamp: new, flipped, inherited, and legacy", () => {
  assert.equal(onSaleStamp({ onSale: true }, null, RUN), RUN);
  assert.equal(onSaleStamp({ onSale: true }, { onSale: false }, RUN), RUN);
  assert.equal(onSaleStamp({ onSale: true }, { onSale: true, onSaleAt: 123 }, RUN), 123);
  assert.equal(onSaleStamp({ onSale: true }, { onSale: undefined }, RUN), 0);
  assert.equal(onSaleStamp({ onSale: false }, { onSale: true, onSaleAt: 123 }, RUN), null);
});
