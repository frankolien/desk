import assert from "node:assert/strict";
import { test } from "node:test";

import { memoryStore } from "../api/_store.mjs";
import {
  IDLE_RECHECK_MS, PERP_DAILY_CAP, nearLiquidation, normalize, ownerRound, perpDeliveries, perpPayload, perpRound, perpStateKey,
} from "../api/_perp-alerts.mjs";
import { createHandler, parseSubscription, scan } from "../api/alerts.mjs";

const OWNER = "5Lz6uQmkd9fz1dFzQqzpGKfqRkJpwoPVgQZT2Hn3888Q";
const INSTALL = "ab".repeat(32);
const TOKEN = "cd".repeat(32);
const NOW = Date.UTC(2026, 11, 2, 12);
const MIN = 60_000;
const both = new Set(["jupiter", "phoenix"]);

const sol = (mark, overrides = {}) => normalize("jupiter", {
  market: "SOL", side: "long", entry: 100, mark, liquidation: 80, leverage: 5, pnl: 0.6, pnlPercent: 12, ...overrides,
});

/// Runs positions through rounds a minute apart, returning each round's event kinds.
function rounds(marks, { make = (mark) => sol(mark), start = NOW } = {}) {
  let held = {};
  return marks.map((mark, index) => {
    const { next, events } = perpRound(held, mark == null ? [] : [make(mark)], { read: both, now: start + index * MIN });
    held = next;
    return events.map((event) => event.kind);
  });
}

test("a position seen for the first time starts where it is, without a push", () => {
  assert.deepEqual(rounds([104.5]), [[]]);
  const { next } = perpRound({}, [sol(104.5)], { read: both, now: NOW });
  assert.equal(next["jupiter:SOL:long"].told, 2);
});

test("each further 2% from the entry rings once, either way; back near entry re-arms quietly", () => {
  assert.deepEqual(rounds([100.5, 102.1, 102.3, 102.0, 104.5, 104.0, 100.5, 102.3, 97.6]), [
    [], [], ["step"], [], ["step"], [], [], ["step"], ["step"],
  ], "2.1% is on the line, 2.3% is a step; 4.5% is the next; 0.5% re-arms; down 2.4% is a step the other way");
  assert.deepEqual(rounds([100, 95.7]), [[], ["step"]], "a jump of two steps is one push");
});

test("an entry that moves (an add) starts the steps again from the new entry, without a push", () => {
  let held = perpRound({}, [sol(101)], { read: both, now: NOW }).next;
  const moved = perpRound(held, [normalize("jupiter", { market: "SOL", side: "long", entry: 103, mark: 103.4, liquidation: 82, leverage: 5, pnl: 1 })], { read: both, now: NOW + MIN });
  assert.deepEqual(moved.events, []);
  held = moved.next;
  assert.equal(held["jupiter:SOL:long"].entry, 103);
});

test("the step push says how far the market moved and what the position is worth", () => {
  const up = perpPayload({ kind: "step", position: { ...sol(102.4), symbol: "MON" } });
  assert.equal(up.aps.alert.title, "MON is up 2.4% since your long");
  assert.equal(up.aps.alert.body, "Your 5x is +$0.60 (+12%).");
  assert.deepEqual([up.desk.type, up.desk.venue, up.desk.market, up.desk.side], ["perp", "jupiter", "MON", "long"]);
  const down = perpPayload({ kind: "step", position: { ...sol(97.6), pnl: -0.6, pnlPercent: -12 } });
  assert.equal(down.aps.alert.title, "SOL is down 2.4% since your long");
  assert.equal(down.aps.alert.body, "Your 5x is −$0.60 (−12%).");
  const short = normalize("phoenix", { symbol: "BTC", side: "short", entry: 90_000, mark: 87_700, liquidation: 99_000, leverage: 2.5, pnl: 23, pnlPercent: null });
  const payload = perpPayload({ kind: "step", position: short });
  assert.equal(payload.aps.alert.title, "BTC is down 2.6% since your short");
  assert.equal(payload.aps.alert.body, "Your 2.5x is +$23.00 (+6.4%).", "a missing percent is worked out from the move and the leverage");
});

test("pushes per position are capped at six a day; the cap rolls after 24 hours", () => {
  const swings = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? 102.5 : 100));
  const kinds = rounds([100, ...swings]).flat();
  assert.equal(kinds.filter((kind) => kind === "step").length, PERP_DAILY_CAP);
  const day = 86_400_000;
  let held = {};
  const at = (mark, now) => { const out = perpRound(held, [sol(mark)], { read: both, now }); held = out.next; return out.events.length; };
  at(100, NOW);
  let sent = 0;
  for (let i = 0; i < 16; i += 1) sent += at(i % 2 === 0 ? 102.5 : 100, NOW + (i + 1) * MIN);
  assert.equal(sent, PERP_DAILY_CAP);
  assert.equal(at(102.5, NOW + 20 * MIN), 0, "capped within the day");
  at(100, NOW + 21 * MIN);
  assert.equal(at(102.5, NOW + day + 22 * MIN), 1, "a day later the cap has room again");
});

test("one warning within a fifth of the way to liquidation, never repeated", () => {
  assert.equal(nearLiquidation(sol(84)), true);
  assert.equal(nearLiquidation(sol(84.5)), false);
  assert.equal(nearLiquidation(normalize("phoenix", { symbol: "ETH", side: "short", entry: 100, mark: 116.5, liquidation: 120 })), true);
  assert.equal(nearLiquidation(sol(84, { liquidation: null })), false);
  const kinds = rounds([90, 84, 83.5, 85]).map((round) => round.filter((kind) => kind === "warning").length);
  assert.deepEqual(kinds, [0, 1, 0, 0]);
  const warning = perpPayload({ kind: "warning", position: sol(84, { pnl: -3.2, pnlPercent: -80 }) });
  assert.equal(warning.aps.alert.title, "Your SOL long is near liquidation");
  assert.equal(warning.aps.alert.body, "SOL is at $84.00, liquidation at $80.00. Your 5x is −$3.20 (−80%).");
  assert.equal(warning.aps["interruption-level"], "time-sensitive");
});

test("a position gone from a venue that was read is closed; one that wasn't read is kept", () => {
  const held = perpRound({}, [sol(101)], { read: both, now: NOW }).next;
  const unread = perpRound(held, [], { read: new Set(["phoenix"]), now: NOW + MIN });
  assert.deepEqual(unread.events, []);
  assert.ok(unread.next["jupiter:SOL:long"]);
  const gone = perpRound(held, [], { read: both, now: NOW + MIN });
  assert.deepEqual(gone.events.map((event) => event.kind), ["closed"]);
  assert.deepEqual(gone.next, {});
  assert.equal(perpPayload(gone.events[0]).aps.alert.title, "Your SOL long is closed");
  assert.equal(perpPayload(gone.events[0]).aps.alert.body, "Last seen at +$0.60 (+12%).");
  const liquidated = perpPayload({ kind: "liquidated", position: sol(80.5) });
  assert.equal(liquidated.aps.alert.title, "Your SOL long was liquidated");
  assert.equal(liquidated.aps.alert.body, "SOL reached $80.00, its liquidation price.");
});

function fakeReaders(book) {
  const calls = { jupiter: 0, phoenix: 0 };
  return {
    calls,
    jupiter: async () => { calls.jupiter += 1; if (book.fail) throw new Error("down"); return book.jupiter ?? []; },
    phoenix: async () => { calls.phoenix += 1; return book.phoenix ?? []; },
    liquidated: async () => Boolean(book.liquidated),
  };
}

test("an owner with nothing open is read every five minutes; a venue they hold on, every round", async () => {
  const book = {};
  const readers = fakeReaders(book);
  let raw = null;
  const step = async (now) => { const out = await ownerRound(OWNER, raw, readers, now); if (out) raw = JSON.stringify(out.state); return out; };
  await step(NOW);
  assert.deepEqual(readers.calls, { jupiter: 1, phoenix: 1 });
  assert.equal(await step(NOW + MIN), null, "nothing due: no reads at all");
  assert.deepEqual(readers.calls, { jupiter: 1, phoenix: 1 });
  book.jupiter = [{ market: "SOL", side: "long", entry: 100, mark: 100.5, liquidation: 80, leverage: 5, pnl: 0.1, pnlPercent: 2 }];
  await step(NOW + IDLE_RECHECK_MS);
  await step(NOW + IDLE_RECHECK_MS + MIN);
  await step(NOW + IDLE_RECHECK_MS + 2 * MIN);
  assert.deepEqual(readers.calls, { jupiter: 4, phoenix: 2 }, "Jupiter each round once a position is there; Phoenix stays on the slow check");
  book.fail = true;
  const failed = await step(NOW + IDLE_RECHECK_MS + 3 * MIN);
  assert.deepEqual(failed.events, [], "a failed read is not a close");
  book.fail = false;
  book.jupiter = [];
  book.liquidated = true;
  const gone = await step(NOW + IDLE_RECHECK_MS + 4 * MIN);
  assert.deepEqual(gone.events.map((event) => event.kind), ["liquidated"]);
});

test("deliveries go to each phone on the owner, and the state is written before any push", async () => {
  const store = memoryStore();
  const book = { jupiter: [{ market: "SOL", side: "long", entry: 100, mark: 100, liquidation: 80, leverage: 5, pnl: 0, pnlPercent: 0 }] };
  const readers = fakeReaders(book);
  const subscribers = [{ id: "a", record: { perpOwner: OWNER } }, { id: "b", record: { perpOwner: OWNER } }, { id: "c", record: { perpOwner: null } }];
  assert.equal((await perpDeliveries({ store, subscribers, readers, now: NOW })).deliveries.length, 0);
  book.jupiter[0].mark = 102.5;
  const out = await perpDeliveries({ store, subscribers, readers, now: NOW + MIN });
  assert.deepEqual(out.deliveries.map((d) => d.id), ["a", "b"]);
  assert.equal(out.deliveries[0].collapseId, "perp-jupiter-SOL-long");
  assert.equal(JSON.parse(store.values.get(perpStateKey(OWNER))).positions["jupiter:SOL:long"].told, 1);
  assert.equal((await perpDeliveries({ store, subscribers, readers, now: NOW + 2 * MIN })).deliveries.length, 0, "a re-run never repeats");
});

test("the app registers its Solana address; the round reads it and pushes through APNs", async () => {
  const parsed = parseSubscription({ install: INSTALL, token: TOKEN, traders: [], solana: OWNER, perpAlerts: true });
  assert.equal(parsed.record.perpOwner, OWNER);
  assert.equal(parseSubscription({ install: INSTALL, token: TOKEN, traders: [], solana: OWNER, perpAlerts: false }).record.perpOwner, null);
  assert.equal(parseSubscription({ install: INSTALL, token: TOKEN, traders: [], solana: "0xnope", perpAlerts: true }).record.perpOwner, null);

  const store = memoryStore();
  const sent = [];
  const apns = { async send(record, payload) { sent.push(payload); return { status: 200, environment: "sandbox" }; }, close() {} };
  const handler = createHandler(() => ({ store, apns, chain: {}, markets: async () => new Map(), secret: "s", sleep: async () => {} }));
  const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  await handler({ method: "POST", query: {}, body: { install: INSTALL, token: TOKEN, environment: "sandbox", traders: [], solana: OWNER, perpAlerts: true } }, res);
  assert.equal(res.code, 200, "perp alerts alone keep a subscription");
  assert.equal(sent[0].aps.alert.title, "Position alerts are on");
  const book = { phoenix: [{ symbol: "ETH", side: "short", entry: 3000, mark: 3000, liquidation: 3600, leverage: 3, pnl: 0 }] };
  const readers = fakeReaders(book);
  await scan({ store, chain: {}, apns, markets: new Map(), perps: readers, now: NOW });
  book.phoenix[0].mark = 2920;
  const report = await scan({ store, chain: {}, apns, markets: new Map(), perps: readers, now: NOW + MIN });
  assert.deepEqual(report.perps, { events: 1, sent: 1 });
  assert.equal(sent.at(-1).aps.alert.title, "ETH is down 2.7% since your short");
});
