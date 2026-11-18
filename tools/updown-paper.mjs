#!/usr/bin/env node
// Paper-trades Bitcoin Up or Down live, with no money: follows every 5- and 15-minute window,
// prices it with the fair-odds model (web/api/_fairodds.mjs), "buys" at the real order book's
// asks and "sells" at its bids, net of Jupiter's 2% and Polymarket's taker fee, then checks
// each window against Polymarket's own result.
//
//   node tools/updown-paper.mjs run        follow live windows until stopped (Ctrl-C)
//   node tools/updown-paper.mjs report     win rate, profit and calibration so far
//
// Records go to ~/.desk-paper (or $DESK_PAPER) as JSON lines: ticks, trades and results.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { edge, fairUp, polymarketRate, proceeds, volatility } from "../web/api/_fairodds.mjs";

const DATA = process.env.DESK_PAPER ?? path.join(os.homedir(), ".desk-paper");
const GAMMA = "https://gamma-api.polymarket.com";
const CLOB = "https://clob.polymarket.com";
const SITE = "https://polymarket.com";
const WINDOWS = { "5m": { seconds: 300, variant: "fiveminute" }, "15m": { seconds: 900, variant: "fifteen" } };
const STAKE = 10;
const TICK_MS = 5_000;

fs.mkdirSync(DATA, { recursive: true });
const append = (file, record) => fs.appendFileSync(path.join(DATA, file), JSON.stringify(record) + "\n");
const readLines = (file) => {
  try { return fs.readFileSync(path.join(DATA, file), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const iso = (s) => new Date(s * 1000).toISOString().replace(".000Z", "Z");
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const list = (v) => { try { const out = typeof v === "string" ? JSON.parse(v) : v; return Array.isArray(out) ? out : []; } catch { return []; } };

async function get(url, timeout = 6_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const r = await fetch(url, { signal: controller.signal, headers: { accept: "application/json" } });
    if (!r.ok) throw new Error(`${r.status} ${url}`);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

// MARK: The oracle, second by second

const prices = new Map(); // unix second -> price
function remember(ms, value) {
  const s = Math.floor(ms / 1000);
  if (value > 0) prices.set(s, value);
  if (prices.size > 4_000) for (const k of [...prices.keys()].slice(0, 500)) prices.delete(k);
}
function feed() {
  const ws = new WebSocket("wss://ws-live-data.polymarket.com");
  let alive = Date.now();
  ws.onopen = () => ws.send(JSON.stringify({ action: "subscribe", subscriptions: [{ topic: "crypto_prices_chainlink", type: "*", filters: JSON.stringify({ symbol: "btc/usd" }) }] }));
  ws.onmessage = (m) => {
    alive = Date.now();
    let body;
    try { body = JSON.parse(String(m.data)); } catch { return; }
    const p = body?.payload;
    if (Array.isArray(p?.data)) for (const d of p.data) remember(d.timestamp, num(d.value));
    else if (p?.timestamp) remember(p.timestamp, num(p.value));
  };
  const watchdog = setInterval(() => { if (Date.now() - alive > 20_000) ws.close(); }, 5_000);
  ws.onclose = () => { clearInterval(watchdog); setTimeout(feed, 2_000); };
  ws.onerror = () => {};
}
const sorted = () => [...prices.entries()].sort((a, b) => a[0] - b[0]);
const latest = () => { const all = sorted(); return all.length ? all[all.length - 1] : null; };
function averageBetween(from, to) {
  const inside = sorted().filter(([s]) => s > from && s <= to).map(([, p]) => p);
  return inside.length ? inside.reduce((a, b) => a + b, 0) / inside.length : null;
}

// MARK: Books

function book(raw) {
  const side = (rows) => (Array.isArray(rows) ? rows : []).map((r) => ({ price: num(r.price), size: num(r.size) })).filter((r) => r.price > 0 && r.size > 0);
  return { bids: side(raw?.bids).sort((a, b) => b.price - a.price), asks: side(raw?.asks).sort((a, b) => a.price - b.price) };
}
/// Spends `stake` up the asks, fees included. Returns the shares and the average price paid.
function buyWalk(asks, stake, rate) {
  let left = stake, shares = 0, paid = 0;
  for (const { price, size } of asks) {
    const perShare = price * 1.02 + rate * price * (1 - price);
    const take = Math.min(size, left / perShare);
    shares += take; paid += take * price; left -= take * perShare;
    if (left <= 1e-9) break;
  }
  return left > 0.01 ? null : { shares, average: paid / shares };
}
/// Sells `shares` down the bids, fees taken off.
function sellWalk(bids, shares) {
  let left = shares, got = 0;
  for (const { price, size } of bids) {
    const take = Math.min(size, left);
    got += take * price; left -= take;
    if (left <= 1e-9) break;
  }
  return left > 1e-6 ? null : got / shares;
}

// MARK: Strategies

/// Each enters a window once. `exit` (optional) decides on a sale while the bet runs.
const STRATEGIES = [
  {
    name: "value", note: "model beats the ask by 5c a dollar after fees, any time, held",
    enter: (s) => s.left >= 30 && s.left <= s.length - 20 && pickBest(s, 0.05),
  },
  {
    name: "value+exit", note: "same entries, sold when the bid pays more than holding is worth",
    enter: (s) => s.left >= 30 && s.left <= s.length - 20 && pickBest(s, 0.05),
    exit: (s, held) => sellBeatsHold(s, held, 0.02),
  },
  {
    name: "late-fav", note: "last 75s, side at 80-97c the model still rates higher after fees",
    enter: (s) => s.left >= 15 && s.left <= 75 && pickBest(s, 0.01, (side) => side.ask >= 0.8 && side.ask <= 0.97),
  },
  {
    name: "crowd-fav", note: "control, no model: at 60s left buy whichever side is at 85c or more",
    enter: (s) => {
      if (s.left > 60 || s.left < 20) return null;
      const side = [s.up, s.down].filter((x) => x.ask != null).sort((a, b) => b.ask - a.ask)[0];
      return side && side.ask >= 0.85 ? side.name : null;
    },
  },
];
function pickBest(s, minimum, allow = () => true) {
  let best = null;
  for (const side of [s.up, s.down]) {
    if (side.ask == null || side.p == null || !allow(side)) continue;
    const e = edge(side.p, side.ask, s.rate);
    if (e != null && e >= minimum && (!best || e > best.e)) best = { name: side.name, e };
  }
  return best?.name ?? null;
}
function sellBeatsHold(s, held, margin) {
  const side = s[held.side];
  if (side.p == null || !s.books[held.side].bids.length) return false;
  const average = sellWalk(s.books[held.side].bids, held.shares);
  if (average == null) return false;
  const now = proceeds(held.shares, average, s.rate);
  return now > held.shares * side.p + margin * held.stake;
}

// MARK: Following windows

const open = new Map(); // `${w}:${start}` -> window state

async function windowFor(w, start) {
  const key = `${w}:${start}`;
  if (open.has(key)) return open.get(key);
  const slug = `btc-updown-${w}-${start}`;
  const rows = await get(`${GAMMA}/events?slug=${slug}`);
  const market = rows?.[0]?.markets?.[0];
  const tokens = list(market?.clobTokenIds).map(String);
  if (tokens.length !== 2) return null;
  const state = { key, w, start, end: start + WINDOWS[w].seconds, slug, tokens, beat: null, held: new Map(), entered: new Set(), settling: false };
  open.set(key, state);
  return state;
}

async function beatFor(state) {
  if (state.beat) return state.beat;
  const q = new URLSearchParams({ symbol: "BTC", eventStartTime: iso(state.start), variant: WINDOWS[state.w].variant, endDate: iso(state.end) });
  const body = await get(`${SITE}/api/crypto/crypto-price?${q}`, 4_000).catch(() => null);
  const beat = num(body?.openPrice);
  if (beat > 0) state.beat = beat;
  return state.beat;
}

async function tick(w) {
  const now = Date.now() / 1000;
  const length = WINDOWS[w].seconds;
  const start = Math.floor(now / length) * length;
  const state = await windowFor(w, start);
  if (!state) return;
  const beat = await beatFor(state);
  const last = latest();
  const sigma = volatility(sorted().filter(([s]) => s > now - 900));
  if (!beat || !last || sigma == null) return;
  const left = state.end - now;
  const fixed = left < 60 ? averageBetween(state.end - 60, now) : null;
  const pUp = fairUp({ price: last[1], beat, left, sigma, fixed });
  const [upBook, downBook] = await Promise.all(state.tokens.map((t) => get(`${CLOB}/book?token_id=${t}`, 3_000).then(book).catch(() => ({ bids: [], asks: [] }))));
  const top = (b) => ({ bid: b.bids[0]?.price ?? null, ask: b.asks[0]?.price ?? null });
  const s = {
    w, left, length, rate: polymarketRate(Date.now()),
    books: { up: upBook, down: downBook },
    up: { name: "up", p: pUp, ...top(upBook) },
    down: { name: "down", p: pUp == null ? null : 1 - pUp, ...top(downBook) },
  };
  append("ticks.jsonl", { w, start, at: Math.round(now), left: Math.round(left), price: last[1], fixed, beat, sigma, p: pUp, up: top(upBook), down: top(downBook) });

  for (const strategy of STRATEGIES) {
    const held = state.held.get(strategy.name);
    if (held && !held.sold && strategy.exit?.(s, held)) {
      const average = sellWalk(s.books[held.side].bids, held.shares);
      held.sold = { at: Math.round(now), left: Math.round(left), average, value: proceeds(held.shares, average, s.rate) };
      append("trades.jsonl", { type: "sell", strategy: strategy.name, w, start, side: held.side, ...held.sold, p: s[held.side].p });
      log(`${w} ${strategy.name} sold ${held.side} at ${average.toFixed(3)} with ${Math.round(left)}s left -> ${held.sold.value.toFixed(2)}`);
      continue;
    }
    if (state.entered.has(strategy.name)) continue;
    const side = strategy.enter(s);
    if (!side) continue;
    const fill = buyWalk(s.books[side].asks, STAKE, s.rate);
    if (!fill) continue;
    state.entered.add(strategy.name);
    const position = { side, stake: STAKE, shares: fill.shares, average: fill.average, at: Math.round(now), left: Math.round(left), p: s[side].p, edge: edge(s[side].p, fill.average, s.rate) };
    state.held.set(strategy.name, position);
    append("trades.jsonl", { type: "buy", strategy: strategy.name, w, start, ...position });
    log(`${w} ${strategy.name} bought ${side} at ${fill.average.toFixed(3)} (model ${(s[side].p * 100).toFixed(1)}%) with ${Math.round(left)}s left`);
  }
}

async function settle(state) {
  state.settling = true;
  await sleep(Math.max(0, (state.end + 20) * 1000 - Date.now()));
  let outcome = null;
  for (let i = 0; i < 60 && !outcome; i++) {
    const rows = await get(`${GAMMA}/events?slug=${state.slug}`).catch(() => null);
    const market = rows?.[0]?.markets?.[0];
    if (market?.closed) {
      const ps = list(market.outcomePrices).map(num);
      outcome = ps[0] === 1 ? "up" : ps[1] === 1 ? "down" : null;
    }
    if (!outcome) await sleep(10_000);
  }
  const ours = averageBetween(state.end - 60, state.end);
  // Which rule settles a window is checked against these: the average or the price at the bell.
  const at = (second) => sorted().filter(([s]) => s <= second).at(-1)?.[1] ?? null;
  const results = [...state.held.entries()].map(([name, h]) => {
    const value = h.sold ? h.sold.value : outcome === h.side ? h.shares : 0;
    return { strategy: name, side: h.side, stake: h.stake, entry: h.average, p: h.p, sold: Boolean(h.sold), value, pnl: value - h.stake, won: outcome === h.side };
  });
  append("results.jsonl", { w: state.w, start: state.start, outcome, beat: state.beat, openSpot: at(state.start), closeAverage: ours, closeSpot: at(state.end), results });
  const line = results.map((r) => `${r.strategy} ${r.pnl >= 0 ? "+" : ""}${r.pnl.toFixed(2)}`).join(", ");
  log(`${state.w} ${iso(state.start)} settled ${outcome ?? "unknown"}${line ? ": " + line : ""}`);
  open.delete(state.key);
}

const log = (text) => console.log(`${new Date().toISOString().slice(11, 19)} ${text}`);

async function run() {
  feed();
  log(`paper-trading BTC Up or Down, records in ${DATA}`);
  for (const w of Object.keys(WINDOWS)) {
    (async () => {
      for (;;) {
        const started = Date.now();
        try { await tick(w); } catch (error) { log(`${w} tick: ${error.message}`); }
        for (const state of open.values()) if (state.w === w && !state.settling && Date.now() / 1000 >= state.end) settle(state).catch((e) => log(`settle: ${e.message}`));
        await sleep(Math.max(500, TICK_MS - (Date.now() - started)));
      }
    })();
  }
}

// MARK: Report

function report() {
  const results = readLines("results.jsonl");
  const ticks = readLines("ticks.jsonl");
  const settled = results.filter((r) => r.outcome);
  console.log(`${settled.length} windows settled (${settled.filter((r) => r.w === "5m").length} of 5m, ${settled.filter((r) => r.w === "15m").length} of 15m)\n`);
  const rows = [];
  for (const strategy of STRATEGIES.map((s) => s.name)) {
    for (const w of ["5m", "15m", "all"]) {
      const bets = settled.filter((r) => w === "all" || r.w === w).flatMap((r) => r.results.filter((x) => x.strategy === strategy));
      if (!bets.length) continue;
      const staked = bets.reduce((a, b) => a + b.stake, 0);
      const pnl = bets.reduce((a, b) => a + b.pnl, 0);
      const wins = bets.filter((b) => b.pnl > 0).length;
      rows.push({ strategy, w, bets: bets.length, winRate: `${((wins / bets.length) * 100).toFixed(0)}%`, pnl: pnl.toFixed(2), perDollar: (pnl / staked).toFixed(3) });
    }
  }
  console.table(rows);
  for (const s of STRATEGIES) console.log(`  ${s.name}: ${s.note}`);

  // Which settlement rule the results follow: Up when the closing average, or the closing
  // price, is at or above the price to beat.
  const checkable = settled.filter((r) => r.beat && r.closeAverage && r.closeSpot);
  if (checkable.length) {
    const agree = (field) => checkable.filter((r) => (r[field] >= r.beat ? "up" : "down") === r.outcome).length;
    console.log(`\nsettlement rule, ${checkable.length} windows: closing 60s average matches ${agree("closeAverage")}, closing price matches ${agree("closeSpot")}`);
  }

  // Calibration: the model's and the market's chance of Up at about a minute and two minutes left.
  const outcomes = new Map(settled.map((r) => [`${r.w}:${r.start}`, r.outcome === "up" ? 1 : 0]));
  for (const mark of [120, 60, 30]) {
    const nearest = new Map();
    for (const t of ticks) {
      const key = `${t.w}:${t.start}`;
      if (!outcomes.has(key) || t.p == null) continue;
      const gap = Math.abs(t.left - mark);
      if (gap <= 5 && (!nearest.has(key) || gap < nearest.get(key).gap)) nearest.set(key, { ...t, gap });
    }
    const picked = [...nearest.entries()];
    if (!picked.length) continue;
    const mid = (t) => (t.up.bid != null && t.up.ask != null ? (t.up.bid + t.up.ask) / 2 : null);
    let model = 0, market = 0, n = 0;
    for (const [key, t] of picked) {
      const m = mid(t);
      if (m == null) continue;
      const y = outcomes.get(key);
      model += (t.p - y) ** 2; market += (m - y) ** 2; n++;
    }
    if (n) console.log(`\n${mark}s left, ${n} windows: Brier score model ${(model / n).toFixed(4)}, market ${(market / n).toFixed(4)} (lower is better)`);
  }
}

const command = process.argv[2] ?? "report";
if (command === "run") run();
else report();
