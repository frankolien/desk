import assert from "node:assert/strict";
import test from "node:test";

import { kolNames, kolOf, readKols } from "../api/_kols.mjs";
import { describeIdentity } from "../api/_identity.mjs";
import { memoryStore } from "../api/_store.mjs";

const CUPSEY = "suqh5sHtr8HyJ7q8scBimULPkPpA557prMG47xCHQfK";
const OTHER = "4BdKaxN8G6ka4GYtQQWk4G4dZRUTX2vQH9GcXdBREFUk";
const page = (traders, nextCursor = null) => ({ traders, pagination: { hasMore: Boolean(nextCursor), nextCursor } });
const row = (wallet, name, twitter, avatar = `https://kol-avatar.solanatracker.io/${wallet}`) => ({ wallet, identity: { name, twitter, avatar, type: "kol" } });

const tracker = (pages) => {
  const asked = [];
  const fetchImpl = async (url, init) => {
    asked.push({ url: String(url), key: init.headers["x-api-key"] });
    const cursor = new URL(url).searchParams.get("cursor");
    return { ok: true, status: 200, json: async () => pages[cursor ?? "first"] };
  };
  return { fetchImpl, asked };
};

test("a listed wallet is a name, an X handle without its @s, and a picture", () => {
  assert.deepEqual(kolOf(row(CUPSEY, "Cupsey", "@@Cupseyy")), { wallet: CUPSEY, name: "Cupsey", x: "Cupseyy", avatar: `https://kol-avatar.solanatracker.io/${CUPSEY}` });
  assert.equal(kolOf(row(OTHER, "crypto cir...", null)).name, "crypto cir", "a name cut short keeps what is there");
  assert.equal(kolOf(row(OTHER, null, "@anon")).name, "@anon");
  assert.equal(kolOf(row(OTHER, null, null)), null);
  assert.equal(kolOf(row("0xnotsolana", "x", "y")), null);
  assert.equal(kolOf(row(OTHER, "a", "b", "http://insecure")).avatar, null);
});

test("every page is read with the key", async () => {
  const { fetchImpl, asked } = tracker({ first: page([row(CUPSEY, "Cupsey", "@Cupseyy")], "c2"), c2: page([row(OTHER, "Other", null)]) });
  const kols = await readKols({ fetchImpl, key: "k" });
  assert.deepEqual(kols.map((k) => k.name), ["Cupsey", "Other"]);
  assert.deepEqual(asked.map((a) => a.key), ["k", "k"]);
  assert.match(asked[1].url, /cursor=c2/);
});

test("names are read once a day into the store, and found from it after", async () => {
  const store = memoryStore();
  const { fetchImpl, asked } = tracker({ first: page([row(CUPSEY, "Cupsey", "@Cupseyy")]) });
  const first = await kolNames(store, [CUPSEY, OTHER, "0xabc"], { fetchImpl, key: "k", background: () => {} });
  assert.deepEqual([...first.keys()], [CUPSEY]);
  await kolNames(store, [CUPSEY], { fetchImpl, key: "k", background: () => {} });
  assert.equal(asked.length, 1, "the second look is the store's");
  assert.equal((await kolNames(store, [CUPSEY], { fetchImpl, key: "" })).size, 0, "without a key nothing is asked");
});

test("a known trader's name, X handle and picture are their identity, under their own Desk profile", () => {
  const kol = { name: "Cupsey", x: "Cupseyy", avatar: "https://kol-avatar.solanatracker.io/a" };
  const known = describeIdentity(CUPSEY, { kol });
  assert.deepEqual([known.name, known.source, known.x, known.avatar], ["Cupsey", "kol", "Cupseyy", kol.avatar]);
  const own = describeIdentity(CUPSEY, { desk: { name: "cupsey on desk", avatar: null }, kol });
  assert.equal(own.name, "cupsey on desk");
  assert.equal(own.avatar, kol.avatar, "their picture still shows");
});
