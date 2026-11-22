import assert from "node:assert/strict";
import { after, test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519";

import { compileTransaction } from "../api/_solana-tx.mjs";
import { deriveSolanaKey } from "../public/app/keys.js";

// The session module listens for activity on the page; there is no page here.
globalThis.document ??= { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} };
globalThis.window ??= { addEventListener() {}, removeEventListener() {} };
const { lock, unlockWithPRF } = await import("../public/app/session.js");
const { Refused, placeBet } = await import("../public/app/trading.js");

// What the browser asks Desk for when a bet is placed. A bet has to land inside two seconds
// of the button, so the number of requests after the tap is the thing these hold still.

const prf = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const me = deriveSolanaKey(prf).address;
const BET_PROGRAM = "3ZZuTbwC6aJbvteyVxXUS7gtFYdf7AuXeitx6VyvjvUp";
const built = (mark) => ({
  transaction: compileTransaction({
    payer: me, blockhash: "11111111111111111111111111111111",
    instructions: [{ programId: BET_PROGRAM, keys: [{ pubkey: me, isSigner: true, isWritable: true }], data: Uint8Array.from([mark]) }],
  }).toString("base64"),
  order: { id: `order-${mark}` },
});
const round = { id: "1401805", market: "7092085" };
const paying = { balance: { dollars: 30, fuelled: true, canFuel: true }, bets: [] };

/// Desk's API as the browser sees it: every request is recorded, in order.
function desk({ send = () => ({ status: 200, json: { signature: "sig" } }), overview = paying } = {}) {
  const asked = [];
  let builds = 0;
  globalThis.fetch = async (url, init = {}) => {
    const view = new URL(url, "https://trydesk.trade").searchParams.get("view");
    const body = init.body ? JSON.parse(init.body) : null;
    asked.push({ view, body });
    const answer = ({ status = 200, json }) => ({ ok: status < 400, status, json: async () => json });
    if (view === "bet-order") { builds += 1; return answer({ json: built(100 + builds) }); }
    if (view === "bet-send") return answer(send(body, asked.filter((a) => a.view === "bet-send").length));
    if (view === "bets") return answer({ json: overview });
    return answer({ status: 404, json: { error: "Not found.", reason: "missing" } });
  };
  return { asked, views: () => asked.map((a) => a.view) };
}

unlockWithPRF(prf);
after(() => lock());

test("with the bet built ahead and the money in place, the tap is one request: the signed bet", async () => {
  const world = desk();
  const prepared = { order: built(1), at: Date.now() };
  const order = await placeBet({ round, side: "up", usd: 5, price: 0.4, account: paying, prepared });
  assert.deepEqual(world.views(), ["bet-send"]);
  assert.equal(order.order.id, "order-1");
  const signed = Buffer.from(world.asked[0].body.transaction, "base64");
  assert.ok(ed25519.verify(signed.subarray(1, 65), signed.subarray(65), deriveSolanaKey(prf).publicKey), "it carries the account's signature");
});

test("with nothing built ahead it is two: build, then send, and still no balance read", async () => {
  const world = desk();
  await placeBet({ round, side: "down", usd: 5, price: 0.6, account: paying });
  assert.deepEqual(world.views(), ["bet-order", "bet-send"]);
  assert.deepEqual(world.asked[0].body, { owner: me, event: "1401805", market: "7092085", side: 1, usd: 5, price: 0.6 });
});

test("a bet built too long ago is built again rather than sent", async () => {
  const world = desk();
  await placeBet({ round, side: "up", usd: 5, price: 0.4, account: paying, prepared: { order: built(1), at: Date.now() - 31_000 } });
  assert.deepEqual(world.views(), ["bet-order", "bet-send"]);
});

test("a bet that was sent and refused is not sent again on its own", async () => {
  const world = desk({ send: () => ({ status: 502, json: { error: "Solana didn't take this. Nothing was spent.", reason: "rejected" } }) });
  await assert.rejects(placeBet({ round, side: "up", usd: 5, price: 0.4, account: paying, prepared: { order: built(1), at: Date.now() } }), /Solana didn't take this/);
  assert.deepEqual(world.views(), ["bet-send"]);
});

test("when the build says the account can't pay after all, the long way takes over with a fresh read", async () => {
  const world = desk();
  let builds = 0;
  globalThis.fetch = ((inner) => async (url, init) => {
    if (!String(url).includes("bet-order")) return inner(url, init);
    builds += 1;
    if (builds > 1) return inner(url, init);
    await inner(url, init);
    return { ok: false, status: 402, json: async () => ({ error: "There isn't enough in your predictions balance for this.", reason: "funds" }) };
  })(globalThis.fetch);
  await placeBet({ round, side: "up", usd: 5, price: 0.4, account: paying });
  assert.deepEqual(world.views(), ["bet-order", "bets", "bet-order", "bet-send"]);
});

test("a send whose outcome isn't known is never sent again: it may have landed", async () => {
  const world = desk({ send: () => ({ status: 504, json: { error: "This is taking longer than usual. Check your bets before trying again.", reason: "unknown" } }) });
  await assert.rejects(placeBet({ round, side: "up", usd: 5, price: 0.4, account: paying, prepared: { order: built(1), at: Date.now() } }), /Check your bets/);
  assert.deepEqual(world.views(), ["bet-send"]);
});

test("a refusal about the round itself, or one with no reason given, is final", async () => {
  for (const reason of ["closing", "decided", "moved", "closed", null]) {
    const world = desk();
    globalThis.fetch = ((inner) => async (url, init) => (String(url).includes("bet-order") ? { ok: false, status: 409, json: async () => ({ error: "No bet was placed.", reason }) } : inner(url, init)))(globalThis.fetch);
    await assert.rejects(placeBet({ round, side: "up", usd: 5, price: 0.4, account: paying }), /No bet was placed/);
    assert.ok(!world.views().includes("bet-send"), `${reason}: nothing was sent`);
  }
});

test("without a recent read of the account, the balance is read before anything is built", async () => {
  const world = desk();
  const said = [];
  await placeBet({ round, side: "up", usd: 5, price: 0.4, progress: (text) => said.push(text) });
  assert.deepEqual(world.views(), ["bets", "bet-order", "bet-send"]);
  assert.deepEqual(said, [], "nothing to wait for, so nothing is said");
});
