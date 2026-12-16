import { esc } from "./app.js";

// Phoenix's order book, read straight from Phoenix (it answers browsers): the Phoenix page's
// own book, and the reference book on a Jupiter page, where trades fill at the oracle price.

const ROWS = 11;
const digits = (n) => (n >= 1000 ? 2 : n >= 1 ? 3 : n >= 0.01 ? 5 : 7);
const price = (n) => Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: digits(Math.abs(Number(n))) });
const amount = (n) => Number(n).toLocaleString("en-US", { maximumFractionDigits: n >= 100 ? 0 : n >= 1 ? 2 : 4 });

export async function readBook(symbol) {
  const response = await fetch(`https://perp-api.phoenix.trade/v1/view/orderbook/${encodeURIComponent(symbol)}`, { cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/// Asks over the spread and bids under it, each row's running total drawn behind it. `mid` is
/// the price shown in the middle; `note` a line under the book.
export function bookHTML(book, symbol, { mid = null, note = "" } = {}) {
  const asks = (book?.asks ?? []).slice(0, ROWS), bids = (book?.bids ?? []).slice(0, ROWS);
  if (!asks.length && !bids.length) return `<div class="bnote">The book is empty right now.</div>`;
  let run = 0;
  const askRows = asks.map(([p, sz]) => ({ p, sz, total: (run += sz) }));
  run = 0;
  const bidRows = bids.map(([p, sz]) => ({ p, sz, total: (run += sz) }));
  const most = Math.max(askRows.at(-1)?.total ?? 0, bidRows.at(-1)?.total ?? 0) || 1;
  const line = (r, kind) => `<div class="book2-row ${kind}"><i style="width:${((r.total / most) * 100).toFixed(1)}%"></i><span>${price(r.p)}</span><span>${amount(r.sz)}</span><span>${amount(r.total)}</span></div>`;
  const best = asks[0]?.[0], bid = bids[0]?.[0];
  const spread = best != null && bid != null ? best - bid : null;
  const middle = mid ?? (best != null && bid != null ? (best + bid) / 2 : best ?? bid);
  return `<div class="book2">
    <div class="book2-head"><span>Price</span><span>Size (${esc(symbol)})</span><span>Total</span></div>
    <div class="book2-side asks">${askRows.reverse().map((r) => line(r, "ask")).join("")}</div>
    <div class="book2-mid"><b>$${price(middle)}</b><span>${spread == null ? "" : `Spread ${price(spread)} (${((spread / ((best + bid) / 2)) * 100).toFixed(3)}%)`}</span></div>
    <div class="book2-side bids">${bidRows.map((r) => line(r, "bid")).join("")}</div>
    ${note ? `<div class="book2-note">${note}</div>` : ""}
  </div>`;
}
