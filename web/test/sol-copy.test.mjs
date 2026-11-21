import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";

import { BETA, FirewallError, GrantError, PROGRAMS, USDC, WSOL, firewall, grantText, parseGrant, planPerps, planToken, tokenAccount, verifyGrant } from "../copyd/sol-copy.mjs";
import { base58, compileTransaction } from "../api/_solana-tx.mjs";

const keypair = () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  return { address: base58(publicKey.export({ type: "spki", format: "der" }).subarray(-32)), sign: (bytes) => crypto.sign(null, bytes, privateKey) };
};
const owner = keypair();
const copy = keypair();
const stranger = keypair();
const BLOCKHASH = base58(Buffer.alloc(32, 7));
const MINT = base58(Buffer.alloc(32, 9));

const caps = { maxPerPerp: 20, maxLeverage: 10, maxPerTokenBuy: 10, maxDailySpend: 100, maxDailyLoss: 50 };
const grant = { owner: owner.address, copyWallet: copy.address, deviceKey: "BAx", perps: true, tokens: true, caps, issuedAt: Date.parse("2026-11-21T12:00:00Z") };

test("a grant is read back exactly as written, and only the owner's signature counts", () => {
  const text = grantText(grant);
  assert.match(text, /^Desk Solana Auto-Copy grant\n/);
  assert.match(text, /Max leverage: 10x/);
  assert.deepEqual(parseGrant(text), grant);
  const signature = owner.sign(Buffer.from(text)).toString("base64");
  assert.equal(verifyGrant({ text, signature }).copyWallet, copy.address);
  assert.throws(() => verifyGrant({ text, signature: stranger.sign(Buffer.from(text)).toString("base64") }), GrantError);
  assert.throws(() => verifyGrant({ text: text.replace("10x", "11x"), signature }), GrantError);
  assert.throws(() => parseGrant(text + "\nextra"), GrantError);
  const greedy = grantText({ ...grant, caps: { ...caps, maxLeverage: BETA.maxLeverage + 1 } });
  assert.throws(() => verifyGrant({ text: greedy, signature: owner.sign(Buffer.from(greedy)).toString("base64") }), /beta/);
  assert.throws(() => parseGrant(grantText({ ...grant, perps: false, tokens: false })), /perps, tokens or both/);
});

const tx = (instructions, payer = copy.address) => compileTransaction({ payer, blockhash: BLOCKHASH, instructions });
const ix = (programId, keys, data) => ({ programId, keys: keys.map(([pubkey, isSigner = false, isWritable = true]) => ({ pubkey, isSigner, isWritable })), data: Buffer.from(data) });
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const systemTransfer = (to) => ix(PROGRAMS.system, [[copy.address, true], [to]], Buffer.concat([u32(2), Buffer.alloc(8)]));
const transferChecked = (destination, mint = USDC) => ix(PROGRAMS.token, [[tokenAccount(copy.address, mint)], [mint, false, false], [destination], [copy.address, true]], [12, ...Buffer.alloc(9)]);
const walls = { copyWallet: copy.address, owner: owner.address };

test("the firewall lets Jupiter trades and payouts to the owner through", () => {
  assert.ok(firewall(tx([ix(PROGRAMS.computeBudget, [], [2, 0, 0, 0, 0]), ix(PROGRAMS.perps, [[copy.address, true], [stranger.address]], [1, 2, 3])]), walls));
  assert.ok(firewall(tx([ix(PROGRAMS.associated, [[copy.address, true], [tokenAccount(owner.address, USDC)], [owner.address, false, false]], [1]), transferChecked(tokenAccount(owner.address, USDC))]), walls));
  assert.ok(firewall(tx([systemTransfer(owner.address)]), walls));
  assert.ok(firewall(tx([systemTransfer(tokenAccount(copy.address, WSOL)), ix(PROGRAMS.token, [[tokenAccount(copy.address, WSOL)]], [17])]), walls));
  assert.ok(firewall(tx([ix(PROGRAMS.metis, [[copy.address, true]], [9]), ix(PROGRAMS.token, [[tokenAccount(copy.address, WSOL)], [copy.address], [copy.address, true]], [9])]), walls));
});

test("the firewall refuses anything that could move the copy wallet's money elsewhere", () => {
  const refused = (transaction, why) => assert.throws(() => firewall(transaction, walls), (error) => error instanceof FirewallError && why.test(error.message));
  refused(tx([systemTransfer(stranger.address)]), /SOL would go/);
  refused(tx([transferChecked(tokenAccount(stranger.address, USDC))]), /Tokens would go/);
  refused(tx([transferChecked(tokenAccount(stranger.address, MINT), MINT)]), /Tokens would go/);
  refused(tx([ix(PROGRAMS.token, [[tokenAccount(copy.address, USDC)], [tokenAccount(stranger.address, USDC)], [copy.address, true]], [3, ...Buffer.alloc(8)])]), /Tokens would go/);
  refused(tx([ix(PROGRAMS.token, [[tokenAccount(copy.address, USDC)], [stranger.address, false, false], [copy.address, true]], [4, ...Buffer.alloc(8)])]), /approve/);
  refused(tx([ix(PROGRAMS.token, [[tokenAccount(copy.address, USDC)], [copy.address, true]], [6, 2, 1, ...fromKey(stranger.address)])]), /authority/);
  refused(tx([ix(PROGRAMS.token, [[tokenAccount(copy.address, USDC)], [stranger.address], [copy.address, true]], [9])]), /rent would go/);
  refused(tx([ix(PROGRAMS.system, [[copy.address, true]], Buffer.concat([u32(1), Buffer.alloc(32)]))]), /system instruction/);
  refused(tx([ix(PROGRAMS.associated, [[copy.address, true]], [2])]), /moves tokens/);
  refused(tx([ix(stranger.address, [[copy.address, true]], [0])]), /program Desk doesn't allow/);
  refused(tx([ix(PROGRAMS.perps, [[copy.address, true]], [0])], stranger.address), /Only the copy wallet/);
  refused(tx([ix(PROGRAMS.perps, [[copy.address, true], [stranger.address, true]], [0])]), /Only the copy wallet/);
  refused(Buffer.from([1, 2, 3]), /can't be read/);
});
const fromKey = (address) => Buffer.from(crypto.createHash("sha256").update(address).digest());

const rules = { perPerp: 20, leverage: 50, perBuy: 5 };

test("a leader's new perp opens a copy at the copier's margin, clamped to the grant", () => {
  const { moves, spent } = planPerps({ after: [{ market: "SOL", side: "short", size: 5_000, collateral: 100 }], rules, caps });
  assert.deepEqual(moves, [{ kind: "open", market: "SOL", side: "short", margin: 20, leverage: 10, size: 200, share: 0.04 }]);
  assert.equal(spent, 20);
  const small = planPerps({ after: [{ market: "SOL", side: "short", size: 5_000, collateral: 100 }], rules: { ...rules, perPerp: 5 }, caps });
  assert.equal(small.moves.length, 0);
  assert.match(small.skipped[0].reason, /minimum/);
});

test("adds, trims and closes follow the leader in proportion, within the caps", () => {
  const before = [{ market: "BTC", side: "long", size: 1_000, collateral: 100 }, { market: "ETH", side: "long", size: 500, collateral: 50 }];
  const held = { "BTC-long": { size: 100, collateral: 10 }, "ETH-long": { size: 100, collateral: 10 } };
  const shares = { "BTC-long": 0.1, "ETH-long": 0.2 };
  const added = planPerps({ before, after: [{ ...before[0], size: 1_500 }, before[1]], held, shares, rules, caps });
  assert.deepEqual(added.moves, [{ kind: "increase", market: "BTC", side: "long", margin: 5, size: 50 }]);
  const capped = planPerps({ before, after: [{ ...before[0], size: 9_000 }, before[1]], held, shares, rules, caps });
  assert.equal(capped.moves[0].margin, 10);
  const trimmed = planPerps({ before, after: [{ ...before[0], size: 750 }], held, shares, rules, caps });
  assert.deepEqual(trimmed.moves, [{ kind: "decrease", market: "BTC", side: "long", fraction: 0.25, size: 25 }, { kind: "close", market: "ETH", side: "long" }]);
  const flipped = planPerps({ before, after: [{ market: "BTC", side: "short", size: 1_000, collateral: 100 }], held, shares, rules, caps });
  assert.deepEqual(flipped.moves.map((m) => `${m.kind} ${m.market}-${m.side}`), ["open BTC-short", "close BTC-long", "close ETH-long"]);
  const quiet = planPerps({ before, after: [{ ...before[0], size: 1_001 }, before[1]], held, shares, rules, caps });
  assert.equal(quiet.moves.length, 0);
});

test("daily limits stop new copies but never stop a close", () => {
  const before = [{ market: "BTC", side: "long", size: 1_000, collateral: 100 }];
  const held = { "BTC-long": { size: 100, collateral: 10 } };
  const lost = planPerps({ before, after: [{ market: "SOL", side: "long", size: 1_000, collateral: 100 }], held, rules, caps, today: { spent: 0, lost: 50 } });
  assert.deepEqual(lost.moves, [{ kind: "close", market: "BTC", side: "long" }]);
  assert.match(lost.skipped[0].reason, /loss limit/);
  const spentOut = planPerps({ after: [{ market: "SOL", side: "long", size: 1_000, collateral: 100 }], rules, caps, today: { spent: 95, lost: 0 } });
  assert.match(spentOut.skipped[0].reason, /spending limit/);
});

test("token copies buy a fixed amount once and sell the leader's share of it", () => {
  assert.deepEqual(planToken({ event: { kind: "buy", mint: MINT }, rules, caps }), { move: { kind: "buy", mint: MINT, usd: 5 } });
  assert.match(planToken({ event: { kind: "buy", mint: MINT }, held: 10, rules, caps }).skipped, /Already/);
  assert.match(planToken({ event: { kind: "buy", mint: USDC }, rules, caps }).skipped, /aren't copied/);
  assert.match(planToken({ event: { kind: "buy", mint: MINT }, rules, caps, today: { spent: 100, lost: 0 } }).skipped, /spending limit/);
  assert.deepEqual(planToken({ event: { kind: "sell", mint: MINT, amount: 300, before: 1_000 }, held: 50, rules, caps }), { move: { kind: "sell", mint: MINT, amount: 15, fraction: 0.3 } });
  assert.deepEqual(planToken({ event: { kind: "sell", mint: MINT, amount: 990, before: 1_000 }, held: 50, rules, caps }).move.fraction, 1);
  assert.match(planToken({ event: { kind: "sell", mint: MINT, amount: 1, before: 2 }, rules, caps }).skipped, /holds none/);
});
