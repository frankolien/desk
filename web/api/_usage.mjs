/// What Desk's Solana side has done for real: people, trades and dollars, counted only once a
/// trade has been sent and accepted, with each one's signature so anyone can check it on chain.
///
/// A trade is remembered when the server builds it (what it is, for how much) under a hash of
/// its message, which the signature doesn't change; sending that same transaction records it.
/// Counting never gets in a trade's way: without a store, or when the store fails, it's skipped.
///
///   GET view=usage   totals since the first trade, and the latest few with their signatures

import crypto from "node:crypto";

import { compactU16 } from "./_solana-tx.mjs";
import { redisStore } from "./_store.mjs";

export const KINDS = ["bet", "protect", "cash-out", "perp-open", "perp-close", "token-buy", "token-sell", "phx-open", "phx-close"];
const PENDING_SECONDS = 15 * 60;
const RECENT = 200;

/// The transaction's message, hashed: the same before and after it's signed.
export function messageKey(base64) {
  const bytes = Buffer.from(String(base64 ?? ""), "base64");
  const [count, at] = compactU16(bytes, 0);
  const message = bytes.subarray(at + count * 64);
  if (!count || !message.length) throw new Error("not a transaction");
  return crypto.createHash("sha256").update(message).digest("hex");
}

/// A trade built for someone: remembered until it's sent, or for 15 minutes.
export async function expect({ store = redisStore(), transaction, kind, owner, usd, market = null }) {
  if (!store || !KINDS.includes(kind)) return;
  try {
    const value = JSON.stringify({ kind, owner, usd: Number.isFinite(Number(usd)) ? Math.round(Number(usd) * 100) / 100 : 0, market });
    await store.set(`usage:pending:${messageKey(transaction)}`, value, { ex: PENDING_SECONDS });
  } catch { /* counting is never worth a failed trade */ }
}

/// A trade sent and accepted: counted once, whatever retries follow.
export async function landed({ store = redisStore(), transaction, signature, now = Date.now() }) {
  if (!store) return false;
  try {
    const key = messageKey(transaction);
    const pending = await store.get(`usage:pending:${key}`);
    if (!pending) return false;
    if (!(await store.set(`usage:seen:${key}`, "1", { nx: true, ex: 7 * 86_400 }))) return false;
    const trade = JSON.parse(pending);
    const day = new Date(now).toISOString().slice(0, 10);
    await store.pipeline([
      ["SADD", "usage:users", trade.owner],
      ["SADD", `usage:users:${day}`, trade.owner],
      ["INCR", `usage:count:${trade.kind}`],
      ["INCRBYFLOAT", `usage:volume:${trade.kind}`, trade.usd],
      ["SET", "usage:first", String(now), "NX"],
      ["LPUSH", "usage:recent", JSON.stringify({ kind: trade.kind, usd: trade.usd, market: trade.market, signature: String(signature ?? ""), at: now })],
      ["LTRIM", "usage:recent", "0", String(RECENT - 1)],
      ["DEL", `usage:pending:${key}`],
    ]);
    return true;
  } catch {
    return false;
  }
}

export async function summary({ store = redisStore(), now = Date.now(), recent = 25 } = {}) {
  if (!store) return { status: 503, body: { error: "Usage isn't being counted here." } };
  const day = new Date(now).toISOString().slice(0, 10);
  const results = await store.pipeline([
    ["SCARD", "usage:users"],
    ["SCARD", `usage:users:${day}`],
    ["GET", "usage:first"],
    ...KINDS.flatMap((kind) => [["GET", `usage:count:${kind}`], ["GET", `usage:volume:${kind}`]]),
    ["LRANGE", "usage:recent", "0", String(recent - 1)],
  ]);
  const [users, today, first] = results;
  const byKind = Object.fromEntries(KINDS.map((kind, i) => [kind, {
    trades: Number(results[3 + i * 2] ?? 0), volume: Math.round(Number(results[4 + i * 2] ?? 0) * 100) / 100,
  }]));
  const list = (results[3 + KINDS.length * 2] ?? []).map((row) => { try { return JSON.parse(row); } catch { return null; } }).filter(Boolean);
  return {
    status: 200,
    body: {
      users: Number(users ?? 0),
      usersToday: Number(today ?? 0),
      since: first ? Number(first) : null,
      trades: Object.values(byKind).reduce((sum, k) => sum + k.trades, 0),
      volume: Math.round(Object.values(byKind).reduce((sum, k) => sum + k.volume, 0) * 100) / 100,
      byKind,
      recent: list.map((r) => ({ ...r, link: r.signature ? `https://solscan.io/tx/${r.signature}` : null })),
    },
  };
}

/// `view=usage`, served by the market-snapshot function.
export async function handleUsage(req, res) {
  try {
    const out = await summary();
    res.setHeader("Cache-Control", "public, s-maxage=30, stale-while-revalidate=120");
    return res.status(out.status).json(out.body);
  } catch {
    return res.status(502).json({ error: "Usage could not be read right now." });
  }
}
