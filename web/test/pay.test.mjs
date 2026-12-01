import assert from "node:assert/strict";
import { test } from "node:test";

import { JUPUSD, USDC } from "../api/_jupiter.mjs";
import { PAY_TO, RELAY_DEPOSIT, paySend, payOut, transferTransaction } from "../api/_pay.mjs";
import { PROGRAMS, tokenAccount } from "../copyd/sol-copy.mjs";
import { compileTransaction, fromBase58, inspectTransaction } from "../api/_solana-tx.mjs";

const OWNER = "F8uV78sNWXBSWxJwcbp68nscHZfAP3mBN3HzMLXJk7Re";
const FRIEND = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const EVM = "0x50b240678777451befd67b7e8c3b4366482ba8f9";
const REQUEST = "0x" + "17".repeat(32);
const BLOCKHASH = "T95trSdTNWVuvww3v6iK9MdgnJm7qPYEGnb8zGbP7Y9";

function world({ sol = 0.03, usdc = 0, jupusd = 0, relay = null, quoteOut = "9896000" } = {}) {
  const asked = [];
  const fetchImpl = async (url, init = {}) => {
    const path = String(url).replace("https://api.jup.ag", "");
    asked.push({ path, body: init.body ? JSON.parse(init.body) : null });
    const answer = (json, status = 200) => ({ ok: status < 400, status, json: async () => json });
    if (path.startsWith("/ultra/v1/holdings/")) {
      const account = (amount) => (amount ? [{ uiAmount: amount, amount: String(Math.round(amount * 1e6)) }] : []);
      return answer({ uiAmount: sol, tokens: { [USDC]: account(usdc), [JUPUSD]: account(jupusd) } });
    }
    if (path.startsWith("/ultra/v1/order?")) return answer({ transaction: "AQ==", requestId: "swap-1", outAmount: quoteOut });
    if (path === "https://api.relay.link/quote") return relay ? answer(relay) : answer({}, 500);
    return answer({}, 404);
  };
  return { fetchImpl, asked };
}
const rpc = (opened = true) => async (method) => {
  if (method === "getLatestBlockhash") return { value: { blockhash: BLOCKHASH } };
  if (method === "getAccountInfo") return { value: opened ? { data: [] } : null };
  return "5ig";
};
const deposit = (over = {}) => ({
  programId: RELAY_DEPOSIT, data: "0b9c60da27a3b413c0c62d0000000000",
  keys: [{ pubkey: OWNER, isSigner: true, isWritable: true }, { pubkey: USDC, isSigner: false, isWritable: false }], ...over,
});
const relayed = ({ instructions = [deposit()], arrives = "9.95", recipient = EVM } = {}) =>
  ({ steps: [{ id: "deposit", requestId: REQUEST, items: [{ data: { instructions } }] }], details: { recipient, currencyOut: { amountFormatted: arrives } } });

test("to a Solana address, a send is a plain USDC transfer the owner signs", async () => {
  const out = await payOut({ fetchImpl: world({ usdc: 25 }).fetchImpl, rpc: rpc(), owner: OWNER, to: FRIEND, chainId: 792703809, amount: 10 });
  assert.deepEqual([out.status, out.body.step, out.body.sends, out.body.to], [200, "transfer", 10, FRIEND]);
  const seen = inspectTransaction(Buffer.from(out.body.transaction, "base64"));
  assert.deepEqual(seen.signers, [OWNER]);
  assert.deepEqual(seen.programs.sort(), [PROGRAMS.associated, PROGRAMS.token].sort());
  assert.equal(out.body.account, tokenAccount(FRIEND, USDC), "paid to the recipient's own USDC account");
});

test("to an EVM chain, a send is Relay's single deposit, paying the address asked for", async () => {
  const w = world({ usdc: 25, relay: relayed() });
  const out = await payOut({ fetchImpl: w.fetchImpl, rpc: rpc(), owner: OWNER, to: EVM, chainId: 8453, amount: 10 });
  assert.deepEqual([out.status, out.body.step, out.body.id, out.body.arrives], [200, "relay", REQUEST, 9.95]);
  const asked = w.asked.find((a) => a.path === "https://api.relay.link/quote").body;
  assert.deepEqual([asked.originCurrency, asked.destinationChainId, asked.destinationCurrency, asked.recipient, asked.amount], [USDC, 8453, PAY_TO[8453], EVM, "10000000"]);
  assert.deepEqual(inspectTransaction(Buffer.from(out.body.transaction, "base64")).programs, [RELAY_DEPOSIT]);
});

test("a send is refused when it isn't exactly what was asked", async () => {
  const reason = async (over, ask = {}) => (await payOut({ fetchImpl: world(over).fetchImpl, rpc: rpc(), owner: OWNER, to: EVM, chainId: 8453, amount: 10, ...ask })).body.reason;
  assert.equal(await reason({ usdc: 5 }), "funds");
  assert.equal(await reason({ usdc: 25 }, { amount: 0.5 }), "invalid");
  assert.equal(await reason({ usdc: 25 }, { chainId: 999 }), "invalid");
  assert.equal(await reason({ usdc: 25 }, { to: OWNER, chainId: 792703809 }), "invalid", "not to itself");
  assert.equal(await reason({ usdc: 25, sol: 0 }), "fuel");
  assert.equal(await reason({ usdc: 25, relay: relayed({ recipient: "0x" + "2".repeat(40) }) }), "unavailable", "Relay paying someone else");
  assert.equal(await reason({ usdc: 25, relay: relayed({ arrives: "9.5" }) }), "unavailable", "more than 3% lost");
  assert.equal(await reason({ usdc: 25, relay: relayed({ instructions: [deposit(), deposit()] }) }), "unavailable");
  assert.equal(await reason({ usdc: 25, relay: relayed({ instructions: [deposit({ keys: [{ pubkey: FRIEND, isSigner: true, isWritable: true }] })] }) }), "unavailable");
  // A Solana recipient with no USDC account yet costs rent the balance must have.
  const thin = await payOut({ fetchImpl: world({ usdc: 25, sol: 0.001 }).fetchImpl, rpc: rpc(false), owner: OWNER, to: FRIEND, chainId: 792703809, amount: 10 });
  assert.equal(thin.body.reason, "fuel");
});

test("winnings are swapped to USDC first, as a step of their own", async () => {
  const w = world({ usdc: 2, jupusd: 9.9 });
  const out = await payOut({ fetchImpl: w.fetchImpl, rpc: rpc(), owner: OWNER, to: FRIEND, chainId: 792703809, amount: 10 });
  assert.deepEqual([out.status, out.body.step, out.body.request], [200, "swap", "swap-1"]);
  assert.ok(!w.asked.some((a) => a.path === "https://api.relay.link/quote"));
});

test("only a signed transfer or Relay deposit is sent on", async () => {
  const sent = [];
  const send = async (method, params) => { sent.push(params[0]); return "5ig"; };
  const transfer = transferTransaction({ owner: OWNER, to: FRIEND, raw: 10_000_000n, blockhash: BLOCKHASH }).toString("base64");
  assert.equal((await paySend({ rpc: send, transaction: transfer })).status, 200);
  const relay = compileTransaction({ payer: OWNER, blockhash: BLOCKHASH, instructions: [{ ...deposit(), data: Buffer.from("00", "hex") }] }).toString("base64");
  assert.equal((await paySend({ rpc: send, transaction: relay })).status, 200);
  const other = compileTransaction({ payer: OWNER, blockhash: BLOCKHASH, instructions: [{ programId: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4", data: Buffer.from("00", "hex"), keys: [{ pubkey: OWNER, isSigner: true, isWritable: true }] }] }).toString("base64");
  assert.equal((await paySend({ rpc: send, transaction: other })).status, 400);
  assert.equal(sent.length, 2);
  assert.ok(fromBase58(FRIEND));
});
