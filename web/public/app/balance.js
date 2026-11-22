import { $, api, connectedWallet, fmtUsd } from "./app.js";
import { AUSD } from "./bets.js";

// What the account holds in dollars, wherever it sits: AUSD in the wallet, the dollars on
// the side that pays for perps and bets, and what is free on the order-book exchange. People
// see one balance; the parts are here for the pages that spend from one of them.

const state = { wallet: null, side: null, book: null, owner: null, at: 0, pending: null };

const sum = (...parts) => parts.reduce((total, n) => total + (Number.isFinite(n) ? n : 0), 0);

export function balances() {
  const known = [state.wallet, state.side, state.book].some((n) => n != null);
  return {
    wallet: state.wallet, side: state.side, book: state.book, known,
    /// What a perp or a bet can be paid from in the browser: the wallet's AUSD moves across
    /// by itself when the other side is short.
    spendable: known ? sum(state.wallet, state.side) : null,
    total: known ? sum(state.wallet, state.side, state.book) : null,
  };
}

function paint() {
  const pill = $("#cash");
  if (!pill) return;
  const { total, known, wallet, side, book } = balances();
  pill.hidden = !connectedWallet() || !known;
  if (pill.hidden) return;
  $("#cash-total").textContent = fmtUsd(total);
  pill.title = [["In your wallet", wallet], ["For perps and bets", side], ["On the order book", book]].filter(([, n]) => n > 0.004).map(([label, n]) => `${label}: ${fmtUsd(n)}`).join("\n");
}

export async function refreshBalances() {
  const who = connectedWallet();
  const key = who ? `${who.address}:${who.solana ?? ""}` : null;
  if (key !== state.owner) { state.wallet = state.side = state.book = null; state.owner = key; paint(); }
  if (!who) { document.dispatchEvent(new CustomEvent("balances", { detail: balances() })); return balances(); }
  if (state.pending) return state.pending;
  state.pending = (async () => {
    const evm = /^0x[0-9a-fA-F]{40}$/.test(who.address ?? "");
    const [wallet, side, book] = await Promise.all([
      evm ? import("./chain.js").then(({ ausdBalance }) => ausdBalance(`0x${AUSD}`, who.address)).then((raw) => Number(raw) / 1e6).catch(() => null) : null,
      who.solana ? fetch(`/api/market-snapshot?view=bets&owner=${who.solana}`, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).then((out) => out?.balance?.dollars ?? null).catch(() => null) : null,
      evm ? api(`/api/traders?view=trader&address=${who.address}`, { ttl: 8_000 }).then((out) => { const n = Number(out?.traders?.[0]?.balance); return Number.isFinite(n) ? n : null; }).catch(() => null) : null,
    ]);
    if (key === state.owner) {
      if (wallet != null) state.wallet = wallet;
      if (side != null) state.side = side;
      if (book != null) state.book = book;
      state.at = Date.now();
    }
  })().finally(() => { state.pending = null; paint(); document.dispatchEvent(new CustomEvent("balances", { detail: balances() })); });
  await state.pending;
  return balances();
}

export function startBalances() {
  document.addEventListener("wallet", () => refreshBalances());
  refreshBalances();
  setInterval(() => { if (!document.hidden && connectedWallet()) refreshBalances(); }, 20_000);
}
