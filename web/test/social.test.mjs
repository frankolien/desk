import assert from "node:assert/strict";
import test from "node:test";

import { comment, counts, postKey, react, readComments, share, sharedPosts } from "../api/_social.mjs";
import { compose } from "../api/_pulse.mjs";
import { memoryStore } from "../api/_store.mjs";

const A = "a".repeat(64), B = "b".repeat(64);
const POST = "win:Owner1:win:77::2991";
const WALLET = "0x" + "12".repeat(20), OWNER = "Dd9BM9vicANDE1yWCWFGhPfr9zLBNJfrBdrv3Wc4aCZp";

test("a reaction goes on and off, and counts come back with the caller's own", async () => {
  const store = memoryStore();
  assert.deepEqual((await react(store, { id: POST, emoji: "fire", install: A })).body, { on: true, count: 1 });
  assert.deepEqual((await react(store, { id: POST, emoji: "fire", install: B })).body, { on: true, count: 2 });
  await react(store, { id: POST, emoji: "rocket", install: A });
  assert.deepEqual((await react(store, { id: POST, emoji: "fire", install: A })).body, { on: false, count: 1 }, "a second tap takes it back");
  const seen = (await counts(store, { ids: [POST, "quiet"], install: A })).body.counts;
  assert.deepEqual(seen[POST], { reactions: { fire: 1, rocket: 1 }, comments: 0, mine: ["rocket"] });
  assert.equal(seen.quiet, undefined, "a post nobody touched isn't sent");
  assert.equal((await react(store, { id: POST, emoji: "skull", install: A })).status, 400);
  assert.equal((await react(store, { id: POST, emoji: "fire", install: "nope" })).status, 401);
});

test("comments are kept per post, oldest first, and counted", async () => {
  const store = memoryStore();
  await comment(store, { id: POST, install: A, address: WALLET, name: "frank", text: "  nice  call " }, 1_000);
  await comment(store, { id: POST, install: B, text: "how did you see that" }, 2_000);
  const { comments } = (await readComments(store, { post: POST })).body;
  assert.deepEqual(comments.map((c) => [c.text, c.name, c.address]), [["nice call", "frank", WALLET], ["how did you see that", null, null]]);
  assert.equal((await counts(store, { ids: [POST], install: B })).body.counts[POST].comments, 2);
  assert.equal((await comment(store, { id: POST, install: A, text: "   " })).status, 400);
});

test("a shared trade is posted only once the venue has it", async () => {
  const store = memoryStore();
  const input = { install: A, address: WALLET, name: "frank", owner: OWNER, kind: "bet", event: "77", note: "Arsenal at home" };
  const missing = await share(store, input, { verify: async () => null });
  assert.equal(missing.status, 404);
  const found = { id: "bet:x", kind: "bet", owner: OWNER, at: 5_000, amount: 50, side: "Arsenal FC", subject: "Arsenal FC vs. Dortmund", event: "77" };
  const posted = await share(store, input, { verify: async ({ owner, kind }) => (owner === OWNER && kind === "bet" ? found : null) });
  assert.equal(posted.status, 200);
  assert.deepEqual([posted.body.post.id, posted.body.post.owner, posted.body.post.note, posted.body.post.shared], ["desk:bet:x", WALLET, "Arsenal at home", true]);
  const [listed] = await sharedPosts(store);
  assert.equal(listed.who, undefined, "who posted it stays on the server");
  assert.equal((await share(store, { ...input, kind: "buy" }, { verify: async () => found })).status, 400);
});

test("shared trades join the feed and aren't held to four a wallet", () => {
  const now = 10 * 86_400 * 1000, at = now / 1000 - 60;
  const shared = Array.from({ length: 5 }, (_, i) => ({ id: `desk:${i}`, kind: "bet", owner: WALLET, shared: true, at: at - i }));
  assert.equal(compose({ shared, now }).length, 5);
  assert.notEqual(postKey("a"), postKey("b"));
});
