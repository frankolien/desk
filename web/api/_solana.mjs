import { SOLANA_WSOL, isSolanaAddress } from "./_chains.mjs";
import { NATIVE, applyMovement, emptyLedger, ledgerKey } from "./_ledger.mjs";

export const SOLANA = "501";
export { isSolanaAddress };
const STABLES = new Set([
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCdd7HKNVe6", // USDT
]);
/// Rent for a token account is 0.002 SOL; anything under this is rent or fees, not a payment.
const SOL_DUST = 5_000_000n;
const LEDGER_TTL_S = 30 * 24 * 3600;
export const PUBLIC_RPC = "https://api.mainnet-beta.solana.com";
/// Keeps no history: one signature per address, null for older transactions, and token
/// accounts by owner refused. It is asked only what it answers, and only when the main one is busy.
export const SPARE_RPC = "https://solana-rpc.publicnode.com";
export const SPARE_ANSWERS = new Set([
  "getLatestBlockhash", "getBalance", "getAccountInfo", "getMultipleAccounts", "getSignatureStatuses",
  "sendTransaction", "simulateTransaction", "getMinimumBalanceForRentExemption", "getSlot",
]);

async function call(fetchImpl, url, method, params) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  } catch (error) {
    throw Object.assign(new Error(`solana unreachable: ${error?.message ?? error}`), { busy: true });
  }
  if (response.status === 429 || response.status >= 500) throw Object.assign(new Error(`solana ${response.status}`), { busy: true });
  const body = await response.json();
  if (body.error) throw new Error(`solana ${body.error.code}: ${body.error.message}`);
  return body.result;
}

/// `SOLANA_RPC` when set (a paid endpoint), and only that. Otherwise Solana's own public
/// endpoint, which has history; when it is busy, a call that needs none tries the spare.
export function solanaRpc(url = process.env.SOLANA_RPC || null, fetchImpl = fetch) {
  return async function rpc(method, params) {
    if (url) return call(fetchImpl, url, method, params);
    try {
      return await call(fetchImpl, PUBLIC_RPC, method, params);
    } catch (error) {
      if (!error.busy || !SPARE_ANSWERS.has(method)) throw error;
      return call(fetchImpl, SPARE_RPC, method, params);
    }
  };
}

export function solanaMovement(wallet, signature, tx) {
  const meta = tx?.meta;
  if (!meta || meta.err) return null;
  const keys = (tx.transaction?.message?.accountKeys ?? []).map((key) => (typeof key === "string" ? { pubkey: key, signer: false } : key));
  const index = keys.findIndex((key) => key.pubkey === wallet);
  let lamports = index >= 0 ? BigInt(meta.postBalances?.[index] ?? 0) - BigInt(meta.preBalances?.[index] ?? 0) : 0n;
  if (index === 0 || keys[index]?.signer) lamports += BigInt(meta.fee ?? 0);

  const deltas = new Map();
  const tally = (rows, sign) => {
    for (const row of rows ?? []) {
      if (row.owner !== wallet || !row.mint) continue;
      const entry = deltas.get(row.mint) ?? { raw: 0n, after: 0n, decimals: Number(row.uiTokenAmount?.decimals ?? 0) };
      const amount = BigInt(row.uiTokenAmount?.amount ?? "0");
      entry.raw += sign * amount;
      if (sign > 0n) entry.after += amount;
      deltas.set(row.mint, entry);
    }
  };
  tally(meta.preTokenBalances, -1n);
  tally(meta.postTokenBalances, 1n);
  const wrapped = deltas.get(SOLANA_WSOL);
  if (wrapped) { lamports += wrapped.raw; deltas.delete(SOLANA_WSOL); }

  let paid = lamports < -SOL_DUST;
  let received = lamports > SOL_DUST;
  let stableDeltaUsd = 0;
  const inn = [];
  const out = [];
  for (const [token, { raw, after, decimals }] of deltas) {
    if (raw === 0n) continue;
    if (STABLES.has(token)) {
      stableDeltaUsd += Number(raw) / 10 ** decimals;
      if (raw < 0n) paid = true; else received = true;
      continue;
    }
    if (raw > 0n) inn.push({ token, raw, after, decimals }); else out.push({ token, raw: -raw, after, decimals });
  }
  if (inn.length === 0 && out.length === 0) return null;
  let kind;
  if (inn.length && out.length) kind = "swap";
  else if (inn.length) kind = paid ? "buy" : "received";
  else kind = received ? "sell" : "sent";
  return {
    hash: signature, block: Number(tx.slot ?? 0), time: Number(tx.blockTime ?? 0) * 1000, kind,
    paidNative: kind === "buy" && lamports < -SOL_DUST ? -lamports : 0n,
    receivedNative: kind === "sell" && lamports > SOL_DUST ? lamports : 0n, in: inn, out,
    // Stablecoin legs give an on-chain USD execution value when a new token has no
    // historical price candle. A fee/rent-only SOL change is not a quote.
    quoteUsd: ((kind === "buy" && stableDeltaUsd < 0) || (kind === "sell" && stableDeltaUsd > 0))
      ? Math.abs(stableDeltaUsd) : null,
  };
}

export function reconcile(ledger, leg) {
  const position = ledger.positions[leg.token];
  if (!position) return;
  const scale = 10 ** leg.decimals;
  const actual = Number(leg.after / BigInt(scale)) + Number(leg.after % BigInt(scale)) / scale;
  const known = position.holding + position.unpriced;
  if (actual > known + 1e-9) {
    position.unpriced += actual - known;
  } else if (actual < known - 1e-9) {
    let gone = known - actual;
    const fromUnpriced = Math.min(position.unpriced, gone);
    position.unpriced -= fromUnpriced;
    gone -= fromUnpriced;
    if (gone > 0 && position.holding > 0) {
      position.basis -= position.basis * Math.min(1, gone / position.holding);
      position.holding = Math.max(0, position.holding - gone);
    }
  }
}

export function solanaMetaReader({ store = null, fetchImpl = fetch, api = "" } = {}) {
  const memory = new Map([[NATIVE, { symbol: "SOL", decimals: 9 }]]);
  const learned = new Map();
  async function meta(token) {
    if (memory.has(token)) return memory.get(token);
    const key = `tk:${SOLANA}:${token}`;
    const cached = store ? await store.get(key).catch(() => null) : null;
    if (cached) {
      const value = JSON.parse(cached);
      memory.set(token, value);
      return value;
    }
    const decimals = learned.get(token);
    if (!Number.isInteger(decimals)) return null;
    let symbol = null;
    try {
      const response = await fetchImpl(`${api}/api/token-discovery?q=${encodeURIComponent(token)}`);
      const rows = response.ok ? (await response.json())?.tokens ?? [] : [];
      symbol = rows.find((row) => String(row.chainIndex) === SOLANA && row.contract === token)?.symbol ?? null;
    } catch {}
    const value = { symbol: symbol || `${token.slice(0, 4)}…${token.slice(-3)}`, decimals };
    memory.set(token, value);
    if (store && symbol) store.set(key, JSON.stringify(value), { ex: LEDGER_TTL_S }).catch(() => {});
    return value;
  }
  meta.learn = (token, decimals) => { if (!learned.has(token)) learned.set(token, decimals); };
  return meta;
}

export async function indexSolanaWallet(address, { store, rpc, price, meta, now = Date.now, deadline = Infinity, pageSize = 25, maxSignatures = 100, paceMs = 0 }) {
  if (!isSolanaAddress(address)) throw new Error("not a Solana address");
  const key = ledgerKey(address);
  const stored = await store.get(key);
  const ledger = stored ? JSON.parse(stored) : { ...emptyLedger(address), address, chainIndex: SOLANA, cursor: null };

  const signatures = [];
  let before = null;
  while (signatures.length < maxSignatures) {
    const page = await rpc("getSignaturesForAddress", [address, {
      limit: pageSize, ...(before ? { before } : {}), ...(ledger.cursor ? { until: ledger.cursor } : {}),
    }]);
    signatures.push(...(page ?? []));
    if (!ledger.cursor || !page || page.length < pageSize) break;
    before = page[page.length - 1].signature;
  }
  const pending = signatures.filter((entry) => !entry.err).reverse();

  let done = 0;
  let complete = true;
  for (const entry of pending) {
    if (now() >= deadline) { complete = false; break; }
    if (paceMs > 0 && done > 0) await new Promise((resolve) => setTimeout(resolve, paceMs));
    let tx = null;
    try {
      tx = await rpc("getTransaction", [entry.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]);
    } catch (error) {
      if (!/-32020|-32015/.test(error.message)) throw error;
    }
    const movement = tx ? solanaMovement(address, entry.signature, tx) : null;
    if (movement) {
      for (const leg of [...movement.in, ...movement.out]) meta.learn?.(leg.token, leg.decimals);
      const assetLegs = [...movement.in, ...movement.out];
      await applyMovement(ledger, movement, { price: async (token, time) => {
        const quoted = await price(token === NATIVE ? SOLANA_WSOL : token, time);
        if (quoted != null) return quoted;
        if (assetLegs.length !== 1 || assetLegs[0].token !== token) return null;
        let usd = movement.quoteUsd;
        if (usd == null && movement.kind === "buy" && movement.paidNative > 0n) {
          const solUsd = await price(SOLANA_WSOL, time);
          if (solUsd != null) usd = Number(movement.paidNative) / 1e9 * solUsd;
        }
        if (usd == null && movement.kind === "sell" && movement.receivedNative > 0n) {
          const solUsd = await price(SOLANA_WSOL, time);
          if (solUsd != null) usd = Number(movement.receivedNative) / 1e9 * solUsd;
        }
        const amount = Number(assetLegs[0].raw) / 10 ** assetLegs[0].decimals;
        return usd != null && usd > 0 && amount > 0 ? usd / amount : null;
      }, meta });
      for (const leg of [...movement.in, ...movement.out]) reconcile(ledger, leg);
    }
    ledger.cursor = entry.signature;
    done += 1;
  }
  ledger.indexedAt = now();
  await store.set(key, JSON.stringify(ledger), { ex: LEDGER_TTL_S });
  return { ledger, complete, behind: pending.length - done, pages: 1 };
}
