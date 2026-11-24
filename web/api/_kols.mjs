/// Known traders on Solana by name, with their X handle and picture, from Solana Tracker's list
/// of KOL wallets (GET /v2/pnl/leaderboard/kols, header x-api-key). Without a key nothing is
/// asked and every wallet keeps whatever name it has elsewhere.
///
/// The whole list is read once a day into one Redis hash, wallet to identity, so looking up a
/// page of wallets is one HMGET.

import { waitUntil } from "@vercel/functions";

export const KOLS_API = "https://data.solanatracker.io/v2/pnl/leaderboard/kols";
const HASH = "kols:solana";
const FRESH = "kols:solana:at";
const LOCK = "kols:solana:reading";
const DAY = 86_400;
const PAGES = 20;

/// "@@Cupseyy" → "Cupseyy"; a name cut short with "..." keeps what is there.
export function kolOf(row) {
  const identity = row?.identity ?? {};
  const wallet = String(row?.wallet ?? "");
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(wallet)) return null;
  const name = String(identity.name ?? "").replace(/\.{3}$|…$/, "").trim() || null;
  const x = String(identity.twitter ?? "").replace(/^@+/, "").trim() || null;
  const avatar = /^https:\/\//.test(String(identity.avatar ?? "")) ? String(identity.avatar) : null;
  if (!name && !x) return null;
  return { wallet, name: name ?? `@${x}`, x, avatar };
}

/// Every KOL Solana Tracker lists, page by page.
export async function readKols({ fetchImpl = fetch, key }) {
  const found = [];
  let cursor = null;
  for (let page = 0; page < PAGES; page += 1) {
    const url = `${KOLS_API}?limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const response = await fetchImpl(url, { headers: { "x-api-key": key, accept: "application/json" } });
    if (!response.ok) { if (page === 0) throw new Error(`kols ${response.status}`); break; }
    const json = await response.json();
    for (const row of Array.isArray(json?.traders) ? json.traders : []) { const kol = kolOf(row); if (kol) found.push(kol); }
    cursor = json?.pagination?.hasMore ? json.pagination.nextCursor : null;
    if (!cursor) break;
  }
  return found;
}

async function refresh(store, { fetchImpl, key }) {
  const kols = await readKols({ fetchImpl, key });
  if (!kols.length) return 0;
  for (let i = 0; i < kols.length; i += 200) {
    const pairs = kols.slice(i, i + 200).flatMap((k) => [k.wallet, JSON.stringify({ name: k.name, x: k.x, avatar: k.avatar })]);
    await store.pipeline([["HSET", HASH, ...pairs]]);
  }
  await store.set(FRESH, String(Date.now()), { ex: DAY });
  return kols.length;
}

/// Names for Solana wallets that are known traders, as a Map. The list is read again once a day:
/// waited for the first time, in the background after that.
export async function kolNames(store, addresses, { fetchImpl = fetch, key = process.env.SOLANA_TRACKER_API_KEY, background = waitUntil } = {}) {
  const out = new Map();
  const wallets = addresses.filter((a) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a));
  if (!store || !key || !wallets.length) return out;
  const fresh = await store.get(FRESH).catch(() => null);
  if (!fresh && await store.set(LOCK, "1", { nx: true, ex: 300 }).catch(() => false)) {
    const work = refresh(store, { fetchImpl, key }).catch((error) => { console.warn(`kols: ${error.message}`); return 0; }).finally(() => store.del(LOCK).catch(() => {}));
    const had = Number(await store.pipeline([["HLEN", HASH]]).then((r) => r[0]).catch(() => 0));
    if (had > 0) { try { background(work); } catch {} } else await work;
  }
  const values = await store.hmget(HASH, ...wallets).catch(() => []);
  wallets.forEach((wallet, i) => { try { if (values[i]) out.set(wallet, JSON.parse(values[i])); } catch {} });
  return out;
}
