import assert from "node:assert/strict";
import { test } from "node:test";

import { within } from "../api/token-details.mjs";

test("a feed past its deadline counts as empty, and a failed one too", async () => {
  assert.deepEqual(await within(20, new Promise(() => {})), []);
  assert.deepEqual(await within(20, Promise.reject(new Error("okx down"))), []);
  assert.deepEqual(await within(1_000, Promise.resolve([1, 2])), [1, 2]);
});
