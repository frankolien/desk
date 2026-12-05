import { lastGood } from "./_swr.mjs";
import { createPublicClient, erc20Abi, http } from "viem";

import { describe, shardKey, shardOf, statistics, tradesKey } from "./_history.mjs";
import { MAX_ADDRESSES, NameLookupUnavailable, ensAddressReader, ensReader, lookupCandidates, resolveIdentities } from "./_identity.mjs";
import { describeWallet, walletBalances } from "./_wallet.mjs";
import { EXCHANGE_VIEWS } from "./_perpl-abi.mjs";
import { DEFAULT_WINDOW, WINDOWS, cachedSignals } from "./_signals.mjs";
import { redisStore } from "./_store.mjs";
import { saveLink } from "./_link.mjs";
import { clientIp, rateLimit } from "./_ratelimit.mjs";
import { deleteProfile, publicProfile, readProfile, saveProfile, tagAvailability } from "./_profile.mjs";
import { isProfileHidden, report } from "./_moderation.mjs";
import { cleanLabel, nameStatus, namesOf, registerRequest, setPrimaryCalldata, setRecordsCalldata } from "./_nad.mjs";

/// Perpl mainnet, read-only. Following is about real traders, so it reads the live venue
/// even though Desk trades on testnet; nothing here signs or moves funds.
export const EXCHANGE = "0x34B6552d57a35a1D042CcAe1951BD1C370112a6F";
const CONTEXT_URL = "https://app.perpl.xyz/api/v1/pub/context";
const COLLATERAL_DECIMALS = 6;
const PAGE = 50n;
const MAX_PAGES = 30;
const TOP = 25;
const HOLDERS = 60;
const MAX_FOLLOWED = 20;

export function formatFixed(raw, decimals, places = decimals) {
  const value = BigInt(raw);
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = digits.slice(digits.length - decimals, digits.length - decimals + places).replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

export function perpIdsFromBitmap(positions) {
  const ids = [];
  ["bank1", "bank2", "bank3", "bank4"].forEach((bank, index) => {
    let bits = BigInt(positions?.[bank] ?? 0n);
    for (let bit = 0n; bits > 0n; bit += 1n, bits >>= 1n) {
      if (bits & 1n) ids.push(Number(BigInt(index * 256) + bit));
    }
  });
  return ids;
}

export function describePosition(position, mark, market) {
  const { price_decimals: priceDecimals, size_decimals: sizeDecimals } = market.config;
  const lot = BigInt(position.lotLNS);
  const entry = BigInt(position.pricePNS);
  const deposit = BigInt(position.depositCNS);
  const pnl = BigInt(position.pnlCNS);
  // price * lot carries price + size decimals; collateral carries six.
  const shift = priceDecimals + sizeDecimals - COLLATERAL_DECIMALS;
  const notional = (price) => (shift >= 0
    ? (price * lot) / 10n ** BigInt(shift)
    : price * lot * 10n ** BigInt(-shift));
  const entryNotional = notional(entry);
  return {
    market: market.name,
    marketId: market.id,
    side: Number(position.positionType) === 1 ? "short" : "long",
    entry: formatFixed(entry, priceDecimals),
    mark: formatFixed(mark, priceDecimals),
    size: formatFixed(lot, sizeDecimals),
    collateral: formatFixed(deposit, COLLATERAL_DECIMALS, 2),
    value: formatFixed(notional(BigInt(mark)), COLLATERAL_DECIMALS, 2),
    pnl: formatFixed(pnl, COLLATERAL_DECIMALS, 2),
    pnlPercent: deposit > 0n ? Number((pnl * 10000n) / deposit) / 100 : null,
    leverage: deposit > 0n ? Number((entryNotional * 10n) / deposit) / 10 : null,
    entryBlock: Number(position.entryBlock),
  };
}

export function rankTraders(positions, limit = TOP) {
  const byAccount = new Map();
  for (const { accountId, raw, described } of positions) {
    const entry = byAccount.get(accountId) ?? { accountId, pnl: 0n, value: 0n, positions: [] };
    entry.pnl += BigInt(raw.pnlCNS);
    entry.value += BigInt(Math.round(Number(described.value) * 1e6));
    entry.positions.push(described);
    byAccount.set(accountId, entry);
  }
  return [...byAccount.values()]
    .sort((a, b) => (b.pnl === a.pnl ? Number(b.value - a.value) : (b.pnl > a.pnl ? 1 : -1)))
    .slice(0, limit);
}

export function aggregateMarket(entries, market, complete = true) {
  let longValue = 0n;
  let shortValue = 0n;
  let longTraders = 0;
  let shortTraders = 0;
  let biggest = null;

  for (const { row, mark } of entries) {
    const described = describePosition(row, mark, market);
    const value = BigInt(Math.round(Number(described.value) * 1e6));
    if (described.side === "long") { longValue += value; longTraders += 1; }
    else { shortValue += value; shortTraders += 1; }
    if (!biggest || value > biggest.value) biggest = { value, accountId: row.accountId, described };
  }

  const total = longValue + shortValue;
  return {
    market: market.name,
    marketId: market.id,
    complete,
    traders: longTraders + shortTraders,
    longTraders,
    shortTraders,
    longValue: formatFixed(longValue, COLLATERAL_DECIMALS, 2),
    shortValue: formatFixed(shortValue, COLLATERAL_DECIMALS, 2),
    longShareBps: total > 0n ? Number((longValue * 10_000n) / total) : null,
    biggest: biggest === null ? null : {
      accountId: String(biggest.accountId),
      address: null,
      side: biggest.described.side,
      value: biggest.described.value,
      leverage: biggest.described.leverage,
    },
  };
}

let contextCache = { at: 0, markets: null };

export async function openMarkets(fetchImpl = fetch) {
  if (contextCache.markets && Date.now() - contextCache.at < 10 * 60_000) return contextCache.markets;
  const response = await fetchImpl(CONTEXT_URL);
  if (!response.ok) throw new Error("context");
  const body = await response.json();
  const open = new Map(body.markets.filter((m) => m.config?.is_open).map((m) => [m.id, m]));
  contextCache = { at: Date.now(), markets: open };
  return open;
}

function summary(accountId, address, pnl, positions, balance = null) {
  return {
    accountId: String(accountId),
    address,
    pnl: formatFixed(pnl, COLLATERAL_DECIMALS, 2),
    balance: balance === null ? null : formatFixed(balance, COLLATERAL_DECIMALS, 2),
    positions: positions.sort((a, b) => Number(b.value) - Number(a.value)),
  };
}

export function chainReader(rpcURL = process.env.MONAD_MAINNET_RPC || "https://rpc.monad.xyz") {
  const client = createPublicClient({ transport: http(rpcURL, { timeout: 10_000, batch: true }) });
  const read = (functionName, args) => client.readContract({ address: EXCHANGE, abi: EXCHANGE_VIEWS, functionName, args });

  return {
    async allPositions(market) {
      const out = [];
      let start = 0n;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const [rows, count, mark, valid] = await read("getPositionsV2", [BigInt(market.id), start, PAGE]);
        if (!valid) return { rows: out, complete: true };
        for (const row of rows.slice(0, Number(count))) out.push({ row, mark });
        const last = rows[Number(count) - 1];
        if (BigInt(count) < PAGE || !last || last.nextNodeId === 0n) return { rows: out, complete: true };
        start = last.nextNodeId;
      }
      return { rows: out, complete: false };
    },
    async accountById(id) {
      return read("getAccountById", [BigInt(id)]);
    },
    async accountByAddress(address) {
      return read("getAccountByAddr", [address]);
    },
    async tokenBalance(token, owner) {
      return client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [owner] });
    },
    async openPosition(perpId, accountId) {
      const [row, mark, valid] = await read("getPositionV2", [BigInt(perpId), BigInt(accountId)]);
      return row.lotLNS > 0n ? { row, mark: valid ? mark : row.pricePNS } : null;
    },
  };
}

/// Only a real revert means no Perpl account; viem also names a -32603 internal error a revert.
/// Anything else is a failed read, or auto-copy and alerts would see an empty book.
export function noAccount(error) {
  for (let cause = error; cause; cause = cause.cause) {
    const data = typeof cause.data === "string" ? cause.data : cause.data?.message;
    if (cause.code === 3 || /execution reverted/i.test(`${cause.details ?? cause.message ?? ""} ${data ?? ""}`)) return true;
  }
  return false;
}

async function trader(chain, book, address) {
  let account;
  try {
    account = await chain.accountByAddress(address);
  } catch (error) {
    if (noAccount(error)) return null;
    return { unreadable: true };
  }
  if (!account || account.accountId === 0n) return null;
  const ids = perpIdsFromBitmap(account.positions).filter((id) => book.has(id));
  let found;
  try {
    // `openPosition`, not `position`: a mark the venue would not price is not a close.
    found = await Promise.all(ids.map((id) => chain.openPosition(id, account.accountId)));
  } catch {
    return { unreadable: true };
  }
  let pnl = 0n;
  const positions = [];
  found.forEach((entry, index) => {
    if (!entry) return;
    pnl += BigInt(entry.row.pnlCNS);
    positions.push(describePosition(entry.row, entry.mark, book.get(ids[index])));
  });
  return summary(account.accountId, account.accountAddr, pnl, positions, account.balanceCNS);
}

const validAddress = (value) => /^0x[a-fA-F0-9]{40}$/.test(value);

async function styleSummary({ store, fetchImpl, account, stats, apiKey = process.env.ANTHROPIC_API_KEY }) {
  if (!apiKey || !store || stats.trades < 5) return null;
  const cacheKey = `hist:ai:${account}:${stats.trades}`;
  const cached = await store.get(cacheKey).catch(() => null);
  if (cached) return cached;
  try {
    const response = await fetchImpl("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: "claude-haiku-4-5",
        max_tokens: 120,
        system: "You describe a perpetual futures trader's style for a mobile trading app, in one or two short plain sentences (max 35 words). Use only the statistics given. No advice, no hype, no emojis, no numbers that are not in the data.",
        messages: [{ role: "user", content: JSON.stringify({
          trades: stats.trades, winRate: stats.winRate, profitFactor: stats.profitFactor, realisedAUSD: stats.realised,
          maxDrawdownAUSD: stats.maxDrawdown, averageHoldMinutes: stats.averageHoldSeconds && Math.round(stats.averageHoldSeconds / 60),
          averageLeverage: stats.averageLeverage, bestMarket: stats.bestMarket?.symbol, worstMarket: stats.worstMarket?.symbol,
          liquidations: stats.liquidations, tags: stats.tags,
        }) }],
      }),
    });
    if (!response.ok) return null;
    const text = (await response.json()).content?.find((part) => part.type === "text")?.text?.trim();
    if (text) await store.set(cacheKey, text, { ex: 24 * 3600 }).catch(() => {});
    return text ?? null;
  } catch {
    return null;
  }
}

/// What a wallet holds, in dollars, on the chains most wallets use: one read, enough to tell
/// a wallet with nothing in it from the one a person meant.
export async function walletValue(address, chain, { balances = walletBalances, timeoutMs = 5_000 } = {}) {
  const rows = await Promise.race([
    balances(address, chain === "solana" ? ["501"] : ["1", "8453", "56", "42161", "143"]),
    new Promise((resolve) => setTimeout(() => resolve(null), timeoutMs)),
  ]);
  return rows ? describeWallet(rows).portfolio : null;
}

export function createHandler({ chain = chainReader(), fetchImpl = fetch, store = redisStore(), ens = ensReader(), ensAddress = ensAddressReader(), portfolio = walletValue } = {}) {
  return async function handler(req, res) {
    const view = String(req.query.view || "top");

    if (view === "profile") {
      res.setHeader("Cache-Control", "private, no-store");
      if (req.method === "POST") {
        const outcome = req.body?.action === "delete"
          ? await deleteProfile(store, req.body)
          : await saveProfile(store, req.body ?? {});
        return res.status(outcome.status).json(outcome.body);
      }
      const address = String(req.query.address ?? "");
      if (!validAddress(address)) return res.status(400).json({ error: "A wallet address is required." });
      if (await isProfileHidden(store, address)) return res.status(200).json({ profile: null });
      return res.status(200).json({ profile: publicProfile(address, await readProfile(store, address)) });
    }
    if (view === "link") {
      if (req.method !== "POST") return res.status(405).json({ error: "POST required" });
      res.setHeader("Cache-Control", "private, no-store");
      const limit = await rateLimit({ store, tier: "expensive", ip: clientIp(req.headers ?? {}) });
      if (!limit.allowed) return res.status(429).json({ error: "Too many requests. Try again shortly." });
      const outcome = await saveLink(store, req.body ?? {});
      return res.status(outcome.status).json(outcome.body);
    }
    if (view === "profile-report") {
      if (req.method !== "POST") return res.status(405).json({ error: "POST required" });
      res.setHeader("Cache-Control", "private, no-store");
      const outcome = await report(store, { kind: "profile", ...(req.body ?? {}) });
      return res.status(outcome.status).json(outcome.body);
    }
    if (view === "avatar") {
      const address = String(req.query.address ?? "");
      if (!validAddress(address)) return res.status(400).json({ error: "A wallet address is required." });
      if (await isProfileHidden(store, address)) return res.status(404).json({ error: "No picture." });
      const stored = await readProfile(store, address);
      if (!stored?.image) return res.status(404).json({ error: "No picture." });
      res.setHeader("Cache-Control", "public, max-age=86400, immutable");
      res.setHeader("Content-Type", stored.type || "image/jpeg");
      return res.status(200).send(Buffer.from(stored.image, "base64"));
    }
    if (view === "nad") {
      const address = String(req.query.address ?? "");
      if (!validAddress(address)) return res.status(400).json({ error: "A wallet address is required." });
      try {
        res.setHeader("Cache-Control", "private, max-age=15");
        return res.status(200).json(await namesOf(address));
      } catch {
        return res.status(502).json({ error: "Nad Name Service could not be read right now." });
      }
    }
    if (view === "nad-name") {
      const label = cleanLabel(req.query.name);
      if (!label) return res.status(400).json({ error: "Names are 1–32 lower-case letters, digits and hyphens.", reason: "invalid" });
      try {
        res.setHeader("Cache-Control", "public, s-maxage=10, stale-while-revalidate=30");
        return res.status(200).json({ ...(await nameStatus(label, { fetchImpl })), registration: Boolean(process.env.NAD_REGISTER_URL) });
      } catch {
        return res.status(502).json({ error: "Nad Name Service could not be read right now." });
      }
    }
    if (view === "nad-calldata") {
      if (req.method !== "POST") return res.status(405).json({ error: "POST required" });
      const body = req.body ?? {};
      const label = cleanLabel(body.name);
      if (!label) return res.status(400).json({ error: "A valid name is required." });
      res.setHeader("Cache-Control", "private, no-store");
      if (body.kind === "records") {
        const built = setRecordsCalldata(label, body.records ?? {});
        return built ? res.status(200).json(built) : res.status(400).json({ error: "Nothing to write." });
      }
      if (body.kind === "primary") {
        if (!validAddress(String(body.address ?? ""))) return res.status(400).json({ error: "A wallet address is required." });
        return res.status(200).json(setPrimaryCalldata(label, body.address));
      }
      return res.status(400).json({ error: "Unknown write." });
    }
    if (view === "nad-register") {
      if (req.method !== "POST") return res.status(405).json({ error: "POST required" });
      const body = req.body ?? {};
      if (!validAddress(String(body.owner ?? ""))) return res.status(400).json({ error: "A wallet address is required." });
      res.setHeader("Cache-Control", "private, no-store");
      const outcome = await registerRequest(body, { fetchImpl });
      return res.status(outcome.status).json(outcome.body);
    }
    if (req.method !== "GET") return res.status(405).json({ error: "GET required" });

    if (view === "tag") {
      if (!store) return res.status(503).json({ error: "Profiles are not configured." });
      const outcome = await tagAvailability(store, String(req.query.q ?? "").slice(0, 40));
      res.setHeader("Cache-Control", "private, no-store");
      return res.status(outcome.status).json(outcome.body);
    }
    if (view === "lookup") {
      const query = String(req.query.q ?? "").trim().slice(0, 80);
      if (!query) return res.status(400).json({ error: "A name or address is required." });
      let found;
      try {
        found = await lookupCandidates(query, { fetchImpl, ensAddress, store });
      } catch (error) {
        if (!(error instanceof NameLookupUnavailable)) throw error;
        return res.status(503).json({ error: error.message });
      }
      if (!found.length) {
        res.setHeader("Cache-Control", "public, s-maxage=60");
        return res.status(404).json({ error: "No wallet answers to that name." });
      }
      // Several wallets can answer to one name: what each holds tells them apart.
      const candidates = found.length > 1
        ? (await Promise.all(found.slice(0, 6).map(async (c) => ({ ...c, portfolio: await portfolio(c.address, c.chain).catch(() => null) }))))
            .sort((a, b) => (b.portfolio ?? -1) - (a.portfolio ?? -1))
        : found;
      // The one address older apps read stays the one they always got: the Desk tag, else the
      // handle's first verified wallet. A send must not start landing somewhere new.
      const first = found.find((c) => c.source === "desk") ?? found.find((c) => c.source === "farcaster" && c.chain === "evm") ?? found[0];
      const many = candidates.length > 1 ? { candidates } : {};
      if (first.chain === "solana") {
        res.setHeader("Cache-Control", "public, s-maxage=60");
        return res.status(200).json({ query, address: first.address, name: first.name, via: first.source === "farcaster" ? "farcaster" : "sns", chain: "solana", ...many });
      }
      const identities = await resolveIdentities([first.address], { fetchImpl, chain, store, ens });
      const identity = identities[first.address] ?? null;
      if (identity && first.source !== "address" && first.source !== "farcaster" && first.source !== "desk") {
        identity.name = first.name ?? query.replace(/^@/, "");
        identity.source = first.source;
      }
      res.setHeader("Cache-Control", "public, s-maxage=300, stale-while-revalidate=3600");
      return res.status(200).json({ query, address: first.address, via: first.source, ...(first.solana ? { solana: first.solana } : {}), identity, ...many });
    }

    if (view === "identity") {
      const addresses = String(req.query.addresses ?? req.query.address ?? "")
        .split(",").map((value) => value.trim()).filter(Boolean);
      if (addresses.length === 0 || addresses.length > MAX_ADDRESSES || !addresses.every((value) => validAddress(value) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value))) {
        return res.status(400).json({ error: `Between 1 and ${MAX_ADDRESSES} wallet addresses are required.` });
      }
      const fresh = req.query.fresh === "1";
      const identities = await resolveIdentities(addresses, { fetchImpl, chain, store, ens, fresh });
      res.setHeader("Cache-Control", fresh ? "no-store" : "public, s-maxage=600, stale-while-revalidate=86400");
      return res.status(200).json({ identities });
    }

    if (view === "history" || view === "scores") {
      if (!store) return res.status(503).json({ error: "Trader history isn't configured on this server." });
      try {
        if (view === "scores") {
          const leaders = JSON.parse(await store.get("hist:leaders") ?? "[]").slice(0, 25);
          const accounts = await Promise.all(leaders.map((row) => chain.accountById(row.account).catch(() => null)));
          res.setHeader("Cache-Control", "public, s-maxage=300, stale-while-revalidate=900");
          return res.status(200).json({
            traders: leaders.map((row, index) => ({ ...row, address: accounts[index]?.accountAddr ?? row.address }))
              .filter((row) => row.address),
          });
        }
        const address = String(req.query.address ?? "");
        if (!validAddress(address)) return res.status(400).json({ error: "A wallet address is required." });
        const account = await chain.accountByAddress(address);
        if (!account || account.accountId === 0n) return res.status(200).json({ address, stats: null, trades: [] });
        const id = account.accountId.toString();
        const [shard, trades] = await store.mget([shardKey(shardOf(id)), tradesKey(id)]);
        const record = shard ? JSON.parse(shard)[id] : null;
        if (!record) return res.status(200).json({ address, accountId: id, stats: null, trades: [] });
        const stats = statistics(record);
        const ai = await styleSummary({ store, fetchImpl, account: id, stats });
        res.setHeader("Cache-Control", "public, s-maxage=120, stale-while-revalidate=600");
        return res.status(200).json({
          address, accountId: id, stats, summary: ai ?? describe(stats), summarySource: ai ? "ai" : "figures",
          trades: (trades ? JSON.parse(trades) : []).map(([time, market, long, entry, exit, pnl, hold, leverage, liquidated]) => ({
            time, market, side: long ? "long" : "short", entry, exit, pnl, holdSeconds: hold, leverage, liquidated: Boolean(liquidated),
          })),
        });
      } catch {
        return res.status(502).json({ error: "Trader history could not be read right now." });
      }
    }

    if (view === "signals") {
      if (!store) return res.status(503).json({ error: "Token signals aren't configured on this server." });
      const window = WINDOWS[String(req.query.window ?? "")] ? String(req.query.window) : DEFAULT_WINDOW;
      try {
        const signals = await cachedSignals({ store, window });
        res.setHeader("Cache-Control", "public, s-maxage=60, stale-while-revalidate=300");
        return res.status(200).json(signals);
      } catch {
        return res.status(502).json({ error: "Token signals could not be computed right now." });
      }
    }

    let book;
    try {
      book = await openMarkets(fetchImpl);
    } catch {
      return res.status(502).json({ error: "Perpl's market list is unavailable." });
    }

    try {
      if (view === "holders") {
        const symbol = String(req.query.market ?? "").trim().toUpperCase();
        const market = [...book.values()].find((entry) => String(entry.name).toUpperCase() === symbol);
        if (!market) return res.status(404).json({ error: "No open market by that name." });
        const page = await chain.allPositions(market);
        const described = page.rows
          .map(({ row, mark }) => ({ accountId: row.accountId, ...describePosition(row, mark, market) }))
          .sort((a, b) => Number(b.value) - Number(a.value));
        const shown = described.slice(0, HOLDERS);
        const accounts = await Promise.all(shown.map((holder) => chain.accountById(holder.accountId).catch(() => null)));
        const total = (side) => described.filter((h) => h.side === side).reduce((sum, h) => sum + Number(h.value), 0);
        res.setHeader("Cache-Control", "public, s-maxage=30, stale-while-revalidate=120");
        return res.status(200).json({
          observedAt: Date.now(), market: market.name, marketId: market.id, complete: page.complete,
          count: described.length, longValue: total("long").toFixed(2), shortValue: total("short").toFixed(2),
          holders: shown.map((holder, index) => ({ ...holder, accountId: String(holder.accountId), address: accounts[index]?.accountAddr ?? null })),
        });
      }

      if (view === "crowd") {
        const markets = [...book.values()];
        const pages = await Promise.all(markets.map((market) => chain.allPositions(market)));
        const rows = markets
          .map((market, index) => aggregateMarket(pages[index].rows, market, pages[index].complete))
          .filter((row) => row.traders > 0)
          .sort((a, b) => (Number(b.longValue) + Number(b.shortValue)) - (Number(a.longValue) + Number(a.shortValue)));
        const accounts = await Promise.all(rows.map((row) => chain.accountById(BigInt(row.biggest.accountId))));
        rows.forEach((row, index) => { row.biggest.address = accounts[index]?.accountAddr ?? null; });
        res.setHeader("Cache-Control", "public, s-maxage=60, stale-while-revalidate=300");
        return res.status(200).json({ observedAt: Date.now(), markets: rows });
      }

      if (view === "top") {
        const { value, stale } = await lastGood(store, "swr:traders-top", { freshMs: 60_000, keepS: 86_400 }, async () => {
          const scanned = await Promise.all([...book.values()].map(async (market) =>
            (await chain.allPositions(market)).rows.map(({ row, mark }) => ({
              accountId: row.accountId, raw: row, described: describePosition(row, mark, market),
            }))));
          const ranked = rankTraders(scanned.flat());
          const accounts = await Promise.all(ranked.map((entry) => chain.accountById(entry.accountId)));
          return {
            observedAt: Date.now(),
            traders: ranked.map((entry, index) =>
              summary(entry.accountId, accounts[index].accountAddr, entry.pnl, entry.positions)),
          };
        });
        res.setHeader("Cache-Control", stale ? "no-store" : "public, s-maxage=60, stale-while-revalidate=300");
        return res.status(200).json(stale ? { ...value, refreshing: true } : value);
      }

      if (view === "trader" || view === "following") {
        const addresses = String(req.query.addresses ?? req.query.address ?? "")
          .split(",").map((value) => value.trim()).filter(Boolean);
        if (addresses.length === 0 || addresses.length > MAX_FOLLOWED || !addresses.every(validAddress)) {
          return res.status(400).json({ error: `Between 1 and ${MAX_FOLLOWED} wallet addresses are required.` });
        }
        const traders = await Promise.all(addresses.map((address) => trader(chain, book, address)));
        // Private either way: the addresses are in the URL, so a shared cache would hold
        // one person's follow list.
        res.setHeader("Cache-Control", req.query.fresh === "1"
          ? "private, no-store" : "private, max-age=10");
        return res.status(200).json({
          observedAt: Date.now(),
          traders: traders.map((found, index) => found?.unreadable
            ? { address: addresses[index], accountId: null, positions: [], unreadable: true }
            : found ?? { address: addresses[index], accountId: null, positions: [] }),
        });
      }
      return res.status(400).json({ error: "Unknown view." });
    } catch {
      return res.status(502).json({ error: "Perpl mainnet could not be read right now." });
    }
  };
}

let defaultHandler;
export default function handler(req, res) {
  defaultHandler ??= createHandler();
  return defaultHandler(req, res);
}
