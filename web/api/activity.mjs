import { lastGood } from "./_swr.mjs";
import { redisStore } from "./_store.mjs";
import { walletResource } from "./_wallet-resource.mjs";
import { postMessage, readRoom } from "./_chat.mjs";
import { comment, counts, react, readComments, share } from "./_social.mjs";
import { verifyShare } from "./_pulse.mjs";
import { follow, graph, list as followList, openSession, suggested, tracked } from "./_follows.mjs";

import { block, device, inbox, pusher, reportMessage, send as sendMessage, thread } from "./_dm.mjs";
import { apnsClient } from "./_apns.mjs";

const SOCIAL_GETS = new Set(["social-comments", "social-graph", "social-follows", "social-suggested"]);
let sharedApns;
/// Apple's push connection, made once per instance and only when a message is sent.
const dmApns = () => (sharedApns === undefined ? (sharedApns = apnsClient()) : sharedApns);
import { act, authorized, overview, report } from "./_moderation.mjs";
import { HEARTBEAT_KEY, STABLE_SYMBOLS, ledgerKey, TRACKED_KEY, URGENT_KEY } from "./_ledger.mjs";
import { MOVES_KEPT, movesKey } from "./_watch.mjs";

const ETHERSCAN = "https://api.etherscan.io/v2/api";

export const NETWORKS = {
  testnet: { chainId: 10143, symbol: "MON" },
  mainnet: { chainId: 143, symbol: "MON" },
};

const COUNTERPARTIES = {
  "0x1964c32f0be608e7d29302aff5e61268e72080cc": "perpl",
  "0x34b6552d57a35a1d042ccae1951bd1c370112a6f": "perpl",
  "0xd236c18d274e54faccc3dd9dda4b27965a73ee6c": "faucet",
  "0x4cd00e387622c35bddb9b4c962c136462338bc31": "relay",
};

const validAddress = (value) => /^0x[a-fA-F0-9]{40}$/.test(value);
const validSolana = (value) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);

const PERP_KINDS = new Set(["opened", "added", "reduced", "flipped", "closed"]);
const MOVE_KINDS = new Set(["deposit", "withdraw", "sent", "received"]);

export function perpMoves(wallet, raw, now) {
  let rows;
  try { rows = JSON.parse(raw ?? "[]"); } catch { return []; }
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((row) => Number.isFinite(row?.time) && row.time <= now + 60_000 && row.time >= now - 14 * 86_400_000 && PERP_KINDS.has(row.kind))
    .slice(0, MOVES_KEPT)
    .map((row) => ({
      wallet, venue: "perpl", time: row.time, kind: row.kind, market: row.market, marketId: row.marketId, side: row.side,
      leverage: row.leverage ?? null, entry: row.entry ?? null, value: row.value ?? null, previousValue: row.previousValue ?? null,
    }));
}

export async function followingFeed(store, addresses, now = Date.now()) {
  const evm = addresses.filter((address) => address.startsWith("0x"));
  const [values, service] = await Promise.all([
    store.mget([...addresses.map(ledgerKey), ...evm.map(movesKey)]),
    store.mget([HEARTBEAT_KEY, "alerts:lastScan"]).catch(() => [null, null]),
  ]);
  const perps = evm.flatMap((address, index) => perpMoves(address, values[addresses.length + index], now))
    .sort((a, b) => b.time - a.time);
  let trackedCount = await store.scard(TRACKED_KEY);
  const pending = [];
  const stale = [];
  const events = [];
  const transfers = [];
  for (let index = 0; index < addresses.length; index += 1) {
    const address = addresses[index];
    let ledger;
    try { ledger = values[index] ? JSON.parse(values[index]) : null; } catch { ledger = null; }
    if (!ledger) {
      pending.push(address);
      if (trackedCount < 2_000) {
        await store.sadd(TRACKED_KEY, address);
        await store.sadd(URGENT_KEY, address);
        trackedCount += 1;
      }
      continue;
    }
    if (!Number.isFinite(ledger.indexedAt) || now - ledger.indexedAt > 10 * 60_000) {
      stale.push(address);
      await store.sadd(URGENT_KEY, address);
    }
    const chainIndex = address.startsWith("0x") ? "143" : "501";
    for (const trade of Array.isArray(ledger.trades) ? ledger.trades : []) {
      if (!Number.isFinite(trade.time) || trade.time > now + 60_000 || trade.time < now - 14 * 86_400_000) continue;
      if (!["buy", "sell"].includes(trade.side) || !Number.isFinite(trade.value) || trade.value <= 0) continue;
      // Ledgers written before money stopped counting as a position still carry these.
      if (STABLE_SYMBOLS.has(String(trade.symbol ?? "").toUpperCase())) continue;
      events.push({ wallet: address, chainIndex, time: trade.time, hash: trade.hash,
        token: trade.token, symbol: trade.symbol, side: trade.side,
        amount: trade.amount, value: trade.value, gain: trade.gain ?? null });
    }
    for (const move of Array.isArray(ledger.moves) ? ledger.moves : []) {
      if (!Number.isFinite(move.time) || move.time > now + 60_000 || move.time < now - 14 * 86_400_000) continue;
      if (!MOVE_KINDS.has(move.kind) || !move.symbol) continue;
      transfers.push({ wallet: address, chainIndex, time: move.time, hash: move.hash, kind: move.kind,
        token: move.token, symbol: move.symbol, amount: move.amount ?? null, value: move.value ?? null, counterparty: move.counterparty ?? null });
    }
  }
  events.sort((a, b) => b.time - a.time);
  transfers.sort((a, b) => b.time - a.time);
  let workerAt = null;
  try { workerAt = JSON.parse(service[0])?.at ?? null; } catch { /* no heartbeat */ }
  const scanAt = service[1] ? Date.parse(service[1]) : null;
  return { events: events.slice(0, 80), transfers: transfers.slice(0, 40), perps, pending, stale, observedAt: now,
    sync: {
      workerDelayed: !Number.isFinite(workerAt) || now - workerAt > 10 * 60_000,
      pushDelayed: !Number.isFinite(scanAt) || now - scanAt > 15 * 60_000,
    },
  };
}

export function formatUnits(raw, decimals) {
  if (!/^\d+$/.test(String(raw ?? "")) || !Number.isInteger(decimals) || decimals < 0) return null;
  const padded = String(raw).padStart(decimals + 1, "0");
  const whole = padded.slice(0, padded.length - decimals).replace(/^0+(?=\d)/, "");
  const fraction = decimals ? padded.slice(-decimals).replace(/0+$/, "") : "";
  return fraction ? `${whole}.${fraction}` : whole;
}

export function normalize({ address, native = [], tokens = [], nativeSymbol }) {
  const me = address.toLowerCase();
  const entries = [];
  const push = (row, symbol, decimals, contract) => {
    const from = String(row.from).toLowerCase();
    const to = String(row.to).toLowerCase();
    if (from !== me && to !== me) return;
    const direction = from === me ? "sent" : "received";
    const counterparty = direction === "sent" ? to : from;
    const amount = formatUnits(row.value, decimals);
    if (amount === null || amount === "0") return;
    entries.push({
      hash: row.hash,
      time: Number(row.timeStamp) * 1000,
      direction,
      counterparty,
      label: COUNTERPARTIES[counterparty] ?? null,
      symbol,
      amount,
      token: contract,
    });
  };
  for (const row of native) {
    if (row.isError === "1") continue;
    push(row, nativeSymbol, 18, null);
  }
  for (const row of tokens) {
    const decimals = Number(row.tokenDecimal);
    if (!row.tokenSymbol || !Number.isInteger(decimals)) continue;
    push(row, row.tokenSymbol, decimals, String(row.contractAddress).toLowerCase());
  }
  return entries.sort((a, b) => b.time - a.time).slice(0, 100);
}

async function list(fetchImpl, chainId, action, address, key) {
  const url = `${ETHERSCAN}?chainid=${chainId}&module=account&action=${action}&address=${address}`
    + `&page=1&offset=50&sort=desc&apikey=${key}`;
  const response = await fetchImpl(url);
  const body = await response.json();
  // "No transactions found" arrives as status 0 with an empty array, and is an answer.
  if (Array.isArray(body.result)) return body.result;
  throw new Error("etherscan");
}

export function createHandler(fetchImpl = fetch, key = () => process.env.ETHERSCAN_API_KEY, { store = redisStore(), wallet = walletResource } = {}) {
  return async function handler(req, res) {
    res.setHeader("Cache-Control", "private, no-store");
    if (req.query.view === "chat") {
      if (!store) return res.status(503).json({ error: "Live chat is not configured." });
      try {
        const outcome = req.method === "POST"
          ? await postMessage(store, req.body ?? {})
          : await readRoom(store, { market: req.query.market, install: req.query.install });
        return res.status(outcome.status).json(outcome.body);
      } catch {
        return res.status(502).json({ error: "The room could not be reached right now." });
      }
    }
    if (/^social/.test(String(req.query.view))) {
      if (!store) return res.status(503).json({ error: "The feed's reactions are not configured." });
      const view = String(req.query.view), body = req.body ?? {}, q = req.query;
      if (SOCIAL_GETS.has(view) !== (req.method === "GET")) return res.status(405).json({ error: "Wrong method." });
      res.setHeader("Cache-Control", "private, no-store");
      try {
        const outcome = view === "social" ? await counts(store, body)
          : view === "social-react" ? await react(store, body)
          : view === "social-comments" ? await readComments(store, { post: q.post })
          : view === "social-comment" ? await comment(store, body)
          : view === "social-share" ? await share(store, body, { verify: (args) => verifyShare({ fetchImpl, ...args }) })
          : view === "social-session" ? await openSession(store, body)
          : view === "social-follow" ? await follow(store, body)
          : view === "social-tracked" ? await tracked(store, body)
          : view === "social-graph" ? await graph(store, { address: q.address, viewer: q.viewer })
          : view === "social-follows" ? await followList(store, { address: q.address, list: q.list, q: q.q, viewer: q.viewer })
          : view === "social-suggested" ? await suggested(store, { viewer: q.viewer })
          : view === "social-dm-send" ? await sendMessage(store, body, { push: pusher(store, dmApns()) })
          : view === "social-dm-thread" ? await thread(store, body)
          : view === "social-dm-inbox" ? await inbox(store, body)
          : view === "social-dm-block" ? await block(store, body)
          : view === "social-dm-report" ? await reportMessage(store, body)
          : view === "social-dm-device" ? await device(store, body)
          : { status: 404, body: { error: "Not found." } };
        return res.status(outcome.status).json(outcome.body);
      } catch {
        return res.status(502).json({ error: "The feed could not be reached right now." });
      }
    }
    if (req.query.view === "chat-report") {
      if (req.method !== "POST") return res.status(405).json({ error: "POST required" });
      const outcome = await report(store, { kind: "message", ...(req.body ?? {}) });
      return res.status(outcome.status).json(outcome.body);
    }
    if (req.query.view === "moderation") {
      if (!authorized(req)) return res.status(401).json({ error: "Unauthorized." });
      if (!store) return res.status(503).json({ error: "Moderation is not configured." });
      if (req.method === "POST") {
        const outcome = await act(store, req.body ?? {});
        return res.status(outcome.status).json(outcome.body);
      }
      return res.status(200).json(await overview(store));
    }
    if (req.method !== "GET") return res.status(405).json({ error: "GET required" });
    const address = String(req.query.address || "");

    if (req.query.view === "feed") {
      const raw = String(req.query.addresses || "");
      const addresses = [...new Set(raw.split(",").filter(Boolean).map((value) => value.startsWith("0x") ? value.toLowerCase() : value))];
      if (!addresses.length || addresses.length > 25 || raw.length > 1_200
          || addresses.some((value) => !validAddress(value) && !validSolana(value))) {
        return res.status(400).json({ error: "Supply 1–25 valid wallet addresses." });
      }
      if (!store) return res.status(503).json({ error: "Wallet feed is not configured." });
      try { return res.status(200).json(await followingFeed(store, addresses)); }
      catch { return res.status(502).json({ error: "Following activity could not be read right now." }); }
    }

    if (req.query.view === "wallet") {
      if (!validAddress(address) && !validSolana(address)) return res.status(400).json({ error: "A wallet address is required." });
      try {
        const chainIndex = String(req.query.chainIndex || "143");
        const contract = String(req.query.contract || "");
        const keyed = address.startsWith("0x") ? address.toLowerCase() : address;
        const { value: body, stale, ageMs } = await lastGood(store, `wr:${keyed}:${chainIndex}:${contract.toLowerCase()}`,
          { freshMs: (held) => (held?.ledger?.status === "indexing" ? 5_000 : 30_000), keepS: 86_400 },
          () => wallet(address, { chainIndex, contract, store, fetchImpl }));
        // A held answer goes out at once; the edge must not keep it, so the app's second ask gets the rebuilt one.
        res.setHeader("Cache-Control", stale ? "no-store" : "public, s-maxage=30, stale-while-revalidate=300");
        return res.status(200).json(stale ? { ...body, refreshing: true, ageMs } : body);
      } catch (error) {
        return res.status(502).json({ error: "The wallet could not be read right now.", detail: error.message });
      }
    }

    const network = NETWORKS[String(req.query.network || "")];
    if (!validAddress(address) || !network) {
      return res.status(400).json({ error: "A wallet address and network are required." });
    }
    const apiKey = key();
    if (!apiKey) return res.status(503).json({ error: "Activity is not configured.", reason: "not-configured" });
    try {
      const [native, tokens] = await Promise.all([
        list(fetchImpl, network.chainId, "txlist", address, apiKey),
        list(fetchImpl, network.chainId, "tokentx", address, apiKey),
      ]);
      return res.status(200).json({
        entries: normalize({ address, native, tokens, nativeSymbol: network.symbol }),
      });
    } catch {
      return res.status(502).json({ error: "Activity could not be read right now." });
    }
  };
}

export default createHandler();
