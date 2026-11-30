/// /api/copy/sol-*: Solana Auto-Copy (docs/solana-copy.md), served by the same copy handler.
///
/// sol-prepare  the owner's Solana key signs a short request; Desk makes the copy wallet's KMS key
///              and answers with its address. Owners on SOLANA_COPY_OWNERS only.
/// sol-funding  the funding transfer to sign: USDC from the owner's account to the copy wallet's.
/// sol-enable   the one Face ID's two signatures: the grant (limits, device key) and the funding
///              transfer. Both are checked byte for byte, the beta caps are held, the transfer is
///              sent, and the copier is stored, in shadow until live copying is allowed.
/// Everything after is signed by the phone's device key: sol-state, sol-rules, sol-pause,
/// sol-resume, sol-withdraw, sol-disable. The engine (copyd) acts on what they store.

import crypto from "node:crypto";

import { BETA, GrantError, PROGRAMS, USDC, readMessage, tokenAccount, verifyGrant } from "../copyd/sol-copy.mjs";
import { createSolanaKey, retireKey } from "../copyd/kms.mjs";
import { base58, compileTransaction, fromBase58 } from "./_solana-tx.mjs";
import { deviceCanonical, deviceKeyObject, verifyDevice } from "./_copy.mjs";

const PENDING_FRESH_MS = 20 * 60_000;
const PREPARE_SKEW_MS = 5 * 60_000;
const GRANT_SKEW_MS = 10 * 60_000;
const REQUEST_WINDOW_MS = 60_000;
const NONCE_TTL_S = 120;
const PREPARES_PER_HOUR = 6;
const MAX_LEADERS = 10;
export const SOLANA_CHAIN = "solana";

/// Redis keys, shared with the engine.
export const SC = {
  copier: (owner) => `scopy:copier:${owner}`,
  copiers: "scopy:copiers",
  followers: (leader) => `scopy:followers:${leader}`,
  leaders: "scopy:leaders",
  dirty: "scopy:dirty",
  pause: (owner) => `scopy:pause:${owner}`,
  halt: "scopy:halt",
  custody: "scopy:custody",
  pending: (owner) => `scopy:pending:${owner}`,
  generation: (owner) => `scopy:generation:${owner}`,
  prepares: (owner, hour) => `scopy:prepares:${owner}:${hour}`,
  nonce: (owner, nonce) => `scopy:nonce:${owner}:${nonce}`,
  log: (owner) => `scopy:log:${owner}`,
  open: (owner) => `scopy:open:${owner}`,
  balance: (owner) => `scopy:balance:${owner}`,
  heartbeat: "scopy:heartbeat",
  base: (leader) => `scopy:base:${leader}`,
  seen: (leader) => `scopy:seen:${leader}`,
  held: (owner) => `scopy:held:${owner}`,
  today: (owner, day) => `scopy:today:${owner}:${day}`,
  retire: "scopy:retire",
};

/// Copy wallets that were turned off and paid out, their keys disabled and scheduled for deletion.
/// Only the API's role may retire a key, so the engine queues them and copyd's sweep calls here.
export async function retireSolKeys({ store, kms, kmsCommands }) {
  let retired = 0;
  for (const owner of await store.smembers(SC.retire)) {
    const copier = parse(await store.get(SC.copier(owner)));
    if (!copier || copier.stage !== "off" || copier.keyRetiredAt) { await store.srem(SC.retire, owner); continue; }
    if (!kms) continue;
    try {
      await retireKey({ client: kms, keyId: copier.keyId, commands: kmsCommands });
      await store.set(SC.copier(owner), JSON.stringify({ ...copier, keyRetiredAt: Date.now() }));
      await store.srem(SC.retire, owner);
      retired += 1;
    } catch { /* tried again on the next sweep */ }
  }
  return retired;
}

export class SolCopyRefusal extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const refuse = (status, message) => { throw new SolCopyRefusal(status, message); };

const isAddress = (value) => {
  try { return fromBase58(String(value ?? "")).length === 32; } catch { return false; }
};
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");
const signedBy = (address, message, signatureB64) => {
  try {
    const key = crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI, fromBase58(address)]), format: "der", type: "spki" });
    return crypto.verify(null, Buffer.from(message), key, Buffer.from(String(signatureB64 ?? ""), "base64"));
  } catch { return false; }
};
const parse = (text) => { try { return text ? JSON.parse(text) : null; } catch { return null; } };

/// What the owner's Solana key signs to ask for a copy wallet.
export function prepareText({ owner, issuedAt }) {
  return ["Desk Solana Auto-Copy: make a copy wallet", `Owner: ${owner}`, `Issued: ${new Date(issuedAt).toISOString()}`].join("\n");
}

/// The default rules a new copier starts with: shadow, nobody followed, the smaller of Desk's
/// defaults and the grant.
export function defaultRules(caps) {
  return { mode: "shadow", perPerp: Math.min(20, caps.maxPerPerp), leverage: Math.min(10, caps.maxLeverage), perBuy: Math.min(5, caps.maxPerTokenBuy), leaders: {} };
}

/// What the app may see: never the KMS key id or the grant's signature.
export function publicSolView(copier, { pausedBy = null, halted = false } = {}) {
  if (!copier) return null;
  return {
    owner: copier.owner, copyWallet: copier.copyWallet, stage: copier.stage, caps: copier.caps,
    perps: copier.perps, tokens: copier.tokens, budget: copier.budget, rules: copier.rules,
    paused: Boolean(copier.paused) || Boolean(pausedBy) || halted,
    pausedBy: halted ? "desk" : pausedBy ?? (copier.paused ? "you" : null),
    withdraw: copier.withdraw ?? null, enabledAt: copier.enabledAt,
  };
}

/// The funding transfer, built by Desk: the copy wallet's USDC account opened if it isn't (paid
/// by the owner, about 0.002 SOL of rent), then `amount` USDC moved into it. The owner pays the
/// network fee from the SOL their predictions side already holds.
export function fundingTransaction({ owner, copyWallet, amount, blockhash }) {
  const micro = BigInt(Math.round(amount * 1_000_000));
  const data = Buffer.alloc(10);
  data[0] = 12;
  data.writeBigUInt64LE(micro, 1);
  data[9] = 6;
  return compileTransaction({
    payer: owner, blockhash,
    instructions: [
      {
        programId: PROGRAMS.associated, data: Buffer.from([1]),
        keys: [
          { pubkey: owner, isSigner: true, isWritable: true },
          { pubkey: tokenAccount(copyWallet, USDC), isSigner: false, isWritable: true },
          { pubkey: copyWallet, isSigner: false, isWritable: false },
          { pubkey: USDC, isSigner: false, isWritable: false },
          { pubkey: PROGRAMS.system, isSigner: false, isWritable: false },
          { pubkey: PROGRAMS.token, isSigner: false, isWritable: false },
        ],
      },
      {
        programId: PROGRAMS.token, data,
        keys: [
          { pubkey: tokenAccount(owner, USDC), isSigner: false, isWritable: true },
          { pubkey: USDC, isSigner: false, isWritable: false },
          { pubkey: tokenAccount(copyWallet, USDC), isSigner: false, isWritable: true },
          { pubkey: owner, isSigner: true, isWritable: false },
        ],
      },
    ],
  });
}

/// A signed funding transfer is accepted only if it is exactly Desk's two instructions for this
/// owner, copy wallet and amount, and the owner's signature on it is good. Its blockhash is the
/// only part the phone chose.
export function checkFunding(signedBase64, { owner, copyWallet, amount }) {
  let signed;
  try { signed = Buffer.from(String(signedBase64 ?? ""), "base64"); } catch { refuse(400, "The funding transfer can't be read."); }
  let read;
  try { read = readMessage(signed); } catch { refuse(400, "The funding transfer can't be read."); }
  // Rebuild Desk's transaction around the phone's blockhash and compare the messages whole.
  // Desk's is a legacy message with fewer than 128 accounts: header, a one-byte count, the keys.
  const theirs = read.message;
  if (theirs[0] & 0x80 || read.keys.length >= 128) refuse(400, "The funding transfer isn't the one Desk built.");
  const hashAt = 4 + 32 * read.keys.length;
  const hash = base58(theirs.subarray(hashAt, hashAt + 32));
  const expected = fundingTransaction({ owner, copyWallet, amount, blockhash: hash });
  const ours = readMessage(expected).message;
  if (!ours.equals(theirs)) refuse(400, "The funding transfer isn't the one Desk built.");
  if (read.signers.length !== 1 || read.signers[0] !== owner) refuse(400, "The funding transfer isn't signed by its owner.");
  if (!signedBy(owner, theirs, signed.subarray(1, 65).toString("base64"))) refuse(403, "The funding transfer's signature isn't the owner's.");
  return signed;
}

/// The total Desk holds across every copy wallet, moved by `delta` dollars only if it stays
/// within the beta's ceiling. Compare-and-swap, so two enables can't both slip under it.
export async function moveCustody(store, delta, ceiling = BETA.custody) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const current = await store.get(SC.custody);
    const total = Number(current ?? 0);
    const next = Math.round((total + delta) * 100) / 100;
    if (next > ceiling) return false;
    const swapped = current === null ? await store.set(SC.custody, String(Math.max(0, next)), { nx: true }) : await store.swap(SC.custody, current, String(Math.max(0, next)));
    if (swapped) return true;
  }
  refuse(503, "Desk is busy. Try again.");
}

/// deps: store, kms, solanaRpc(method, params), solCopyOwners (a Set of owner addresses),
/// solCopyLive (whether live mode may be chosen), kmsCommands (tests).
export async function handleSolCopy({ action, req, deps, text, now, header }) {
  const { store } = deps;
  const body = () => parse(text) ?? (typeof req.body === "object" && req.body ? req.body : {});
  if (action !== "sol-access" && (!deps.kms || !deps.solanaRpc)) refuse(503, "Solana Auto-Copy isn't switched on yet.");
  // Whether to show Auto-Copy at all: only invited owners see it. Says nothing else.
  if (action === "sol-access") {
    const owner = String(body().owner ?? "");
    return { invited: isAddress(owner) && Boolean(deps.solCopyOwners?.has(owner)), on: Boolean(isAddress(owner) && (await current(store, owner))) };
  }
  if (action === "sol-prepare") return prepare({ store, deps, now, body: body() });
  if (action === "sol-funding") return funding({ store, deps, now, body: body() });
  if (action === "sol-enable") return enable({ store, deps, now, body: body() });
  if (action === "sol-fund") return addFunds({ store, deps, body: body() });
  const signed = Object.keys(SIGNED);
  if (!signed.includes(action)) refuse(404, "No such Auto-Copy action.");
  if (text === null) refuse(415, "Send the body as text/plain, exactly as it was signed.");
  const copier = await authenticate({ store, header, now, action, text });
  return SIGNED[action]({ store, deps, now, copier, body: parse(text) ?? {} });
}

function invited(deps, owner) {
  if (!isAddress(owner)) refuse(400, "That isn't a Solana address.");
  if (!deps.solCopyOwners?.has(owner)) refuse(403, "Solana Auto-Copy is invite-only for now.");
}

async function current(store, owner) {
  const copier = parse(await store.get(SC.copier(owner)));
  return copier && copier.stage !== "off" ? copier : null;
}

async function prepare({ store, deps, now, body }) {
  const owner = String(body.owner ?? "");
  invited(deps, owner);
  const issuedAt = Number(body.issuedAt);
  if (!Number.isFinite(issuedAt) || Math.abs(now() - issuedAt) > PREPARE_SKEW_MS) refuse(400, "This request's clock is off. Try again.");
  if (!signedBy(owner, prepareText({ owner, issuedAt }), body.signature)) refuse(401, "The request isn't signed by this Solana account.");
  if (await current(store, owner)) refuse(409, "Solana Auto-Copy is already on for this account.");
  const hour = Math.floor(now() / 3_600_000);
  const tries = await store.incr(SC.prepares(owner, hour));
  if (tries === 1) await store.expire(SC.prepares(owner, hour), 3_700);
  if (tries > PREPARES_PER_HOUR) refuse(429, "Too many tries for this account. Try again in an hour.");

  const pending = parse(await store.get(SC.pending(owner)));
  if (pending && now() - pending.createdAt < PENDING_FRESH_MS) {
    return { copyWallet: pending.copyWallet, beta: BETA, expiresAt: pending.createdAt + PENDING_FRESH_MS };
  }
  if (pending) await retireKey({ client: deps.kms, keyId: pending.keyId, commands: deps.kmsCommands }).catch(() => {});
  let signer;
  for (let attempt = 0; ; attempt += 1) {
    const generation = await store.incr(SC.generation(owner));
    try { signer = await createSolanaKey({ client: deps.kms, owner, generation, commands: deps.kmsCommands }); break; }
    catch (error) { if (!/AlreadyExists|already exists/i.test(`${error?.name} ${error?.message}`) || attempt >= 20) throw error; }
  }
  const copyWallet = base58(signer.publicKey);
  const createdAt = now();
  await store.set(SC.pending(owner), JSON.stringify({ keyId: signer.keyId, copyWallet, createdAt }), { ex: 24 * 3600 });
  return { copyWallet, beta: BETA, expiresAt: createdAt + PENDING_FRESH_MS };
}

function budgetOf(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 1 || Math.round(amount * 100) !== amount * 100) refuse(400, "The budget must be a dollar amount of at least 1.");
  if (amount > BETA.budget) refuse(403, `During the beta a copy wallet holds at most ${BETA.budget} AUSD.`);
  return amount;
}

/// The funding transfer to sign: into the copy wallet being set up, or, once Auto-Copy is on, into
/// the one it has, as long as the budget stays within the beta's.
async function funding({ store, deps, now, body }) {
  const owner = String(body.owner ?? "");
  invited(deps, owner);
  const amount = budgetOf(body.amount);
  const on = await current(store, owner);
  let copyWallet;
  if (on) {
    if (on.stage !== "on") refuse(409, "This copy wallet is closing.");
    if (Number(on.budget ?? 0) + amount > BETA.budget) refuse(403, `During the beta a copy wallet holds at most ${BETA.budget} AUSD.`);
    copyWallet = on.copyWallet;
  } else {
    const pending = parse(await store.get(SC.pending(owner)));
    if (!pending || now() - pending.createdAt > PENDING_FRESH_MS) refuse(409, "That setup expired. Start again.");
    copyWallet = pending.copyWallet;
  }
  const latest = await deps.solanaRpc("getLatestBlockhash", [{ commitment: "finalized" }]);
  const transaction = fundingTransaction({ owner, copyWallet, amount, blockhash: latest.value.blockhash });
  return { transaction: transaction.toString("base64"), copyWallet, amount };
}

/// Money into a copy wallet that's already on: the owner-signed transfer is checked byte for byte
/// against Desk's, the beta's totals are held, and the budget grows only once it has landed.
async function addFunds({ store, deps, body }) {
  const owner = String(body.owner ?? "");
  invited(deps, owner);
  const copier = await current(store, owner);
  if (!copier || copier.stage !== "on") refuse(404, "Solana Auto-Copy isn't on for this account.");
  const amount = budgetOf(body.amount);
  if (Number(copier.budget ?? 0) + amount > BETA.budget) refuse(403, `During the beta a copy wallet holds at most ${BETA.budget} AUSD.`);
  await fund({ store, deps, owner, copyWallet: copier.copyWallet, amount, funding: body.funding });
  const fresh = parse(await store.get(SC.copier(owner))) ?? copier;
  const next = { ...fresh, budget: Math.round((Number(fresh.budget ?? 0) + amount) * 100) / 100, withdraw: null };
  await write(store, next);
  return { funded: amount, copier: publicSolView(next) };
}

async function enable({ store, deps, now, body }) {
  const owner = String(body.owner ?? "");
  invited(deps, owner);
  if (await current(store, owner)) refuse(409, "Solana Auto-Copy is already on for this account.");
  const pending = parse(await store.get(SC.pending(owner)));
  if (!pending || now() - pending.createdAt > PENDING_FRESH_MS + 5 * 60_000) refuse(409, "That setup expired. Start again.");

  let grant;
  try { grant = verifyGrant({ text: body.grant?.text, signature: body.grant?.signature }); }
  catch (error) { if (error instanceof GrantError) refuse(403, error.message); throw error; }
  if (grant.owner !== owner) refuse(403, "The grant is for another account.");
  if (grant.copyWallet !== pending.copyWallet) refuse(400, "The grant names another copy wallet.");
  if (Math.abs(now() - grant.issuedAt) > GRANT_SKEW_MS) refuse(400, "The grant is too old. Start again.");
  try { deviceKeyObject(grant.deviceKey); } catch { refuse(400, "The device key isn't a P-256 public key."); }
  // No budget means a shadow run with nothing in the copy wallet: no transfer, nothing held.
  const amount = Number(body.amount ?? 0) === 0 ? 0 : budgetOf(body.amount);
  if (amount > 0) await fund({ store, deps, owner, copyWallet: pending.copyWallet, amount, funding: body.funding });

  const copier = {
    owner, copyWallet: pending.copyWallet, keyId: pending.keyId, deviceKey: grant.deviceKey,
    caps: grant.caps, perps: grant.perps, tokens: grant.tokens, grant: { text: body.grant.text, signature: body.grant.signature },
    budget: amount, rules: defaultRules(grant.caps), stage: "on", paused: false, enabledAt: now(),
    push: pushFrom(body.push),
  };
  await store.pipeline([
    ["SET", SC.copier(owner), JSON.stringify(copier)],
    ["SADD", SC.copiers, owner],
    ["SADD", SC.dirty, owner],
    ["DEL", SC.pending(owner)],
  ]);
  return { enabled: true, copier: publicSolView(copier) };
}

/// The budget into the copy wallet: the signed transfer checked byte for byte, the beta's total
/// claimed before the money moves and given back if it doesn't land.
async function fund({ store, deps, owner, copyWallet, amount, funding }) {
  const signed = checkFunding(funding, { owner, copyWallet, amount });
  if (!(await moveCustody(store, amount))) refuse(403, "Desk's beta is full right now. Try a smaller budget, or later.");
  let landed = false;
  try {
    const signature = await deps.solanaRpc("sendTransaction", [signed.toString("base64"), { encoding: "base64", preflightCommitment: "confirmed" }]);
    for (let i = 0; i < 20 && !landed; i += 1) {
      await (deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(750);
      const seen = (await deps.solanaRpc("getSignatureStatuses", [[signature]]))?.value?.[0];
      if (seen?.err) break;
      landed = seen?.confirmationStatus === "confirmed" || seen?.confirmationStatus === "finalized";
    }
  } catch { landed = false; }
  if (!landed) {
    await moveCustody(store, -amount, Infinity);
    refuse(502, "The money didn't reach the copy wallet, so nothing was turned on. Your balance hasn't moved.");
  }
}

function pushFrom(push) {
  if (!push?.token || !/^[0-9a-f]{64,200}$/i.test(push.token)) return null;
  return { token: push.token, environment: push.environment === "sandbox" ? "sandbox" : "production" };
}

/// Every request after enabling: signed by the device key the grant named, within a minute, once.
async function authenticate({ store, header, now, action, text }) {
  const owner = header("X-Desk-Owner");
  const time = header("X-Desk-Time");
  const nonce = header("X-Desk-Nonce");
  const signature = header("X-Desk-Signature");
  if (!isAddress(owner) || !/^\d{10,16}$/.test(String(time ?? "")) || !/^[A-Za-z0-9_-]{16,64}$/.test(String(nonce ?? "")) || !signature) {
    refuse(401, "This request isn't signed.");
  }
  if (Math.abs(now() - Number(time)) > REQUEST_WINDOW_MS) refuse(401, "This request's clock is off by more than a minute.");
  const copier = await current(store, owner);
  if (!copier) refuse(404, "Solana Auto-Copy isn't on for this account.");
  const message = deviceCanonical({ chainId: SOLANA_CHAIN, method: "POST", target: `/api/copy/${action}`, time, nonce, body: text });
  if (!verifyDevice(copier.deviceKey, message, signature)) refuse(401, "This request wasn't signed by the phone that turned Auto-Copy on.");
  if (!(await store.set(SC.nonce(owner, nonce), "1", { nx: true, ex: NONCE_TTL_S }))) refuse(409, "This request was already used.");
  return copier;
}

async function write(store, copier, extra = []) {
  await store.pipeline([["SET", SC.copier(copier.owner), JSON.stringify(copier)], ["SADD", SC.dirty, copier.owner], ...extra]);
}

const amountWithin = (value, name, cap) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) refuse(400, `${name} must be a positive number.`);
  if (n > cap) refuse(403, `${name} of ${n} is past the ${cap} you approved with Face ID.`);
  return n;
};

/// Rules as the engine reads them, refused past what the grant allows. Live copying can be chosen
/// only once Desk has switched it on (deps.solCopyLive), so the shadow run comes first.
export function checkedSolRules(json, copier, { live = false } = {}) {
  const rules = { ...copier.rules };
  if (json.mode !== undefined) {
    if (!["shadow", "live"].includes(json.mode)) refuse(400, "Mode must be shadow or live.");
    if (json.mode === "live" && !live) refuse(403, "Live copying isn't open yet: it runs in shadow first.");
    rules.mode = json.mode;
  }
  if (json.perPerp !== undefined) rules.perPerp = amountWithin(json.perPerp, "Margin per perp", copier.caps.maxPerPerp);
  if (json.leverage !== undefined) {
    rules.leverage = amountWithin(json.leverage, "Leverage", copier.caps.maxLeverage);
    if (!Number.isInteger(rules.leverage)) refuse(400, "Leverage must be a whole number.");
  }
  if (json.perBuy !== undefined) rules.perBuy = amountWithin(json.perBuy, "Spend per token buy", copier.caps.maxPerTokenBuy);
  if (json.leaders !== undefined) {
    if (typeof json.leaders !== "object" || json.leaders === null || Array.isArray(json.leaders)) refuse(400, "Leaders must be an object of address to what to copy.");
    const entries = Object.entries(json.leaders);
    if (entries.length > MAX_LEADERS) refuse(400, `Copy at most ${MAX_LEADERS} traders.`);
    const leaders = {};
    for (const [address, what] of entries) {
      if (!isAddress(address)) refuse(400, `${address} isn't a Solana address.`);
      if (address === copier.owner || address === copier.copyWallet) refuse(400, "A copy wallet can't copy itself.");
      const perps = Boolean(what?.perps) && copier.perps;
      const tokens = Boolean(what?.tokens) && copier.tokens;
      if (!perps && !tokens) refuse(400, `Choose perps, tokens or both for ${address}.`);
      leaders[address] = { perps, tokens, since: copier.rules.leaders?.[address]?.since ?? null };
    }
    rules.leaders = leaders;
  }
  return rules;
}

const SIGNED = {
  async "sol-state"({ store, copier }) {
    const [log, open, balance, pausedBy, halted, heartbeat] = await Promise.all([
      store.lrange(SC.log(copier.owner), 0, 99), store.get(SC.open(copier.owner)), store.get(SC.balance(copier.owner)),
      store.get(SC.pause(copier.owner)), store.get(SC.halt), store.get(SC.heartbeat),
    ]);
    return {
      copier: publicSolView(copier, { pausedBy, halted: Boolean(halted) }),
      log: log.map((row) => parse(row)).filter(Boolean),
      open: parse(open) ?? [],
      balance: parse(balance),
      engine: { heartbeat: heartbeat ? Number(heartbeat) : null },
    };
  },

  async "sol-rules"({ store, deps, now, copier, body }) {
    const rules = checkedSolRules(body, copier, { live: Boolean(deps.solCopyLive) });
    for (const leader of Object.values(rules.leaders)) leader.since ??= now();
    const extra = [];
    for (const leader of Object.keys(copier.rules.leaders ?? {})) if (!rules.leaders[leader]) extra.push(["SREM", SC.followers(leader), copier.owner]);
    for (const leader of Object.keys(rules.leaders)) extra.push(["SADD", SC.followers(leader), copier.owner], ["SADD", SC.leaders, leader]);
    const next = { ...copier, rules };
    await write(store, next, extra);
    return { copier: publicSolView(next) };
  },

  async "sol-pause"({ store, copier }) {
    const next = { ...copier, paused: true };
    await write(store, next);
    return { copier: publicSolView(next) };
  },

  async "sol-resume"({ store, copier }) {
    const next = { ...copier, paused: false };
    await write(store, next, [["DEL", SC.pause(copier.owner)]]);
    return { copier: publicSolView(next) };
  },

  /// Asks the engine to move the copy wallet's dollars to the owner, after closing every copy
  /// first when `closeAll`. The only place they can go is the grant's owner: the firewall holds it.
  async "sol-withdraw"({ store, now, copier, body }) {
    const next = { ...copier, withdraw: { requestedAt: now(), closeAll: Boolean(body.closeAll) } };
    await write(store, next);
    return { copier: publicSolView(next) };
  },

  /// Stops new copies at once, then the engine closes what's open, pays everything out to the
  /// owner and retires the key. Followed traders are dropped now.
  async "sol-disable"({ store, now, copier }) {
    const next = { ...copier, stage: "closing", paused: true, withdraw: { requestedAt: now(), closeAll: true }, rules: { ...copier.rules, leaders: {} } };
    const extra = Object.keys(copier.rules.leaders ?? {}).map((leader) => ["SREM", SC.followers(leader), copier.owner]);
    await write(store, next, extra);
    return { copier: publicSolView(next) };
  },
};

