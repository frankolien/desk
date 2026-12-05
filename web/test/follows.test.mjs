import assert from "node:assert/strict";
import { test } from "node:test";
import { privateKeyToAccount } from "viem/accounts";

import { carryAllAlertFollows, follow, graph, isDeskUser, list, mutual, openSession, sessionMessage, suggested, tracked, whoseToken } from "../api/_follows.mjs";
import { memoryStore } from "../api/_store.mjs";

const NOW = Date.parse("2026-12-02T10:00:00Z");
const alice = privateKeyToAccount(`0x${"11".repeat(32)}`);
const bob = privateKeyToAccount(`0x${"22".repeat(32)}`);
const carol = privateKeyToAccount(`0x${"33".repeat(32)}`);

async function signIn(store, account, now = NOW) {
  const signature = await account.signMessage({ message: sessionMessage(account.address, now) });
  const out = await openSession(store, { address: account.address, timestamp: now, signature }, { now });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  return out.body.token;
}

test("a session is only given to the wallet that signed for it", async () => {
  const store = memoryStore();
  const token = await signIn(store, alice);
  assert.equal(await whoseToken(store, token), alice.address.toLowerCase());
  assert.equal(await whoseToken(store, "f".repeat(64)), null, "an unknown token belongs to nobody");
  assert.equal(await whoseToken(store, "not a token"), null);

  // Bob's signature can't open a session for Alice's address.
  const forged = await bob.signMessage({ message: sessionMessage(alice.address, NOW) });
  const refused = await openSession(store, { address: alice.address, timestamp: NOW, signature: forged }, { now: NOW });
  assert.equal(refused.status, 401);
  // An old signature can't be replayed.
  const old = await alice.signMessage({ message: sessionMessage(alice.address, NOW - 3_600_000) });
  assert.equal((await openSession(store, { address: alice.address, timestamp: NOW - 3_600_000, signature: old }, { now: NOW })).status, 400);
  assert.ok(await isDeskUser(store, alice.address), "signing in puts someone on Desk");
});

test("follow and unfollow keep both sides of the graph, and counts follow", async () => {
  const store = memoryStore();
  const [a, b] = [await signIn(store, alice), await signIn(store, bob)];
  assert.deepEqual((await follow(store, { token: a, target: bob.address, on: true }, NOW)).body, { following: true, followers: 1 });
  // Following twice doesn't count twice.
  assert.equal((await follow(store, { token: a, target: bob.address, on: true }, NOW)).body.followers, 1);
  let g = (await graph(store, { address: bob.address, viewer: alice.address })).body;
  assert.deepEqual([g.followers, g.following, g.viewerFollows, g.followsViewer, g.mutual], [1, 0, true, false, false]);
  assert.equal(await mutual(store, alice.address, bob.address), false);

  await follow(store, { token: b, target: alice.address, on: true }, NOW);
  assert.equal(await mutual(store, alice.address, bob.address), true);

  assert.deepEqual((await follow(store, { token: a, target: bob.address, on: false }, NOW)).body, { following: false, followers: 0 });
  g = (await graph(store, { address: bob.address, viewer: alice.address })).body;
  assert.deepEqual([g.followers, g.viewerFollows, g.followsViewer], [0, false, true]);
  assert.equal(await mutual(store, alice.address, bob.address), false);
});

test("a follow needs a real session, someone on Desk, and not oneself", async () => {
  const store = memoryStore();
  const a = await signIn(store, alice);
  assert.equal((await follow(store, { token: "0".repeat(64), target: bob.address, on: true })).status, 401);
  assert.equal((await follow(store, { address: alice.address, target: bob.address, on: true })).status, 401, "a claimed address is not a session");
  assert.equal((await follow(store, { token: a, target: alice.address, on: true })).status, 400);
  assert.equal((await follow(store, { token: a, target: carol.address, on: true })).status, 404, "Carol isn't on Desk");
  // A Desk profile is enough to be followed.
  await store.set(`profile:${carol.address.toLowerCase()}`, JSON.stringify({ name: "Carol", tag: "carol", updatedAt: NOW }));
  assert.equal((await follow(store, { token: a, target: carol.address, on: true })).status, 200);
});

test("following is rate-limited per person", async () => {
  const store = memoryStore();
  const a = await signIn(store, alice);
  await signIn(store, bob);
  let last;
  for (let i = 0; i < 31; i += 1) last = await follow(store, { token: a, target: bob.address, on: i % 2 === 0 });
  assert.equal(last.status, 429);
});

test("lists show profiles, whether the viewer follows each, and can be searched", async () => {
  const store = memoryStore();
  const [a, b, c] = [await signIn(store, alice), await signIn(store, bob), await signIn(store, carol)];
  await store.set(`profile:${bob.address.toLowerCase()}`, JSON.stringify({ name: "Bob", tag: "bobby", updatedAt: NOW }));
  await follow(store, { token: a, target: bob.address, on: true }, NOW);
  await follow(store, { token: a, target: carol.address, on: true }, NOW + 1);
  await follow(store, { token: c, target: bob.address, on: true }, NOW);

  const following = (await list(store, { address: alice.address, list: "following", viewer: carol.address })).body.rows;
  assert.deepEqual(following.map((r) => r.address), [carol.address.toLowerCase(), bob.address.toLowerCase()], "newest first");
  const bobRow = following.find((r) => r.tag === "bobby");
  assert.deepEqual([bobRow.name, bobRow.followers, bobRow.viewerFollows], ["Bob", 2, true]);
  const found = (await list(store, { address: alice.address, list: "following", q: "@bob" })).body.rows;
  assert.deepEqual(found.map((r) => r.tag), ["bobby"]);
  assert.equal((await list(store, { address: bob.address, list: "followers" })).body.rows.length, 2);
  assert.equal((await list(store, { address: bob.address, list: "nonsense" })).status, 400);

  // Suggested leaves out the viewer and whoever they already follow.
  const ideas = (await suggested(store, { viewer: carol.address })).body.rows.map((r) => r.address);
  assert.ok(!ideas.includes(carol.address.toLowerCase()));
  assert.ok(!ideas.includes(bob.address.toLowerCase()));
  assert.ok(ideas.includes(alice.address.toLowerCase()));
  assert.ok(b);
});

test("follows made for trade alerts before the graph existed count as follows of Desk users", async () => {
  const store = memoryStore();
  await signIn(store, bob);
  const stranger = "0x00000000000000000000000000000000000000aa";
  // Alice's phone follows Bob (on Desk) and a stranger (not on Desk) for alerts.
  await store.sadd("alerts:subs", "phone-a");
  await store.set("alerts:sub:phone-a", JSON.stringify({ me: { address: alice.address.toLowerCase(), networks: ["mainnet"] }, traders: [bob.address.toLowerCase(), stranger] }));
  // A phone that never said whose it is can't be counted.
  await store.sadd("alerts:subs", "phone-x");
  await store.set("alerts:sub:phone-x", JSON.stringify({ me: null, traders: [bob.address.toLowerCase()] }));
  const g = (await graph(store, { address: bob.address, viewer: alice.address })).body;
  assert.deepEqual([g.followers, g.viewerFollows], [1, true]);
  assert.equal((await graph(store, { address: stranger })).body.followers, 0, "only Desk users are carried over");
  assert.equal(await carryAllAlertFollows(store), 0, "it runs once");
});

test("the Following list is kept per account and only its owner reads it", async () => {
  const store = memoryStore();
  const mine = await signIn(store, alice);
  const theirs = await signIn(store, bob);
  const sol = "DTyR54C98jtA2CVqZtSXN8afQasGyYMkdnJt2KNQoHYb";
  assert.deepEqual((await tracked(store, { token: mine })).body.list, [], "nothing saved yet");
  const saved = await tracked(store, { token: mine, list: [
    { address: "0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD", name: "whale", minUsd: 500, firstBuysOnly: true },
    { address: sol, name: "x".repeat(40), minUsd: -3 },
    { address: sol },
    { address: "not an address" },
  ] });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.list, [
    { address: "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd", name: "whale", minUsd: 500, firstBuysOnly: true },
    { address: sol, name: "x".repeat(24), minUsd: 250, firstBuysOnly: false },
  ]);
  assert.equal((await tracked(store, { token: mine })).body.list.length, 2, "read back on a new install");
  assert.deepEqual((await tracked(store, { token: theirs })).body.list, [], "someone else's token sees their own list");
  assert.equal((await tracked(store, { token: "f".repeat(64) })).status, 401);
  assert.equal((await tracked(store, { token: mine, list: "nope" })).status, 400);
});

test("a first read with nothing saved brings back the list old installs sent with their alerts", async () => {
  const store = memoryStore();
  const mine = await signIn(store, alice);
  const me = { address: alice.address.toLowerCase() };
  for (const id of ["old", "other", "older"]) await store.sadd("alerts:subs", id);
  await store.set("alerts:sub:old", JSON.stringify({ me, wallets: [{ address: "0x1111111111111111111111111111111111111111", name: "a", minUsd: 100 }] }));
  await store.set("alerts:sub:older", JSON.stringify({ me, wallets: [{ address: "0x1111111111111111111111111111111111111111" }, { address: "0x2222222222222222222222222222222222222222", name: "b" }] }));
  await store.set("alerts:sub:other", JSON.stringify({ me: { address: bob.address.toLowerCase() }, wallets: [{ address: "0x3333333333333333333333333333333333333333" }] }));
  const back = (await tracked(store, { token: mine })).body.list.map((row) => row.address).sort();
  assert.deepEqual(back, ["0x1111111111111111111111111111111111111111", "0x2222222222222222222222222222222222222222"]);
  // Once something is saved, that is the list, even an empty one.
  await tracked(store, { token: mine, list: [] });
  assert.deepEqual((await tracked(store, { token: mine })).body.list, []);
});
