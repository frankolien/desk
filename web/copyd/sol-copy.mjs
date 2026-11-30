/// Solana auto-copy, the pure core (docs/solana-copy.md): the grant an owner signs, the firewall
/// every copy-wallet transaction passes before KMS is asked to sign it, and the planners that
/// turn a leader's moves into the copier's. No network and no keys here; the engine and the API
/// bring those.

import crypto from "node:crypto";

import { ed25519 } from "@noble/curves/ed25519";

import { base58, compactU16, fromBase58 } from "../api/_solana-tx.mjs";

export const PROGRAMS = {
  system: "11111111111111111111111111111111",
  computeBudget: "ComputeBudget111111111111111111111111111111",
  token: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  token2022: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  associated: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  perps: "PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu",
  metis: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
  rfq: "61DFfeTKM7trxYcPQCM78bJ794ddZprZpAwAnLiwTpYH",
  dflow: "DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH",
};
export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const WSOL = "So11111111111111111111111111111111111111112";

/// Jupiter Perps' instant trades, for an account that can pay: its oracle is updated in the same
/// transaction behind a signature check, and its keeper and its own signer co-sign.
export const PERPS_INSTANT = {
  oracle: "DoVEsk76QybCEHQGzkvYPWLQu9gzNoZZZt3TPiL597e",
  sigVerify: "Ed25519SigVerify111111111111111111111111111",
  keeper: "Ag28fGtwtpnqassHURUBsQ1WfiyaWWzDDNs4Q28qHRjv",
  signer: "perpSnt3NivMdD5DRFc7VmW6x7PuvQJGNyDTL74mEYx",
};

/// Programs whose instructions are opaque to the firewall and trusted as a whole: Jupiter's
/// perps program and oracle, and its swap routers. Anything they move happens inside their own rules.
const VENUES = new Set([PROGRAMS.perps, PERPS_INSTANT.oracle, PROGRAMS.metis, PROGRAMS.rfq, PROGRAMS.dflow]);
const SWAPS = new Set([PROGRAMS.metis, PROGRAMS.rfq, PROGRAMS.dflow]);
const ALLOWED = new Set([...VENUES, PERPS_INSTANT.sigVerify, PROGRAMS.system, PROGRAMS.computeBudget, PROGRAMS.token, PROGRAMS.token2022, PROGRAMS.associated]);

const isAddress = (value) => {
  try { return fromBase58(String(value ?? "")).length === 32; } catch { return false; }
};

// ---------- the grant ----------

export const CAPS = [
  ["maxPerPerp", "Max per perp (margin)", "AUSD"],
  ["maxLeverage", "Max leverage", "x"],
  ["maxPerTokenBuy", "Max per token buy", "AUSD"],
  ["maxDailySpend", "Max spent per day", "AUSD"],
  ["maxDailyLoss", "Max daily loss", "AUSD"],
];
/// The beta's hard ceilings: a grant asking for more is refused whatever it says.
/// Set for the hackathon (21 Nov 2026): small enough that a bug can't ruin anyone.
export const BETA = { budget: 100, custody: 1_000, maxPerPerp: 50, maxLeverage: 20, maxPerTokenBuy: 25, maxDailySpend: 100, maxDailyLoss: 100 };

const HEAD = ["Desk Solana Auto-Copy grant", "I let Desk's server trade this copy wallet within these limits, and pay out only to me."];
const yesNo = (value) => (value ? "yes" : "no");

/// The text the owner's Solana key signs (Ed25519 over its UTF-8 bytes), line for line, so the
/// server reads back exactly what was signed and a person sees every limit.
export function grantText({ owner, copyWallet, deviceKey, perps, tokens, caps, issuedAt }) {
  return [
    ...HEAD,
    `Owner: ${owner}`,
    `Copy wallet: ${copyWallet}`,
    `Device key: ${deviceKey}`,
    `Copy perps: ${yesNo(perps)}`,
    `Copy tokens: ${yesNo(tokens)}`,
    ...CAPS.map(([key, label, unit]) => `${label}: ${caps[key]}${unit === "x" ? "x" : ` ${unit}`}`),
    `Issued: ${new Date(issuedAt).toISOString()}`,
  ].join("\n");
}

export class GrantError extends Error {}

export function parseGrant(text) {
  const fail = (why = "The grant isn't one Desk wrote.") => { throw new GrantError(why); };
  const lines = String(text ?? "").split("\n");
  if (lines.length !== HEAD.length + 5 + CAPS.length + 1 || lines[0] !== HEAD[0] || lines[1] !== HEAD[1]) fail();
  const field = (line, label) => (line.startsWith(`${label}: `) ? line.slice(label.length + 2) : fail());
  const owner = field(lines[2], "Owner");
  const copyWallet = field(lines[3], "Copy wallet");
  const deviceKey = field(lines[4], "Device key");
  const flag = (line, label) => { const value = field(line, label); return value === "yes" ? true : value === "no" ? false : fail(); };
  const perps = flag(lines[5], "Copy perps");
  const tokens = flag(lines[6], "Copy tokens");
  const caps = {};
  CAPS.forEach(([key, label, unit], i) => {
    const raw = field(lines[7 + i], label);
    const number = unit === "x" ? raw.replace(/x$/, "") : raw.replace(new RegExp(` ${unit}$`), "");
    if (!/^\d+(\.\d+)?$/.test(number) || !(Number(number) > 0)) fail();
    caps[key] = Number(number);
  });
  const issuedAt = Date.parse(field(lines.at(-1), "Issued"));
  if (!isAddress(owner) || !isAddress(copyWallet) || owner === copyWallet || !Number.isFinite(issuedAt)) fail();
  if (!perps && !tokens) fail("A grant has to copy perps, tokens or both.");
  const grant = { owner, copyWallet, deviceKey, perps, tokens, caps, issuedAt };
  if (grantText(grant) !== text) fail();
  return grant;
}

const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");

/// The grant, if the owner's Solana key signed exactly this text and its caps are inside the beta.
export function verifyGrant({ text, signature }) {
  const grant = parseGrant(text);
  const key = crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI, fromBase58(grant.owner)]), format: "der", type: "spki" });
  let ok = false;
  try { ok = crypto.verify(null, Buffer.from(text, "utf8"), key, Buffer.from(String(signature ?? ""), "base64")); } catch { ok = false; }
  if (!ok) throw new GrantError("The grant wasn't signed by its owner.");
  for (const [cap] of CAPS) {
    if (grant.caps[cap] > BETA[cap]) throw new GrantError(`During the beta, ${cap} can be at most ${BETA[cap]}.`);
  }
  return grant;
}

// ---------- reading a transaction ----------

/// A message's accounts and instructions. Accounts loaded through lookup tables can't be named
/// without the chain, so an instruction's account index past the static keys reads as null.
export function readMessage(serialized) {
  const tx = Buffer.from(serialized);
  const [slots, slotBytes] = compactU16(tx, 0);
  const message = tx.subarray(slotBytes + 64 * slots);
  const versioned = (message[0] & 0x80) !== 0;
  let at = versioned ? 1 : 0;
  const required = message[at];
  at += 3;
  const [count, countBytes] = compactU16(message, at);
  at += countBytes;
  if (message.length < at + 32 * count + 32) throw new Error("transaction is cut short");
  const keys = [];
  for (let i = 0; i < count; i += 1) keys.push(base58(message.subarray(at + 32 * i, at + 32 * (i + 1))));
  at += 32 * count + 32;
  const [instructionCount, read] = compactU16(message, at);
  at += read;
  const instructions = [];
  for (let i = 0; i < instructionCount; i += 1) {
    const program = keys[message[at]];
    if (!program) throw new Error("transaction is malformed");
    at += 1;
    const [accountCount, accountBytes] = compactU16(message, at);
    at += accountBytes;
    const accounts = [...message.subarray(at, at + accountCount)].map((index) => keys[index] ?? null);
    at += accountCount;
    const [dataLength, dataBytes] = compactU16(message, at);
    at += dataBytes;
    const data = Buffer.from(message.subarray(at, at + dataLength));
    at += dataLength;
    if (at > message.length) throw new Error("transaction is cut short");
    instructions.push({ program, accounts, data });
  }
  return { message, signers: keys.slice(0, required), keys, instructions };
}

/// An owner's associated token account for a mint.
export function tokenAccount(owner, mint, tokenProgram = PROGRAMS.token) {
  const seeds = [fromBase58(owner), fromBase58(tokenProgram), fromBase58(mint)];
  for (let bump = 255; bump >= 0; bump -= 1) {
    const hash = crypto.createHash("sha256").update(Buffer.concat([...seeds, Buffer.from([bump]), fromBase58(PROGRAMS.associated), Buffer.from("ProgramDerivedAddress")])).digest();
    if (!onCurve(hash)) return base58(hash);
  }
  throw new Error("no token account");
}

const Point = ed25519.ExtendedPoint ?? ed25519.Point;
function onCurve(bytes) { try { Point.fromHex(bytes); return true; } catch { return false; } }

// ---------- the firewall ----------

export class FirewallError extends Error {}

/// Throws unless the transaction is one a copy wallet may sign. Who signs is one of three shapes:
/// the copy wallet alone, paying its own fee; a Jupiter Perps instant trade, the copy wallet paying
/// with Jupiter's keeper and signer beside it; or a gasless swap, where only Jupiter's swap routers
/// run and someone else pays the fee. Every program is Jupiter's or Solana's basic ones, and
/// nothing at the top level moves money anywhere but the copy wallet's own accounts or its owner's.
export function firewall(serialized, { copyWallet, owner }) {
  const refuse = (why) => { throw new FirewallError(why); };
  let read;
  try { read = readMessage(serialized); } catch { return refuse("The transaction can't be read."); }
  const programs = new Set(read.instructions.map((ix) => ix.program));
  const [payer, ...others] = read.signers;
  const alone = read.signers.length === 1 && payer === copyWallet;
  const instant = payer === copyWallet && others.length === 2 && others[0] === PERPS_INSTANT.keeper && others[1] === PERPS_INSTANT.signer && programs.has(PROGRAMS.perps);
  const gasless = read.signers.length === 2 && others[0] === copyWallet && payer !== owner && [...programs].some((p) => SWAPS.has(p)) && !programs.has(PROGRAMS.perps) && !programs.has(PROGRAMS.system);
  if (!alone && !instant && !gasless) refuse("Only the copy wallet may sign, beside Jupiter's own signers on a Jupiter trade.");
  const mine = new Set([copyWallet]);
  const ours = (account, mint, program) => account !== null && (account === tokenAccount(copyWallet, mint, program) || account === tokenAccount(owner, mint, program));
  for (const { program, accounts, data } of read.instructions) {
    if (!ALLOWED.has(program)) refuse(`A program Desk doesn't allow is in it: ${program}.`);
    if (program === PERPS_INSTANT.sigVerify) {
      if (accounts.length) refuse("A signature check that names accounts is in it.");
      continue;
    }
    if (VENUES.has(program) || program === PROGRAMS.computeBudget) continue;
    if (program === PROGRAMS.associated) {
      // Create and create-idempotent only: recover-nested moves tokens.
      if (data.length > 0 && data[0] > 1) refuse("An account-program instruction that moves tokens is in it.");
      continue;
    }
    if (program === PROGRAMS.system) {
      const tag = data.length >= 4 ? data.readUInt32LE(0) : -1;
      if (tag === 0 || tag === 3) continue; // create an account, paid by the copy wallet
      if (tag === 2) {
        const to = accounts[1];
        if (to === owner || to === tokenAccount(copyWallet, WSOL) || mine.has(to)) continue;
        refuse("SOL would go somewhere other than the copy wallet or its owner.");
      }
      refuse("A system instruction Desk doesn't allow is in it.");
    }
    // Token and Token-2022.
    const tag = data[0];
    if ([1, 16, 18, 17].includes(tag)) continue; // open an account, sync wrapped SOL
    if (tag === 12) {
      const [, mint, destination] = accounts;
      if (mint && ours(destination, mint, program)) continue;
      refuse("Tokens would go somewhere other than the copy wallet or its owner.");
    }
    if (tag === 3) {
      if (accounts[1] !== null && (accounts[1] === tokenAccount(owner, USDC) || accounts[1] === tokenAccount(copyWallet, USDC))) continue;
      refuse("Tokens would go somewhere other than the copy wallet or its owner.");
    }
    if (tag === 9) {
      const destination = accounts[1];
      if (destination === copyWallet || destination === owner) continue;
      refuse("A closed account's rent would go somewhere other than the copy wallet or its owner.");
    }
    refuse("A token instruction Desk doesn't allow is in it (approve, authority, burn or mint).");
  }
  return read;
}

// ---------- paying out ----------

/// The copy wallet's USDC back to its owner: the owner's USDC account made if missing (paid by
/// the copy wallet), then `usdcRaw` moved into it. With `lamports`, that much SOL goes too (on
/// turning off, what's left of the float). Only the owner can receive it; the firewall holds that.
export function payoutTransaction({ copyWallet, owner, usdcRaw = 0n, lamports = 0n, blockhash, compile }) {
  const instructions = [];
  if (BigInt(usdcRaw) > 0n) {
    const data = Buffer.alloc(10);
    data[0] = 12;
    data.writeBigUInt64LE(BigInt(usdcRaw), 1);
    data[9] = 6;
    instructions.push(
      {
        programId: PROGRAMS.associated, data: Buffer.from([1]),
        keys: [
          { pubkey: copyWallet, isSigner: true, isWritable: true },
          { pubkey: tokenAccount(owner, USDC), isSigner: false, isWritable: true },
          { pubkey: owner, isSigner: false, isWritable: false },
          { pubkey: USDC, isSigner: false, isWritable: false },
          { pubkey: PROGRAMS.system, isSigner: false, isWritable: false },
          { pubkey: PROGRAMS.token, isSigner: false, isWritable: false },
        ],
      },
      {
        programId: PROGRAMS.token, data,
        keys: [
          { pubkey: tokenAccount(copyWallet, USDC), isSigner: false, isWritable: true },
          { pubkey: USDC, isSigner: false, isWritable: false },
          { pubkey: tokenAccount(owner, USDC), isSigner: false, isWritable: true },
          { pubkey: copyWallet, isSigner: true, isWritable: false },
        ],
      },
    );
  }
  if (BigInt(lamports) > 0n) {
    const data = Buffer.alloc(12);
    data.writeUInt32LE(2, 0);
    data.writeBigUInt64LE(BigInt(lamports), 4);
    instructions.push({ programId: PROGRAMS.system, data, keys: [{ pubkey: copyWallet, isSigner: true, isWritable: true }, { pubkey: owner, isSigner: false, isWritable: true }] });
  }
  if (!instructions.length) throw new Error("nothing to pay out");
  return compile({ payer: copyWallet, blockhash, instructions });
}

// ---------- copying perps ----------

/// Jupiter's smallest position margin, in dollars.
export const MIN_MARGIN = 10;
const key = (position) => `${position.market}-${position.side}`;

/// The copier's moves for one change in a leader's perps.
///
/// `before` and `after` are the leader's positions ({ market, side, size, collateral }, dollars),
/// `held` the copier's own copies by "market-side" ({ size, collateral }), `shares` each copy's
/// size as a share of the leader's (set when it opened), `rules` the copier's chosen margin and
/// leverage, `caps` the grant's, `today` what's been spent and lost today.
export function planPerps({ before = [], after = [], held = {}, shares = {}, rules, caps, today = { spent: 0, lost: 0 } }) {
  const moves = [], skipped = [];
  const was = new Map(before.map((p) => [key(p), p]));
  const now = new Map(after.map((p) => [key(p), p]));
  let spent = today.spent;
  const stopped = today.lost >= caps.maxDailyLoss ? "Today's loss limit is reached." : null;

  for (const [id, position] of now) {
    const prior = was.get(id);
    const mine = held[id];
    if (!prior && !mine) {
      if (stopped) { skipped.push({ id, reason: stopped }); continue; }
      const leverage = Math.min(position.size / Math.max(position.collateral, 1e-9), caps.maxLeverage, rules.leverage ?? Infinity);
      const margin = Math.min(rules.perPerp, caps.maxPerPerp, caps.maxDailySpend - spent);
      if (margin < MIN_MARGIN) { skipped.push({ id, reason: spent > 0 ? "Today's spending limit is reached." : `Below Jupiter's ${MIN_MARGIN} AUSD minimum.` }); continue; }
      spent += margin;
      moves.push({ kind: "open", market: position.market, side: position.side, margin: round(margin), leverage: round(leverage, 1), size: round(margin * leverage), share: (margin * leverage) / position.size });
    } else if (prior && mine) {
      const change = position.size - prior.size;
      if (Math.abs(change) < prior.size * 0.005) continue;
      if (change > 0) {
        if (stopped) { skipped.push({ id, reason: stopped }); continue; }
        const leverage = mine.size / Math.max(mine.collateral, 1e-9);
        const want = (shares[id] ?? mine.size / prior.size) * change;
        const margin = Math.min(want / leverage, caps.maxPerPerp - mine.collateral, caps.maxDailySpend - spent);
        if (margin < 1) { skipped.push({ id, reason: "The copy is already at its limit." }); continue; }
        spent += margin;
        moves.push({ kind: "increase", market: position.market, side: position.side, margin: round(margin), size: round(margin * leverage) });
      } else {
        const fraction = -change / prior.size;
        if (fraction >= 0.95) moves.push({ kind: "close", market: position.market, side: position.side });
        else moves.push({ kind: "decrease", market: position.market, side: position.side, fraction: round(fraction, 4), size: round(mine.size * fraction) });
      }
    }
  }
  for (const [id, mine] of Object.entries(held)) {
    if (!now.has(id) && mine) {
      const [market, side] = id.split("-");
      moves.push({ kind: "close", market, side });
    }
  }
  return { moves, skipped, spent: round(spent) };
}

// ---------- copying tokens ----------

const NEVER_COPIED = new Set([USDC, WSOL, "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", "JuprjznTrTSp2UFa3ZBUFgwdAmtZCq4MQCwysN55USD"]);

/// The copier's move for one token trade of a leader's: a buy of the copier's fixed amount the
/// first time the leader buys a token, and on a sell, the same share of what the copy bought.
/// `event` is { kind: "buy" | "sell", mint, amount, before } in token units, `before` being the
/// leader's holding ahead of a sale; `held` is what the copy holds of that mint.
export function planToken({ event, held = 0, rules, caps, today = { spent: 0, lost: 0 } }) {
  if (NEVER_COPIED.has(event.mint)) return { skipped: "Dollars and SOL aren't copied." };
  if (event.kind === "buy") {
    if (held > 0) return { skipped: "Already holding a copy of this token." };
    if (today.lost >= caps.maxDailyLoss) return { skipped: "Today's loss limit is reached." };
    const spend = Math.min(rules.perBuy, caps.maxPerTokenBuy, caps.maxDailySpend - today.spent);
    if (spend < 1) return { skipped: "Today's spending limit is reached." };
    return { move: { kind: "buy", mint: event.mint, usd: round(spend) } };
  }
  if (event.kind === "sell") {
    if (!(held > 0)) return { skipped: "The copy holds none of this token." };
    const fraction = event.before > 0 ? Math.min(1, event.amount / event.before) : 1;
    if (fraction >= 0.95) return { move: { kind: "sell", mint: event.mint, amount: held, fraction: 1 } };
    return { move: { kind: "sell", mint: event.mint, amount: held * fraction, fraction: round(fraction, 4) } };
  }
  return { skipped: "Not a trade." };
}

function round(value, places = 2) {
  const scale = 10 ** places;
  return Math.round(value * scale) / scale;
}
