import assert from "node:assert/strict";
import test from "node:test";
import { candleCount } from "../api/market-snapshot.mjs";

test("a chart gets the candles it asks for, within what OKX gives a request", () => {
  assert.equal(candleCount("288"), 288);
  assert.equal(candleCount("3"), 3);
  assert.equal(candleCount("5000"), 299);
  assert.equal(candleCount("1"), 2);
});

test("a caller that does not say gets the eighty it always got", () => {
  assert.equal(candleCount(undefined), 80);
  assert.equal(candleCount(""), 80);
  assert.equal(candleCount("many"), 80);
  assert.equal(candleCount("0"), 80);
});
