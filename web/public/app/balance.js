import { $, api, connectedWallet, fmtUsd } from "./app.js";
import { AUSD } from "./bets.js";

// The one balance, as the phone's Home adds it up: the dollars in the Solana wallet, what open
// perps on Jupiter and Phoenix would pay back, Phoenix's idle dollars, bets at their value and
// tokens bought here. Money still on the old Monad side counts too, unlabelled, so none of it
// goes missing. A part that can't be read keeps its last reading; with no reading at all the
// total waits rather than show a figure that is short.

const SOLANA_PARTS = ["side", "bets", "perps", "phoenix", "tokens"];
const MONAD_PARTS = ["wallet", "book"];
const empty = () => Object.fromEntries([...SOLANA_PARTS, ...MONAD_PARTS].map((k) => [k, null]));
const state = { ...empty(), owner: null, parts: [], at: 0, pending: null };

const sum = (...parts) => parts.reduce((total, n) => total + (Number.isFinite(n) ? n : 0), 0);
const positive = (rows, pick) => rows.reduce((total, row) => total + Math.max(0, Number(pick(row)) || 0), 0);

export function balances() {
  const known = state.parts.length > 0 && state.parts.every((k) => state[k] != null);
  return {
    wallet: state.wallet, side: state.side, book: state.book,
    bets: state.bets, perps: state.perps, phoenix: state.phoenix, tokens: state.tokens, known,
    /// What a perp or a bet can be paid from in the browser: the wallet's dollars move across
    /// by themselves when the other side is short.
    spendable: state.side != null || state.wallet != null ? sum(state.wallet, state.side) : null,
    total: known ? sum(...state.parts.map((k) => state[k])) : null,
  };
}

function paint() {
  const pill = $("#cash");
  if (!pill) return;
  const b = balances();
  pill.hidden = !connectedWallet() || !b.known;
  if (pill.hidden) return;
  $("#cash-total").textContent = fmtUsd(b.total);
  pill.title = [["Cash", sum(b.side, b.wallet)], ["In perps", sum(b.perps, b.phoenix, b.book)], ["In bets", b.bets], ["Tokens", b.tokens]]
    .filter(([, n]) => n > 0.004).map(([label, n]) => `${label}: ${fmtUsd(n)}`).join("\n");
}

async function read(who) {
  const evm = /^0x[0-9a-fA-F]{40}$/.test(who.address ?? "");
  const sol = who.solana;
  const get = (path, ttl = 2_000) => api(path, { ttl }).catch(() => null);
  const [bets, perps, phoenix, tokens, wallet, book] = await Promise.all([
    sol ? get(`/api/market-snapshot?view=bets&owner=${sol}`) : null,
    sol ? get(`/api/market-snapshot?view=perps&owner=${sol}`) : null,
    sol ? get(`/api/market-snapshot?view=phx-account&owner=${sol}`) : null,
    sol ? get(`/api/market-snapshot?view=meme-holdings&owner=${sol}`, 10_000) : null,
    evm ? import("./chain.js").then(({ ausdBalance }) => ausdBalance(`0x${AUSD}`, who.address)).then((raw) => Number(raw) / 1e6).catch(() => null) : null,
    evm ? get(`/api/traders?view=trader&address=${who.address}`, 8_000).then((out) => {
      const t = out?.traders?.[0];
      if (!t || t.unreadable) return null;
      if (t.accountId == null) return 0;
      const n = Number(t.balance);
      return Number.isFinite(n) ? n + positive(t.positions ?? [], (p) => Number(p.collateral) + Number(p.pnl)) : null;
    }) : null,
  ]);
  const open = (bets?.bets ?? []).filter((b) => !b.claimed);
  return {
    side: Number.isFinite(bets?.balance?.dollars) ? bets.balance.dollars : null,
    bets: bets?.balance ? positive(open, (b) => (b.claimable ? b.payout ?? b.value : b.value)) : null,
    perps: Array.isArray(perps?.positions) ? positive(perps.positions, (p) => p.value) : null,
    phoenix: phoenix && Array.isArray(phoenix.positions) ? (Number(phoenix.idle) || 0) + positive(phoenix.positions.filter((p) => p.isolated), (p) => p.value) : null,
    tokens: Array.isArray(tokens?.tokens) ? positive(tokens.tokens, (t) => t.value) : null,
    wallet: Number.isFinite(wallet) ? wallet : null,
    book,
  };
}

export async function refreshBalances() {
  const who = connectedWallet();
  const key = who ? `${who.address}:${who.solana ?? ""}` : null;
  if (key !== state.owner) {
    Object.assign(state, empty(), { owner: key });
    const evm = /^0x[0-9a-fA-F]{40}$/.test(who?.address ?? "");
    state.parts = who ? [...(who.solana ? SOLANA_PARTS : []), ...(evm ? MONAD_PARTS : [])] : [];
    paint();
  }
  if (!who) { document.dispatchEvent(new CustomEvent("balances", { detail: balances() })); return balances(); }
  if (state.pending) return state.pending;
  state.pending = (async () => {
    const out = await read(who);
    if (key !== state.owner) return;
    for (const [k, n] of Object.entries(out)) if (n != null) state[k] = n;
    state.at = Date.now();
  })().finally(() => { state.pending = null; paint(); document.dispatchEvent(new CustomEvent("balances", { detail: balances() })); });
  await state.pending;
  return balances();
}

export function startBalances() {
  document.addEventListener("wallet", () => refreshBalances());
  refreshBalances();
  setInterval(() => { if (!document.hidden && connectedWallet()) refreshBalances(); }, 30_000);
}
