/// Solana tokens, memecoins and pump.fun launches included, bought and sold from the account's
/// Solana side through Jupiter Ultra, and signed on the phone.
///
/// Like bets and perps, nothing here holds a key or moves money: an order hands back a swap
/// for the owner to sign, checked first (the owner signs, only known swap programs run), and a
/// second route sends it. Buys spend the USDC on the Solana side; sells pay back into it.
///
///   token-discovery?sort=solana     trending Solana tokens (Jupiter's 1h board)
///   token-discovery?sort=pump       pump.fun launches trending now
///   GET  view=meme-holdings&owner=  the owner's tokens, priced
///   POST view=meme-order            { owner, mint, side: buy, usd } or { owner, mint, side: sell, fraction }
///   POST view=meme-send             { transaction, request, kind } → sent

import { JUPUSD, SOL, USDC, holdingsJSON, swapSend } from "./_jupiter.mjs";
import { inspectTransaction } from "./_solana-tx.mjs";
import { expect, landed } from "./_usage.mjs";

const TOKENS = "https://lite-api.jup.ag/tokens/v2";
const ULTRA = "https://lite-api.jup.ag/ultra/v1";

/// Every program a Jupiter Ultra swap was seen calling, for memecoins and majors alike
/// (Metis, DFlow and Jupiter's RFQ routers), and nothing else.
export const SWAP_PROGRAMS = new Set([
  "ComputeBudget111111111111111111111111111111",
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  "11111111111111111111111111111111",
  "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
  "61DFfeTKM7trxYcPQCM78bJ794ddZprZpAwAnLiwTpYH",
  "DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH",
]);
const SKIP = new Set([USDC, JUPUSD, SOL, "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"]);
export const MIN_BUY = 1;

/// A symbol with something to read in it: launchers fill some with invisible characters
/// (Hangul fillers, zero-width spaces) to pass for other tokens.
export const readable = (symbol) => String(symbol ?? "").replace(/[\u115F\u1160\u3164\uFFA0\u200B-\u200F\u2060\uFEFF\s]/g, "").length > 0;
const solanaAddress = (value) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(value ?? ""));
const refusal = (status, error, reason) => ({ status, body: { error, reason } });
const num = (value) => { const n = Number(value); return Number.isFinite(n) ? n : null; };

async function getJSON(fetchImpl, url, init = {}, timeoutMs = 10_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal, headers: { accept: "application/json", ...(init.headers ?? {}) } });
    return { ok: response.ok, json: await response.json().catch(() => null) };
  } finally {
    clearTimeout(timer);
  }
}

/// Jupiter's token as the app's token rows read it, with what a memecoin buyer wants to know.
export function tokenRow(t) {
  const mint = String(t?.id ?? "");
  const day = t?.stats24h ?? {};
  const audit = t?.audit ?? {};
  return {
    id: `501:${mint}`,
    chainIndex: "501",
    chainName: "Solana",
    quotable: true,
    buyable: true,
    nativeSymbol: "SOL",
    symbol: String(t?.symbol ?? "").trim().toUpperCase(),
    name: String(t?.name ?? t?.symbol ?? "Unknown token").trim(),
    logoURL: String(t?.icon ?? ""),
    contract: mint,
    decimals: num(t?.decimals),
    explorerURL: `https://solscan.io/token/${mint}`,
    price: num(t?.usdPrice),
    change: num(day.priceChange),
    marketCap: num(t?.mcap),
    volume24H: (num(day.buyVolume) ?? 0) + (num(day.sellVolume) ?? 0) || null,
    liquidity: num(t?.liquidity),
    holders: num(t?.holderCount),
    communityRecognized: t?.isVerified === true ? true : null,
    riskLevel: null,
    launchpad: t?.launchpad ? String(t.launchpad) : null,
    safety: {
      mintRenounced: audit.mintAuthorityDisabled === true,
      freezeRenounced: audit.freezeAuthorityDisabled === true,
      topHolders: num(audit.topHoldersPercentage),
      organic: t?.organicScoreLabel ? String(t.organicScoreLabel) : null,
    },
  };
}

/// Trending on Solana, or just pump.fun's launches. Thin pools are left out: a memecoin with
/// a few thousand dollars behind it moves 20% on a $50 buy.
export async function tokenList({ fetchImpl = fetch, kind }) {
  // pump.fun's launches are a few of each board, so its lists read several, freshest first.
  const boards = kind === "solana" ? ["toptrending/1h"] : ["toptrending/5m", "toptrending/1h", "toptraded/1h", "toptrending/6h"];
  const read = await Promise.all(boards.map((board) => getJSON(fetchImpl, `${TOKENS}/${board}?limit=100`).catch(() => ({ ok: false }))));
  if (!read.some((r) => r.ok && Array.isArray(r.json))) throw new Error("Jupiter's token list is unavailable");
  const seen = new Set();
  const json = read.flatMap((r) => (r.ok && Array.isArray(r.json) ? r.json : [])).filter((t) => t?.id && !seen.has(t.id) && seen.add(t.id));
  const usable = json.filter((t) => solanaAddress(t?.id) && !SKIP.has(t.id) && (num(t.usdPrice) ?? 0) > 0 && readable(t.symbol));
  // Jupiter's organic score marks launches pumped by bots, where scams and worse collect.
  const pump = (t) => t.launchpad === "pump.fun" && (num(t.liquidity) ?? 0) >= 10_000 && t.organicScoreLabel !== "low";
  const established = (t) => (num(t.liquidity) ?? 0) >= 25_000 && (num(t.mcap) ?? 0) >= 250_000;
  if (kind === "all") {
    // What's moving on Solana as one list: launches first, two to every established token,
    // the way people come looking for them.
    const launches = usable.filter((t) => t.launchpad && (num(t.liquidity) ?? 0) >= 10_000 && t.organicScoreLabel !== "low");
    const rest = usable.filter((t) => !t.launchpad && established(t) && t.organicScoreLabel !== "low");
    const mixed = [];
    for (let i = 0; mixed.length < 40 && (i < launches.length || i / 2 < rest.length); i += 1) {
      if (launches[i]) mixed.push(launches[i]);
      if (i % 2 === 1 && rest[(i - 1) / 2]) mixed.push(rest[(i - 1) / 2]);
    }
    return mixed.map(tokenRow);
  }
  return usable.filter(kind === "pump" ? pump : established).slice(0, 40).map(tokenRow);
}

/// Solana tokens matching a name, symbol or mint, from Jupiter's search (pump.fun launches
/// included, which other indexes miss for their first hours).
export async function searchTokens({ fetchImpl = fetch, query }) {
  const text = String(query ?? "").trim();
  if (!text) return [];
  const { ok, json } = await getJSON(fetchImpl, `${TOKENS}/search?query=${encodeURIComponent(text)}`);
  if (!ok || !Array.isArray(json)) return [];
  return json.filter((t) => solanaAddress(t?.id) && !SKIP.has(t.id) && readable(t.symbol)).slice(0, 12).map(tokenRow);
}

/// Prices and names for a set of mints, 100 at a time.
export const describeMints = (fetchImpl, mints) => describe(fetchImpl, mints);
async function describe(fetchImpl, mints) {
  const out = new Map();
  for (let i = 0; i < mints.length; i += 100) {
    const { ok, json } = await getJSON(fetchImpl, `${TOKENS}/search?query=${mints.slice(i, i + 100).join(",")}`);
    if (ok && Array.isArray(json)) for (const t of json) if (t?.id) out.set(t.id, t);
  }
  return out;
}

/// What the owner holds on Ultra's reading, raw amounts kept as strings: memecoin supplies
/// overflow a double's exact range.
async function rawHoldings(fetchImpl, owner) {
  // The same answer the balance is read from, so the two never ask Jupiter twice.
  const json = await holdingsJSON({ fetchImpl, owner });
  if (!json) return null;
  const tokens = json.tokens && typeof json.tokens === "object" ? json.tokens : {};
  return Object.entries(tokens).map(([mint, accounts]) => {
    const list = Array.isArray(accounts) ? accounts : [];
    const raw = list.reduce((sum, a) => sum + BigInt(String(a?.amount ?? "0").replace(/\D/g, "") || "0"), 0n);
    return { mint, raw, amount: list.reduce((sum, a) => sum + (num(a?.uiAmount) ?? 0), 0), decimals: num(list[0]?.decimals) };
  }).filter((h) => h.raw > 0n);
}

export async function tokenHoldings({ fetchImpl = fetch, owner }) {
  if (!solanaAddress(owner)) return refusal(400, "A Solana address is required.", "invalid");
  const held = await rawHoldings(fetchImpl, owner);
  if (!held) return refusal(502, "Your tokens couldn't be read right now.", "unavailable");
  const mine = held.filter((h) => !SKIP.has(h.mint));
  const known = await describe(fetchImpl, mine.map((h) => h.mint));
  const tokens = mine.map((h) => {
    const t = known.get(h.mint);
    const price = num(t?.usdPrice);
    return { ...tokenRow(t ?? { id: h.mint, symbol: h.mint.slice(0, 4), decimals: h.decimals }), amount: h.amount, value: price == null ? null : Math.round(h.amount * price * 100) / 100 };
  }).filter((t) => t.value == null || t.value >= 0.01).sort((a, b) => (b.value ?? 0) - (a.value ?? 0));
  return { status: 200, body: { tokens } };
}

/// Only the owner signs (with Jupiter as fee payer when the swap is gasless), and only swap
/// programs run.
export function checkSwap(transaction, owner) {
  try {
    const seen = inspectTransaction(Buffer.from(transaction, "base64"));
    return seen.signers.includes(owner) && seen.signers.length <= 2 && (seen.feePayer === owner || seen.signers.length === 2)
      && seen.programs.length > 0 && seen.programs.every((p) => SWAP_PROGRAMS.has(p));
  } catch {
    return false;
  }
}

export async function order({ fetchImpl = fetch, owner, mint, side, usd, fraction }) {
  if (!solanaAddress(owner) || !solanaAddress(mint) || SKIP.has(mint) || !["buy", "sell"].includes(side)) {
    return refusal(400, "A token, a side and an owner are required.", "invalid");
  }
  let from, to, amount;
  if (side === "buy") {
    const dollars = Number(usd);
    if (!(dollars >= MIN_BUY)) return refusal(400, `The smallest buy is $${MIN_BUY}.`, "small");
    [from, to, amount] = [USDC, mint, String(Math.floor(dollars * 1e6))];
  } else {
    const share = Number(fraction);
    if (!(share > 0 && share <= 1)) return refusal(400, "Pick how much to sell.", "invalid");
    const held = (await rawHoldings(fetchImpl, owner))?.find((h) => h.mint === mint);
    if (!held) return refusal(404, "You don't hold this token.", "missing");
    const part = share >= 1 ? held.raw : held.raw * BigInt(Math.round(share * 10_000)) / 10_000n;
    if (part <= 0n) return refusal(400, "That's too little to sell.", "small");
    [from, to, amount] = [mint, USDC, part.toString()];
  }
  const query = new URLSearchParams({ inputMint: from, outputMint: to, amount, taker: owner });
  const { ok, json } = await getJSON(fetchImpl, `${ULTRA}/order?${query}`, {}, 12_000);
  if (!ok || !json?.transaction || !json?.requestId) {
    const insufficient = /insufficient/i.test(String(json?.errorMessage ?? json?.error ?? ""));
    return insufficient
      ? refusal(402, "There isn't enough on your Solana side for this.", "funds")
      : refusal(502, json?.errorMessage || "Jupiter couldn't find a route for this token right now.", "unavailable");
  }
  if (!checkSwap(json.transaction, owner)) return refusal(502, "The swap didn't match what was asked. Nothing was signed.", "mismatch");
  const outUsd = num(json.outUsdValue) ?? (side === "sell" ? Number(json.outAmount) / 1e6 : null);
  return {
    status: 200,
    body: {
      transaction: json.transaction,
      request: String(json.requestId),
      side,
      out: String(json.outAmount ?? "0"),
      outUsd,
      inUsd: num(json.inUsdValue),
      impact: num(json.priceImpact ?? json.priceImpactPct),
      router: json.router ? String(json.router) : null,
      gasless: json.gasless === true,
    },
  };
}

const POSTS = new Set(["meme-order", "meme-send"]);

/// The `meme-*` views, served by the market-snapshot function.
export async function handleSolanaTokens(req, res, { fetchImpl = fetch } = {}) {
  const view = String(req.query.view);
  const posts = POSTS.has(view);
  if (posts !== (req.method === "POST")) return res.status(405).json({ error: posts ? "POST required" : "GET required" });
  const body = req.body && typeof req.body === "object" ? req.body : {};
  res.setHeader("Cache-Control", "no-store");
  try {
    let out;
    if (view === "meme-holdings") out = await tokenHoldings({ fetchImpl, owner: req.query.owner });
    else if (view === "meme-order") {
      out = await order({ fetchImpl, owner: body.owner, mint: body.mint, side: body.side, usd: body.usd, fraction: body.fraction });
      if (out.status === 200) {
        await expect({ transaction: out.body.transaction, kind: body.side === "buy" ? "token-buy" : "token-sell", owner: body.owner,
          usd: body.side === "buy" ? Number(body.usd) : out.body.outUsd, market: String(body.symbol ?? "").slice(0, 16) || null });
      }
    } else if (view === "meme-send") {
      out = await swapSend({ fetchImpl, transaction: body.transaction, request: body.request });
      if (out.status === 200) await landed({ transaction: body.transaction, signature: out.body.signature });
    } else out = refusal(404, "Not found.", "missing");
    return res.status(out.status).json(out.body);
  } catch {
    return res.status(502).json({ error: "Solana tokens could not be reached right now.", reason: "unreachable" });
  }
}
