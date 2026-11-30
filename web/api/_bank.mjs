/// Bank transfer deposits in naira. Desk's server opens an order with the ramp partner; the
/// person pays the order's own bank account from their banking app; the partner sends USDC on
/// Solana. The partner's key stays here, and the app never talks to the partner.
///
/// The USDC goes to the account's own Solana address, the one bets and perps on Solana already
/// spend from and the balance already counts. That is a plain token transfer: whatever amount
/// arrives is the person's, and there is no route that can refuse it or send it back to the
/// partner. A converting address would have refunded an unfillable deposit to its sender.
///
/// The partner's statuses are INIT, PROCESSING, COMPLETED and ERROR. ERROR is not an ending: it
/// has been seen to turn into a delivery hours later, so it is followed, and only a day of it
/// asks for a person.

import crypto from "node:crypto";
import { clientIp, rateLimit } from "./_ratelimit.mjs";
import { isSolanaAddress, solanaRpc } from "./_solana.mjs";
import { redisStore } from "./_store.mjs";

export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const MIN_NAIRA = 1_000;
/// The partner's ceiling for one order.
export const MAX_NAIRA = 50_000;
/// An order's bank account closes an hour after it opens.
export const PAY_WINDOW_MS = 60 * 60_000;
/// How long past that a transfer the person says they made is still looked for.
export const LATE_MS = 30 * 60_000;
export const STUCK_MS = 24 * 3_600_000;
export const FOLLOW_UNPAID_MS = 3 * 3_600_000;
export const ORDERS_PER_HOUR = 6;
const REUSE_MS = 45 * 60_000;
const KEEP_S = 14 * 86_400;
const RATE_FRESH_MS = 60_000;
const RATE_USABLE_MS = 2 * 3_600_000;
const EVM = /^0x[a-fA-F0-9]{40}$/;
const ORDER_ID = /^[a-f0-9]{24}$/;

const K = {
  order: (id) => `bank1:order:${id}`,
  wallet: (wallet) => `bank1:wallet:${wallet.toLowerCase()}`,
  rate: "bank1:rate",
};

export function bankEnv(env = process.env) {
  const key = env.PAJ_BUSINESS_API_KEY || null;
  if (!key) return { configured: false };
  return { configured: true, key, base: (env.PAJ_API_BASE_URL || "https://api.paj.cash").replace(/\/+$/, "") };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/// One call to the partner. Reads are tried again on a timeout, a 429 or a 5xx; anything that
/// opens an order is sent once, because the partner does not recognise a repeat.
async function talk(fetchImpl, env, path, { method = "GET", body, timeoutMs = 15_000, tries = 1, sleep = wait } = {}) {
  let last = { status: 0, body: null };
  for (let attempt = 0; attempt < tries; attempt++) {
    if (attempt) await sleep(400 * 3 ** (attempt - 1));
    try {
      const response = await fetchImpl(`${env.base}${path}`, {
        method,
        headers: { "x-api-key": env.key, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
      last = { status: response.status, body: await response.json().catch(() => null) };
      if (response.status < 500 && response.status !== 429) return last;
    } catch {
      last = { status: 0, body: null };
    }
  }
  return last;
}

export function parseOrder(body) {
  if (!body || typeof body !== "object") return { error: "A JSON body is required.", reason: "invalid" };
  const wallet = String(body.wallet ?? "");
  if (!EVM.test(wallet)) return { error: "A wallet address is required.", reason: "invalid" };
  const owner = String(body.owner ?? "");
  if (!isSolanaAddress(owner)) return { error: "The account's Solana address is required.", reason: "invalid" };
  const naira = Number(body.naira);
  if (!Number.isInteger(naira) || naira <= 0) return { error: "Enter a whole amount in naira.", reason: "invalid" };
  if (naira < MIN_NAIRA) return { error: `The smallest bank transfer is ₦${MIN_NAIRA.toLocaleString("en-US")}.`, reason: "too-small" };
  if (naira > MAX_NAIRA) return { error: `One bank transfer can be up to ₦${MAX_NAIRA.toLocaleString("en-US")}. Send more as a second transfer.`, reason: "over-cap" };
  return { wallet, owner, naira };
}

/// Naira per dollar for buying, from the partner, held a minute. An older one is still handed
/// out for two hours, marked stale, so the amount screen has something to show.
export async function bankRate({ fetchImpl = fetch, env, store, now = Date.now, sleep } = {}) {
  let held = null;
  try { held = JSON.parse((await store?.get(K.rate)) ?? "null"); } catch {}
  if (held && now() - held.at < RATE_FRESH_MS) return { rate: held.rate, stale: false };
  const { status, body } = await talk(fetchImpl, env, "/pub/v2/rate?currency=NGN", { timeoutMs: 10_000, tries: 2, sleep });
  const rate = Number(body?.onRampRate?.rate);
  if (status === 200 && Number.isFinite(rate) && rate > 0) {
    await store?.set(K.rate, JSON.stringify({ rate, at: now() }), { ex: 6 * 3600 }).catch(() => {});
    return { rate, stale: false };
  }
  if (held && now() - held.at < RATE_USABLE_MS) return { rate: held.rate, stale: true };
  return null;
}

/// Where an order stands, in the app's words.
///   waiting   the account is open and nothing has been sent
///   looking   the person says they sent it; the bank hasn't shown it yet
///   arriving  the bank has it; the dollars are on their way
///   delayed   the partner reported a problem and is still working on it
///   arrived   in the balance
///   expired   the account closed unpaid
///   missing   said to be sent, never seen
///   stuck     a problem that hasn't cleared in a day
///   failed    the partner gave up on it
export function phaseOf(record, now = Date.now()) {
  const age = now - record.createdAt;
  switch (record.status) {
    case "COMPLETED": return "arrived";
    case "FAILED": case "CANCELLED": return "failed";
    case "PROCESSING": case "PAID": return "arriving";
    case "ERROR": return now - (record.errorAt ?? now) > STUCK_MS ? "stuck" : "delayed";
    case "GONE": return record.paidAt || record.errorAt ? "stuck" : record.sentAt ? "missing" : "expired";
    default:
      if (age <= PAY_WINDOW_MS) return record.sentAt ? "looking" : "waiting";
      if (record.sentAt && age <= PAY_WINDOW_MS + LATE_MS) return "looking";
      return record.sentAt ? "missing" : "expired";
  }
}

/// Nothing more to learn about it. An unpaid order is still asked about for three hours: people
/// pay and close the app without saying so.
function isSettled(record, now) {
  const phase = phaseOf(record, now);
  if (phase === "failed") return true;
  if (phase === "arrived") return record.arrived?.exact === true;
  if (phase === "expired") return record.status === "GONE" || now - record.createdAt > FOLLOW_UNPAID_MS;
  return false;
}

/// Called off before paying. It is still asked about, so money sent anyway brings it back.
const isDropped = (record) => Boolean(record.cancelledAt) && !record.sentAt && !record.paidAt && (record.status === "INIT" || record.status === "GONE");

export function describe(record, now = Date.now()) {
  const phase = phaseOf(record, now);
  const payable = phase === "waiting" || phase === "looking";
  return {
    id: record.id,
    phase,
    naira: record.naira,
    pay: record.pay,
    usdc: record.usdc,
    rate: record.rate,
    firstTime: record.firstTime ?? null,
    sent: Boolean(record.sentAt),
    createdAt: record.createdAt,
    expiresAt: record.createdAt + PAY_WINDOW_MS,
    // Shown only while it can still be paid: a closed account must never be paid into.
    account: payable && now - record.createdAt <= PAY_WINDOW_MS ? { bank: record.bank, number: record.accountNumber, name: record.accountName } : null,
    arrived: phase === "arrived" ? record.arrived ?? { amount: record.usdc, exact: false } : null,
    signature: record.signature ?? null,
  };
}

/// The USDC a transaction added to `owner`'s accounts, in dollars; null if it added none.
export function deliveredTo(owner, tx) {
  const meta = tx?.meta;
  if (!meta || meta.err) return null;
  const sum = (rows) => (rows ?? []).reduce((total, row) => (row.owner === owner && row.mint === USDC ? total + BigInt(row.uiTokenAmount?.amount ?? "0") : total), 0n);
  const raw = sum(meta.postTokenBalances) - sum(meta.preTokenBalances);
  return raw > 0n ? Number(raw) / 1e6 : null;
}

async function readRecord(store, id) {
  if (!ORDER_ID.test(String(id ?? ""))) return null;
  try { return JSON.parse((await store.get(K.order(id))) ?? "null"); } catch { return null; }
}

const save = (store, record) => store.set(K.order(record.id), JSON.stringify(record), { ex: KEEP_S });

/// Asks the partner where an order is and keeps what it said. The partner being unreachable
/// changes nothing: the last known state stands.
export async function follow(record, { fetchImpl = fetch, env, store, rpc, now = Date.now, sleep } = {}) {
  if (isSettled(record, now())) return record;
  const before = JSON.stringify(record);
  if (record.status !== "COMPLETED" && record.status !== "GONE") {
    const { status, body } = await talk(fetchImpl, env, `/pub/v2/transaction/${record.id}`, { tries: 2, sleep });
    if (status === 200 && body?.id === record.id && typeof body.status === "string") {
      record.status = body.status;
      if (body.signature) record.signature = String(body.signature);
      if (body.status !== "INIT" && !record.paidAt) record.paidAt = now();
      if (body.status === "ERROR" && !record.errorAt) record.errorAt = now();
      if (body.status === "COMPLETED") {
        record.doneAt = record.doneAt ?? now();
        record.arrived = { amount: Number(body.amount ?? record.usdc), exact: false };
      }
    } else if (status === 404 && now() - record.createdAt > PAY_WINDOW_MS) {
      // Orders that never finish are removed after three days.
      record.status = "GONE";
    }
  }
  if (record.status === "COMPLETED" && record.signature && record.arrived?.exact !== true && rpc) {
    try {
      const tx = await rpc("getTransaction", [record.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }]);
      const amount = deliveredTo(record.owner, tx);
      if (amount != null) record.arrived = { amount, exact: true };
    } catch {}
  }
  if (JSON.stringify(record) !== before) await save(store, record).catch(() => {});
  return record;
}

/// What the partner said, unless it names itself: the person never sees who the partner is.
function said(body) {
  const message = Array.isArray(body?.message) ? body.message.join("; ") : typeof body?.message === "string" ? body.message : "";
  return message && !/paj/i.test(message) && message.length <= 160 ? message : "";
}

async function recent(store, wallet, count = 10) {
  const ids = await store.lrange(K.wallet(wallet), 0, count - 1).catch(() => []);
  if (!ids?.length) return [];
  const rows = await store.mget(ids.map(K.order)).catch(() => []);
  return (rows ?? []).flatMap((row) => { try { return row ? [JSON.parse(row)] : []; } catch { return []; } });
}

export async function openOrder({ fetchImpl = fetch, env, store, rpc, deposit, now = Date.now }) {
  const earlier = await recent(store, deposit.wallet);
  const again = earlier.find((r) => r.naira === deposit.naira && r.owner === deposit.owner && phaseOf(r, now()) === "waiting" && now() - r.createdAt < REUSE_MS);
  if (again) {
    if (again.cancelledAt) {
      delete again.cancelledAt;
      await save(store, again).catch(() => {});
    }
    return { status: 200, body: describe(again, now()) };
  }
  if (earlier.filter((r) => now() - r.createdAt < 3_600_000).length >= ORDERS_PER_HOUR) {
    return { status: 429, body: { error: "That's a lot of transfers in an hour. Try again a little later.", reason: "too-many" } };
  }

  // A wallet that has never held USDC gets its token account from the first delivery, paid for out of it.
  const firstTime = rpc
    ? rpc("getTokenAccountsByOwner", [deposit.owner, { mint: USDC }, { encoding: "jsonParsed" }]).then((r) => (r?.value ?? []).length === 0).catch(() => null)
    : Promise.resolve(null);
  const { status, body } = await talk(fetchImpl, env, "/pub/v2/onramp", {
    method: "POST",
    timeoutMs: 30_000,
    body: {
      fiatAmount: deposit.naira, currency: "NGN", chain: "SOLANA", mint: USDC, recipient: deposit.owner,
      externalUserId: `desk-${deposit.wallet.toLowerCase()}`, referenceId: `desk-${crypto.randomUUID()}`,
    },
  });
  if (status === 0 || status >= 500) {
    return { status: 502, body: { error: "Bank transfers couldn't be reached. Nothing was charged. Try again.", reason: "unreachable" } };
  }
  if (status === 429) return { status: 429, body: { error: "Bank transfers are busy. Try again in a minute.", reason: "too-many" } };
  if (status === 401 || status === 403) return { status: 503, body: { error: "Bank transfers aren't available right now.", reason: "not-configured" } };
  if (status !== 200 && status !== 201) {
    const message = said(body);
    if (/minimum|too small|at least|less than/i.test(message)) return { status: 400, body: { error: "That amount is too small for a bank transfer.", reason: "too-small" } };
    if (/maximum|exceed|limit|more than/i.test(message)) return { status: 400, body: { error: `One bank transfer can be up to ₦${MAX_NAIRA.toLocaleString("en-US")}.`, reason: "over-cap" } };
    return { status: 400, body: { error: message || "This transfer couldn't be set up. Nothing was charged.", reason: "refused" } };
  }
  const usdc = Number(body?.amount);
  const pay = Number(body?.fiatAmount);
  const complete = ORDER_ID.test(String(body?.id ?? "")) && /^\d{10}$/.test(String(body?.accountNumber ?? "")) && String(body?.bank ?? "").trim() && String(body?.accountName ?? "").trim();
  // Bank details are shown only for an order that pays this address, in USDC, an amount worth sending.
  if (!complete || body.recipient !== deposit.owner || body.mint !== USDC || !(usdc > 0) || !(pay > 0)) {
    return { status: 502, body: { error: "This transfer couldn't be set up. Nothing was charged.", reason: "unusable" } };
  }
  const record = {
    id: body.id, wallet: deposit.wallet.toLowerCase(), owner: deposit.owner, naira: deposit.naira, pay, usdc,
    rate: Number(body.rate) || null, bank: String(body.bank).trim(), accountNumber: String(body.accountNumber), accountName: String(body.accountName).trim(),
    status: "INIT", createdAt: Date.parse(body.createdAt ?? "") || now(), firstTime: await firstTime,
  };
  await save(store, record);
  await store.lpush(K.wallet(record.wallet), record.id).catch(() => {});
  await store.ltrim(K.wallet(record.wallet), 0, 19).catch(() => {});
  await store.expire(K.wallet(record.wallet), 60 * 86_400).catch(() => {});
  return { status: 201, body: describe(record, now()) };
}

const mine = (record, wallet) => record && record.wallet === String(wallet ?? "").toLowerCase();

/// GET ?view=bank[&wallet]            what is set up, today's rate, this wallet's transfers in motion
/// GET ?view=bank&order&wallet        one transfer, asked afresh
/// POST {wallet, owner, naira}        open a transfer: the bank account to pay and what arrives
/// POST {wallet, order, sent: true}   the person says they have paid
/// POST {wallet, order, cancelled: true}   the person calls it off before paying
export async function handleBank(req, res, { env = bankEnv(), fetchImpl = fetch, store = redisStore(), rpc = solanaRpc(undefined, fetchImpl), now = Date.now, sleep } = {}) {
  res.setHeader("Cache-Control", "private, no-store");
  const limits = { min: MIN_NAIRA, max: MAX_NAIRA, currency: "NGN", payWithinMinutes: PAY_WINDOW_MS / 60_000 };
  const deps = { fetchImpl, env, store, rpc, now, sleep };
  const ready = env.configured && store;

  if (req.method === "GET") {
    if (!ready) return res.status(200).json({ available: false, limits });
    const wallet = String(req.query.wallet ?? "");
    if (req.query.order) {
      const record = await readRecord(store, req.query.order);
      if (!mine(record, wallet)) return res.status(404).json({ error: "That transfer wasn't found.", reason: "not-found" });
      return res.status(200).json(describe(await follow(record, deps), now()));
    }
    const [rate, rows] = await Promise.all([bankRate(deps), EVM.test(wallet) ? recent(store, wallet) : []]);
    // In motion, or landed within the day so a reopened app can say so.
    const live = rows.filter((r) => (phaseOf(r, now()) === "arrived" ? now() - (r.doneAt ?? r.createdAt) < 86_400_000 : !isSettled(r, now())));
    const orders = await Promise.all(live.slice(0, 4).map((r) => follow(r, deps)));
    return res.status(200).json({
      available: true, limits, rate: rate?.rate ?? null, rateStale: rate?.stale ?? false,
      orders: orders.filter((r) => !isDropped(r)).map((r) => describe(r, now())),
    });
  }

  if (req.method !== "POST") return res.status(405).json({ error: "GET or POST required" });
  if (!ready) return res.status(503).json({ error: "Bank transfers aren't switched on yet.", reason: "not-configured" });
  const body = typeof req.body === "string" ? (() => { try { return JSON.parse(req.body); } catch { return null; } })() : req.body;

  if (body?.order) {
    const record = await readRecord(store, body.order);
    if (!mine(record, body.wallet)) return res.status(404).json({ error: "That transfer wasn't found.", reason: "not-found" });
    if (body.sent === true && !record.sentAt) {
      record.sentAt = now();
      delete record.cancelledAt;
      await save(store, record).catch(() => {});
    }
    if (body.cancelled === true && !record.sentAt && !record.cancelledAt) {
      record.cancelledAt = now();
      await save(store, record).catch(() => {});
    }
    return res.status(200).json(describe(await follow(record, deps), now()));
  }

  const deposit = parseOrder(body);
  if (deposit.error) return res.status(400).json(deposit);
  const limit = await rateLimit({ store, tier: "expensive", ip: clientIp(req.headers), now: now() });
  if (!limit.allowed) return res.status(429).json({ error: "Too many tries. Wait a minute and try again.", reason: "too-many" });
  const opened = await openOrder({ ...deps, deposit });
  return res.status(opened.status).json(opened.body);
}
