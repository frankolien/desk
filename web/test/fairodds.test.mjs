import assert from "node:assert/strict";
import { test } from "node:test";

import { edge, fairUp, normalCdf, proceeds, sharesFor, volatility } from "../api/_fairodds.mjs";

test("the normal CDF is right at the usual points", () => {
  assert.ok(Math.abs(normalCdf(0) - 0.5) < 1e-7);
  assert.ok(Math.abs(normalCdf(1.96) - 0.975) < 1e-4);
  assert.ok(Math.abs(normalCdf(-1) - 0.1587) < 1e-4);
});

test("volatility reads per-second log returns and needs enough of them", () => {
  const flat = Array.from({ length: 100 }, (_, i) => [i, 100]);
  assert.equal(volatility(flat), 0);
  assert.equal(volatility(flat.slice(0, 10)), null);
  const zigzag = Array.from({ length: 100 }, (_, i) => [i, i % 2 ? 100.1 : 100]);
  assert.ok(volatility(zigzag) > 0.0009 && volatility(zigzag) < 0.0011);
});

test("fair odds: even at the line, firmer as time runs out, and settled by the fixed average", () => {
  const sigma = 0.0001;
  assert.ok(Math.abs(fairUp({ price: 100, beat: 100, left: 200, sigma }) - 0.5) < 1e-9);
  const early = fairUp({ price: 100.05, beat: 100, left: 280, sigma });
  const late = fairUp({ price: 100.05, beat: 100, left: 70, sigma });
  assert.ok(early > 0.5 && late > early, "the same lead is worth more with less time left");
  // Inside the last minute: 50 of 60 seconds averaged 100.2, so a dip to 99.9 now barely matters.
  const locked = fairUp({ price: 99.9, beat: 100, left: 10, sigma, fixed: 100.2 });
  assert.ok(locked > 0.99);
  assert.equal(fairUp({ price: 99, beat: 100, left: 0, sigma, fixed: 100 }), 1, "a tie is Up");
  assert.equal(fairUp({ price: 100, beat: 0, left: 60, sigma }), null);
});

test("fees: Jupiter's 2% plus Polymarket's p(1-p) on the way in and out", () => {
  const shares = sharesFor(10, 0.5, 0.07);
  assert.ok(Math.abs(shares - 10 / (0.51 + 0.0175)) < 1e-9);
  assert.ok(Math.abs(proceeds(10, 0.5, 0.07) - 10 * (0.49 - 0.0175)) < 1e-9);
  assert.ok(edge(0.5, 0.5, 0.07) < 0, "a fair coin at a fair price loses the fees");
  assert.ok(edge(0.9, 0.8, 0.05) > 0.05);
  assert.equal(edge(0.9, 1, 0.05), null);
});
