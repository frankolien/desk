/// Tokenized stocks on Solana: Backed Finance's xStocks, bought and sold like any Solana token
/// (Jupiter swap, signed on the phone). Each xStock is backed one to one by the share it
/// tracks; xStocks are not offered to US persons.
///
/// Which tokens are the real ones comes from Backed's own list (api.backed.fi), never from a
/// name: Jupiter's search finds look-alikes such as "NVIDA xStcok". Price, the day's move and
/// how deep the market is come from Jupiter, and a stock too thin to trade is left out.

import { describeMints, tokenRow } from "./_solana-tokens.mjs";

export const BACKED = "https://api.backed.fi/api/v1/token";
/// The names people look for first, in this order before liquidity decides the rest.
export const POPULAR = [
  "SPYx", "QQQx", "NVDAx", "TSLAx", "AAPLx", "MSFTx", "GOOGLx", "AMZNx", "METAx", "COINx", "MSTRx", "HOODx",
  "CRCLx", "AMDx", "NFLXx", "PLTRx", "GMEx", "AVGOx", "ORCLx", "JPMx", "Vx", "MAx", "LLYx", "UNHx", "KOx",
  "PEPx", "WMTx", "XOMx", "CRWDx", "INTCx", "GLDx", "TQQQx", "MCDx", "CVXx", "BACx", "ABTx", "NKEx",
];
/// Below this much on Jupiter, a $50 buy moves the price too far.
export const MIN_LIQUIDITY = 20_000;

/// "NVIDIA xStock" → "NVIDIA"; "SP500 xStock" → "S&P 500".
export function companyName(name, symbol) {
  const plain = String(name ?? "").replace(/\s*xStock$/i, "").trim();
  if (symbol === "SPYx") return "S&P 500";
  if (symbol === "QQQx") return "Nasdaq 100";
  return plain || String(symbol ?? "").replace(/x$/, "");
}

/// Backed's xStocks with a Solana deployment, as { symbol, name, mint, logo }.
export function solanaStocks(list) {
  const out = new Map();
  for (const node of Array.isArray(list?.nodes) ? list.nodes : []) {
    if (node?.isTradingHalted) continue;
    const solana = (node?.deployments ?? []).find((d) => d?.network === "Solana" && /^svm:[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(d.address ?? "")));
    if (!solana || !node.symbol) continue;
    out.set(node.symbol, { symbol: node.symbol, name: companyName(node.name, node.symbol), mint: solana.address.slice(4), logo: /^https:\/\//.test(String(node.logo ?? "")) ? node.logo : null });
  }
  return out;
}

/// The stocks to show: the popular ones Backed lists on Solana that trade deep enough on
/// Jupiter, as the app's token rows, popular first.
export async function stockList({ fetchImpl = fetch } = {}) {
  const response = await fetchImpl(BACKED, { headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`backed ${response.status}`);
  const listed = solanaStocks(await response.json());
  const picked = POPULAR.map((symbol) => listed.get(symbol)).filter(Boolean);
  const priced = await describeMints(fetchImpl, picked.map((s) => s.mint));
  const rows = picked.flatMap((stock) => {
    const jupiter = priced.get(stock.mint);
    if (!jupiter || !(Number(jupiter.liquidity) >= MIN_LIQUIDITY) || !(Number(jupiter.usdPrice) > 0)) return [];
    const row = tokenRow(jupiter);
    // The token's own market cap is only what has been tokenized, not the company's: rows
    // show the company's name in its place.
    return [{ ...row, symbol: stock.symbol.replace(/x$/, ""), name: stock.name, logoURL: stock.logo ?? row.logoURL, marketCap: null, communityRecognized: true, kind: "stock", ticker: stock.symbol }];
  });
  if (!rows.length) throw new Error("No stocks priced right now");
  return rows;
}
