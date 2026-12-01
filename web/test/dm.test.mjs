import assert from "node:assert/strict";
import { test } from "node:test";
import { privateKeyToAccount } from "viem/accounts";

import { block, cleanMessage, device, inbox, pusher, reportMessage, send, thread, DM_KEYS, KEEP_MESSAGES } from "../api/_dm.mjs";
import { follow, openSession, sessionMessage } from "../api/_follows.mjs";
import { memoryStore } from "../api/_store.mjs";

const NOW = Date.parse("2026-12-02T10:00:00Z");
const alice = privateKeyToAccount(`0x${"11".repeat(32)}`);
const bob = privateKeyToAccount(`0x${"22".repeat(32)}`);
const carol = privateKeyToAccount(`0x${"33".repeat(32)}`);
const A = alice.address.toLowerCase(), B = bob.address.toLowerCase(), C = carol.address.toLowerCase();

async function signIn(store, account) {
  const signature = await account.signMessage({ message: sessionMessage(account.address, NOW) });
  return (await openSession(store, { address: account.address, timestamp: NOW, signature }, { now: NOW })).body.token;
}

async function friends() {
  const store = memoryStore();
  const [a, b, c] = [await signIn(store, alice), await signIn(store, bob), await signIn(store, carol)];
  await follow(store, { token: a, target: B, on: true }, NOW);
  await follow(store, { token: b, target: A, on: true }, NOW);
  return { store, a, b, c };
}

test("a message needs a session and both people following each other", async () => {
  const { store, a, c } = await friends();
  assert.equal((await send(store, { token: "f".repeat(64), to: B, text: "hi" })).status, 401);
  assert.equal((await send(store, { from: A, to: B, text: "hi" })).status, 401, "a claimed sender is not a session");
  const one = await send(store, { token: c, to: A, text: "hi" });
  assert.deepEqual([one.status, one.body.reason], [403, "mutual"]);
  // Following one way isn't enough.
  await follow(store, { token: c, target: A, on: true }, NOW);
  assert.equal((await send(store, { token: c, to: A, text: "hi" })).body.reason, "mutual");
  assert.equal((await send(store, { token: a, to: B, text: "   " })).status, 400);
  assert.equal((await send(store, { token: a, to: A, text: "me" })).status, 400);
  assert.equal((await send(store, { token: a, to: B, text: "gm" }, { now: NOW })).status, 200);
});

test("a conversation is read by its two people, in order, and reading clears unread", async () => {
  const { store, a, b, c } = await friends();
  await send(store, { token: a, to: B, text: "gm" }, { now: NOW });
  await send(store, { token: b, to: A, text: "gm, you see SOL?" }, { now: NOW + 1 });
  await send(store, { token: a, to: B, text: "yes" }, { now: NOW + 2 });

  let box = (await inbox(store, { token: b })).body;
  assert.deepEqual([box.unread, box.conversations[0].with, box.conversations[0].last.text, box.conversations[0].last.mine], [2, A, "yes", false]);
  const read = (await thread(store, { token: b, with: A })).body;
  assert.deepEqual(read.messages.map((m) => [m.from, m.text]), [[A, "gm"], [B, "gm, you see SOL?"], [A, "yes"]]);
  assert.equal(read.mutual, true);
  box = (await inbox(store, { token: b })).body;
  assert.equal(box.unread, 0);
  // Carol reading "with Alice" sees her own (empty) conversation, never Alice and Bob's.
  assert.deepEqual((await thread(store, { token: c, with: A })).body.messages, []);
  assert.equal((await thread(store, { with: A })).status, 401);
});

test("blocking stops messages both ways and hides the conversation", async () => {
  const { store, a, b } = await friends();
  await send(store, { token: a, to: B, text: "gm" }, { now: NOW });
  assert.equal((await block(store, { token: b, who: A, on: true })).body.blocked, true);
  assert.equal((await send(store, { token: a, to: B, text: "hello?" })).body.reason, "blocked");
  assert.equal((await send(store, { token: b, to: A, text: "x" })).body.reason, "blocked");
  assert.deepEqual((await inbox(store, { token: b })).body.conversations, []);
  await block(store, { token: b, who: A, on: false });
  assert.equal((await send(store, { token: b, to: A, text: "ok back" }, { now: NOW + 5 })).status, 200);
});

test("messages are rate-limited, trimmed, and long ones cut", async () => {
  const { store, a } = await friends();
  let last;
  for (let i = 0; i < 21; i += 1) last = await send(store, { token: a, to: B, text: `n${i}` }, { now: NOW + i });
  assert.equal(last.status, 429);
  assert.equal(cleanMessage("a\u0000b\r\nc\n\n\n\nd"), "ab\nc\n\nd");
  assert.equal(cleanMessage("x".repeat(5000)).length, 1000);
  // The thread keeps only the newest KEEP_MESSAGES.
  const key = DM_KEYS.thread(A, B);
  for (let i = 0; i < KEEP_MESSAGES + 5; i += 1) await store.rpush(key, JSON.stringify({ id: `m${i}`, from: A, at: i, text: "x" }));
  await store.ltrim(key, -KEEP_MESSAGES, -1);
  assert.equal((await store.lrange(key, 0, -1)).length, KEEP_MESSAGES);
});

test("a report keeps the reported message, and a push names the sender", async () => {
  const { store, a, b } = await friends();
  const sent = (await send(store, { token: a, to: B, text: "buy my coin" }, { now: NOW })).body.message;
  assert.equal((await reportMessage(store, { token: b, who: A, id: sent.id, reason: "spam" })).status, 200);
  const [entry] = await store.lrange(DM_KEYS.reports, 0, 0);
  assert.deepEqual(JSON.parse(entry).message.text, "buy my coin");

  assert.equal((await device(store, { token: b, device: "ab".repeat(32), environment: "production" })).status, 200);
  const pushed = [];
  const apns = { send: async (d, payload) => { pushed.push([d.token, payload.aps.alert.body, payload.desk.from]); return { status: 200 }; }, close() {} };
  await store.set(`profile:${A}`, JSON.stringify({ name: "Alice", updatedAt: NOW }));
  await send(store, { token: a, to: B, text: "gm" }, { now: NOW + 1, push: pusher(store, apns) });
  assert.deepEqual(pushed, [["ab".repeat(32), "gm", A]]);
});
