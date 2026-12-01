/// Deposit from any chain: each wallet gets one reusable Relay deposit address per address
/// family. The EVM address takes the solver currencies of every EVM chain Relay supports
/// (Relay watches all of them for an EVM deposit address); the Solana one takes SOL and USDT.
/// Nothing is signed: the person just sends.
///
/// Where it lands: given the account's own Solana address (`to`), as USDC there, which is where
/// the balance lives and every Solana trade spends from. Without one (an app from before
/// 1 Dec 2026), as AUSD on Monad with a little MON for fees, as it always did.
///
/// Refunds (a fill that fails, or a deposit too small to cover its fees): on EVM chains to the
/// wallet's own address on the chain it came from, which works for exchange withdrawals and
/// which Desk can sell from gaslessly; on Solana to whoever sent it.

export const MONAD = 143;
export const SOLANA = 792703809;
export const AUSD = "0x00000000efe302beaa2b3e6e1b18d08d69a9012a";
export const SOLANA_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const RELAY = "https://api.relay.link";
const SOLANA_SENDER = "11111111111111111111111111111111";
/// Each deposit also delivers $0.10 of MON, about 7 MON: far past the 0.05 Desk asks for.
export const TOPUP_USD_RAW = "100000";
/// The address is reusable and Relay names no expiry; a year bounds a stale one.
const KEEP_S = 365 * 86_400;

/// The quote each address is made from. Relay fills later deposits with this quote's
/// destination and fee settings, whatever chain or supported token they arrive as.
export const FAMILIES = {
  evm: { chainId: 8453, currency: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", amount: "10000000", refundTo: (wallet) => wallet },
  solana: { chainId: SOLANA, currency: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", amount: "10000000", refundTo: () => SOLANA_SENDER },
};

const evm = (value) => /^0x[a-fA-F0-9]{40}$/.test(String(value ?? ""));
const solana = (value) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(value ?? ""));
const key = (family, wallet, to = null) => (to ? `deposit2:${family}:${wallet.toLowerCase()}:${to}` : `deposit1:${family}:${wallet.toLowerCase()}`);
const headers = (apiKey) => ({ "content-type": "application/json", ...(apiKey ? { "x-api-key": apiKey } : {}) });

/// What an address is made from: to `to` as USDC on Solana when given, else to the wallet as
/// AUSD on Monad.
export function quoteBody(family, wallet, to = null) {
  const origin = FAMILIES[family];
  const common = {
    user: family === "evm" ? wallet : SOLANA_SENDER,
    originChainId: origin.chainId,
    originCurrency: origin.currency,
    amount: origin.amount,
    tradeType: "EXACT_INPUT",
    refundTo: origin.refundTo(wallet),
    useDepositAddress: true,
  };
  if (to) {
    // SOL sent on Solana is swapped to USDC on Solana; USDC on Solana is sent to `to` itself.
    const currency = family === "solana" ? SOLANA_SENDER : origin.currency;
    return { ...common, originCurrency: currency, destinationChainId: SOLANA, destinationCurrency: SOLANA_USDC, recipient: to };
  }
  return { ...common, destinationChainId: MONAD, destinationCurrency: AUSD, recipient: wallet, topupGas: true, topupGasAmount: TOPUP_USD_RAW };
}

async function makeAddress({ fetchImpl, family, wallet, to, apiKey }) {
  let quote;
  try {
    const response = await fetchImpl(`${RELAY}/quote/v2`, { method: "POST", headers: headers(apiKey), body: JSON.stringify(quoteBody(family, wallet, to)) });
    quote = await response.json();
    if (!response.ok) return { status: 502, body: { error: quote?.message || "Relay could not make a deposit address.", reason: "unavailable" } };
  } catch {
    return { status: 502, body: { error: "Relay could not be reached.", reason: "unreachable" } };
  }
  const address = quote?.steps?.[0]?.depositAddress;
  const valid = family === "evm" ? evm(address) : solana(address);
  // The address must deliver where it was asked to, as what it was asked for: anything else is not kept.
  const out = quote?.details?.currencyOut?.currency;
  const recipient = String(quote?.details?.recipient ?? "");
  const lands = to
    ? out?.chainId === SOLANA && String(out?.address) === SOLANA_USDC && (!recipient || recipient === to)
    : out?.chainId === MONAD && String(out?.address).toLowerCase() === AUSD && (!recipient || recipient.toLowerCase() === wallet.toLowerCase());
  if (!valid || !lands) return { status: 502, body: { error: "Relay returned a deposit address Desk cannot use.", reason: "unavailable" } };
  return { status: 200, body: { family, address, wallet: wallet.toLowerCase(), ...(to ? { to, lands: "solana" } : { lands: "monad" }), createdAt: Date.now() } };
}

/// The wallet's deposit address for a family, made once and then kept. With `to`, money lands
/// there as USDC on Solana; if Relay won't make that address (a Solana-to-Solana swap needs the
/// API key), it falls back to the Monad address, which still counts in the same balance.
export async function depositAddress({ store, fetchImpl = fetch, wallet, family, to = null, apiKey = process.env.RELAY_API_KEY }) {
  if (!evm(wallet)) return { status: 400, body: { error: "A wallet address is required.", reason: "invalid" } };
  if (!FAMILIES[family]) return { status: 400, body: { error: "Deposits come from EVM chains or Solana.", reason: "invalid" } };
  if (to != null && to !== "" && !solana(to)) return { status: 400, body: { error: "A Solana address is required.", reason: "invalid" } };
  if (!store) return { status: 503, body: { error: "Deposits are not configured.", reason: "unavailable" } };
  const target = to || null;
  const kept = async (k) => { const held = await store.get(k).catch(() => null); try { return held ? JSON.parse(held) : null; } catch { return null; } };
  const held = await kept(key(family, wallet, target));
  if (held) return { status: 200, body: held };
  let out = await makeAddress({ fetchImpl, family, wallet, to: target, apiKey });
  if (out.status !== 200 && target) {
    const old = await kept(key(family, wallet));
    if (old) return { status: 200, body: old };
    out = await makeAddress({ fetchImpl, family, wallet, to: null, apiKey });
    if (out.status === 200) await store.set(key(family, wallet), JSON.stringify(out.body), { ex: KEEP_S }).catch(() => {});
    return out;
  }
  if (out.status === 200) await store.set(key(family, wallet, target), JSON.stringify(out.body), { ex: KEEP_S }).catch(() => {});
  return out;
}

const PHASES = { success: "arrived", refund: "refunded", refunded: "refunded", failure: "failed" };

/// One deposit as the app shows it: what was sent from where, what arrived, and how far along.
export function summarizeDeposit(request) {
  const route = request?.data?.route?.actual ?? request?.data?.route?.quoted ?? {};
  const sent = route.origin?.inputCurrency ?? {};
  const arrived = route.destination?.outputCurrency ?? {};
  const created = Date.parse(request?.createdAt ?? "") || null;
  return {
    id: String(request?.id ?? ""),
    phase: PHASES[request?.status] ?? "pending",
    sent: { symbol: String(sent.currency?.symbol ?? ""), chainId: sent.currency?.chainId ?? null, amount: sent.amountFormatted ?? null, usd: sent.amountUsd ?? null },
    arrived: request?.status === "success" ? { symbol: String(arrived.currency?.symbol ?? "AUSD"), amount: arrived.amountFormatted ?? null } : null,
    depositTx: request?.depositAddress?.depositTxHash ?? request?.data?.inTxs?.[0]?.txHash ?? null,
    fillTx: Array.isArray(request?.data?.outTxs) ? request.data.outTxs.at(-1)?.txHash ?? null : null,
    createdAt: created,
  };
}

/// Recent deposits to a wallet's addresses (the Solana-landing one and the older Monad one),
/// newest first, pending ones included.
export async function depositActivity({ store, fetchImpl = fetch, wallet, family, to = null, apiKey = process.env.RELAY_API_KEY }) {
  if (!evm(wallet) || !FAMILIES[family]) return { status: 400, body: { error: "A wallet address is required.", reason: "invalid" } };
  if (!store || !apiKey) return { status: 503, body: { error: "Deposits are not configured.", reason: "unavailable" } };
  const keys = [key(family, wallet), ...(to && solana(to) ? [key(family, wallet, to)] : [])];
  const addresses = [];
  for (const k of keys) {
    const held = await store.get(k).catch(() => null);
    try { const address = held ? JSON.parse(held).address : null; if (address && !addresses.includes(address)) addresses.push(address); } catch {}
  }
  if (!addresses.length) return { status: 200, body: { deposits: [] } };
  try {
    const all = [];
    for (const address of addresses) {
      const query = new URLSearchParams({ depositAddress: address, includePendingRequests: "true", sortBy: "createdAt", sortDirection: "desc", limit: "10" });
      const response = await fetchImpl(`${RELAY}/requests/v3?${query}`, { headers: headers(apiKey) });
      if (!response.ok) return { status: 502, body: { error: "Relay status is unavailable.", reason: "unavailable" } };
      const body = await response.json();
      // A regenerated fill leaves the old request behind; only the one that owns it is shown.
      all.push(...(Array.isArray(body?.requests) ? body.requests : []).filter((r) => !r?.supersededByRequestId));
    }
    const deposits = all.map(summarizeDeposit).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)).slice(0, 10);
    return { status: 200, body: { deposits } };
  } catch {
    return { status: 502, body: { error: "Relay status is unavailable.", reason: "unavailable" } };
  }
}
