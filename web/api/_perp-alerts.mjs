import { compactPrice, stepLevel } from "./_holding-alerts.mjs";

/// Alerts on the perps someone holds on Jupiter or Phoenix, read by the server from their
/// Solana address: a push each time the price crosses another 2% from the entry, one warning
/// when it gets within a fifth of the way to liquidation, and a note when the position is gone.
/// The state (`told` step, `warned`, when pushes went out) lives in Redis per owner, so a phone
/// re-syncing never repeats a push.
export const PERP_STEP = 0.02;
const STEP_MARGIN = 0.1;
export const PERP_DAILY_CAP = 6;
export const LIQUIDATION_WARNING = 0.2;
/// An owner with nothing open on a venue is looked at again this often, not every round.
export const IDLE_RECHECK_MS = 5 * 60_000;
const DAY_MS = 86_400_000;
const STATE_TTL_S = 7 * 86_400;
/// An entry that moves more than this (an add, a partial fill) starts the steps again from it.
const REANCHOR = 0.0025;
export const VENUES = ["jupiter", "phoenix"];

export const perpStateKey = (owner) => `perp:state:${owner}`;
export const positionKey = (p) => `${p.venue}:${p.symbol}:${p.side}`;

const num = (value) => { const n = Number(value); return value != null && Number.isFinite(n) ? n : null; };

/// A venue's position in the one shape the steps read, or null when it can't be priced.
export function normalize(venue, p) {
  const symbol = venue === "jupiter" ? p?.market : p?.symbol;
  const entry = num(p?.entry), mark = num(p?.mark);
  if (!symbol || !(entry > 0) || !(mark > 0)) return null;
  return {
    venue, symbol: String(symbol).toUpperCase(), side: p.side === "short" ? "short" : "long", entry, mark,
    liquidation: num(p.liquidation) > 0 ? num(p.liquidation) : null,
    leverage: num(p.leverage) > 0 ? Math.round(num(p.leverage) * 10) / 10 : null,
    pnl: num(p.pnl), pnlPercent: num(p.pnlPercent),
  };
}

export function nearLiquidation(p) {
  if (!p.liquidation) return false;
  const span = p.side === "long" ? p.entry - p.liquidation : p.liquidation - p.entry;
  const left = p.side === "long" ? p.mark - p.liquidation : p.liquidation - p.mark;
  return span > 0 && left <= LIQUIDATION_WARNING * span;
}

const baseline = (p) => Math.trunc((p.mark / p.entry - 1) / PERP_STEP) || 0;

/// One round for one owner: `held` is what was known, `fresh` what the venues in `read` say now.
/// A position seen for the first time starts from where it is, without a push; a venue that
/// couldn't be read keeps its positions as they were, so a failed read never reads as a close.
export function perpRound(held, fresh, { read, now }) {
  const next = {};
  const events = [];
  for (const p of fresh) {
    const key = positionKey(p);
    const was = held[key];
    const sent = (was?.sent ?? []).filter((at) => now - at < DAY_MS);
    let told = was?.told ?? 0;
    let warned = was?.warned ?? false;
    if (!was || Math.abs(p.entry / was.entry - 1) > REANCHOR) {
      told = baseline(p);
      warned = false;
    } else {
      const level = stepLevel({ anchor: p.entry, step: PERP_STEP }, p.mark, told, STEP_MARGIN);
      if (level !== told) {
        told = level;
        // Back near the entry re-arms the steps quietly; only a new step away is news.
        if (level !== 0 && sent.length < PERP_DAILY_CAP) {
          sent.push(now);
          events.push({ kind: "step", position: p });
        }
      }
    }
    if (!warned && nearLiquidation(p)) {
      warned = true;
      events.push({ kind: "warning", position: p });
    }
    next[key] = { ...p, told, warned, sent };
  }
  for (const [key, was] of Object.entries(held)) {
    if (next[key]) continue;
    if (!read.has(was.venue)) next[key] = was;
    else events.push({ kind: "closed", position: was });
  }
  return { next, events };
}

const percent = (x) => `${Math.abs(x).toFixed(Math.abs(x) >= 10 ? 0 : 1)}%`;
const dollars = (x) => { const v = Math.abs(x); return `$${v >= 1000 ? Math.round(v).toLocaleString("en-US") : v.toFixed(2)}`; };
const signed = (x, text) => `${x < 0 ? "−" : "+"}${text}`;
const leverageText = (lev) => `${Number.isInteger(lev) ? lev : lev.toFixed(1)}x`;

function profit(p) {
  if (p.pnl == null) return null;
  const pct = p.pnlPercent ?? (p.leverage ? (p.mark / p.entry - 1) * 100 * p.leverage * (p.side === "long" ? 1 : -1) : null);
  return `${signed(p.pnl, dollars(p.pnl))}${pct == null ? "" : ` (${signed(pct, percent(pct))})`}`;
}

const standing = (p) => { const text = profit(p); return text ? `Your ${p.leverage ? leverageText(p.leverage) : p.side} is ${text}.` : null; };

export function perpPayload(event) {
  const p = event.position;
  let title, body;
  switch (event.kind) {
    case "step": {
      const move = (p.mark / p.entry - 1) * 100;
      title = `${p.symbol} is ${move >= 0 ? "up" : "down"} ${percent(move)} since your ${p.side}`;
      body = standing(p) ?? `Now ${compactPrice(p.mark)}.`;
      break;
    }
    case "warning":
      title = `Your ${p.symbol} ${p.side} is near liquidation`;
      body = [`${p.symbol} is at ${compactPrice(p.mark)}, liquidation at ${compactPrice(p.liquidation)}.`, standing(p)].filter(Boolean).join(" ");
      break;
    case "liquidated":
      title = `Your ${p.symbol} ${p.side} was liquidated`;
      body = p.liquidation ? `${p.symbol} reached ${compactPrice(p.liquidation)}, its liquidation price.` : `${p.symbol} reached its liquidation price.`;
      break;
    default: {
      title = `Your ${p.symbol} ${p.side} is closed`;
      const last = profit(p);
      body = last ? `Last seen at ${last}.` : "It's no longer open.";
    }
  }
  return {
    aps: {
      alert: { title, body }, sound: "default", "thread-id": `perp-${p.venue}-${p.symbol}`,
      ...(event.kind === "warning" ? { "interruption-level": "time-sensitive" } : {}),
    },
    desk: { type: "perp", event: event.kind, venue: p.venue, market: p.symbol, side: p.side, entry: p.entry, mark: p.mark },
  };
}

function parseState(raw) {
  try {
    const state = raw ? JSON.parse(raw) : null;
    if (state && typeof state.positions === "object" && state.positions) return { positions: state.positions, checked: state.checked ?? {} };
  } catch {}
  return { positions: {}, checked: {} };
}

/// One owner's round. Venues where they hold something are read every round; the others only
/// every IDLE_RECHECK_MS, so an owner with nothing open costs two reads every five minutes.
export async function ownerRound(owner, raw, readers, now) {
  const state = parseState(raw);
  const holding = new Set(Object.values(state.positions).map((p) => p.venue));
  const due = VENUES.filter((venue) => readers[venue] && (holding.has(venue) || now - (state.checked[venue] ?? 0) >= IDLE_RECHECK_MS));
  if (due.length === 0) return null;
  const read = new Set();
  const fresh = [];
  await Promise.all(due.map(async (venue) => {
    const found = await readers[venue](owner).catch(() => null);
    if (!Array.isArray(found)) return;
    read.add(venue);
    for (const p of found) { const n = normalize(venue, p); if (n) fresh.push(n); }
  }));
  const checked = { ...state.checked };
  for (const venue of due) checked[venue] = now;
  const { next, events } = perpRound(state.positions, fresh, { read, now });
  for (const event of events) {
    if (event.kind === "closed" && await readers.liquidated?.(owner, event.position).catch(() => false)) event.kind = "liquidated";
  }
  return { state: { positions: next, checked }, events };
}

/// Every subscribed owner's round, the state written before any push goes out.
export async function perpDeliveries({ store, subscribers, readers, now = Date.now() }) {
  const owners = new Map();
  for (const { id, record } of subscribers) {
    if (!record.perpOwner) continue;
    owners.set(record.perpOwner, [...(owners.get(record.perpOwner) ?? []), { id, record }]);
  }
  if (owners.size === 0 || !readers) return { deliveries: [], events: 0, owners: 0 };
  const list = [...owners.keys()];
  const stored = await store.mget(list.map(perpStateKey));
  const outcomes = [];
  for (let i = 0; i < list.length; i += 10) {
    outcomes.push(...await Promise.all(list.slice(i, i + 10).map((owner, j) =>
      ownerRound(owner, stored[i + j], readers, now).catch(() => null))));
  }
  const writes = [];
  const deliveries = [];
  let events = 0;
  outcomes.forEach((outcome, index) => {
    if (!outcome) return;
    const owner = list[index];
    writes.push([perpStateKey(owner), JSON.stringify(outcome.state), STATE_TTL_S]);
    for (const event of outcome.events) {
      events += 1;
      const p = event.position;
      for (const { id, record } of owners.get(owner)) {
        deliveries.push({ id, record, part: "perps", payload: perpPayload(event), collapseId: `perp-${p.venue}-${p.symbol}-${p.side}`.slice(0, 64) });
      }
    }
  });
  await store.setMany(writes, STATE_TTL_S);
  return { deliveries, events, owners: owners.size };
}

/// The venues as the round reads them, loaded on first use. A position is called liquidated
/// only on the venue's word: Jupiter's own trade list, or Phoenix's price past the liquidation.
export function venueReaders() {
  let jupiter, phoenix;
  const jup = async () => (jupiter ??= await import("./_jupiter-perps.mjs"));
  const phx = async () => (phoenix ??= await import("./_phoenix.mjs"));
  return {
    jupiter: async (owner) => (await jup()).openPositions({ owner }),
    phoenix: async (owner) => (await phx()).positions({ owner }),
    async liquidated(owner, position, now = Date.now()) {
      if (position.venue === "jupiter") {
        const trades = await (await jup()).recentTrades({ owner, size: 10 });
        return trades.some((t) => t.market === position.symbol && t.side === position.side && /liquidat/i.test(t.action) && (t.at ?? 0) * 1000 > now - DAY_MS);
      }
      const price = (await (await phx()).markets()).find((m) => m.symbol === position.symbol)?.price;
      return price > 0 && position.liquidation > 0 && (position.side === "long" ? price <= position.liquidation : price >= position.liquidation);
    },
  };
}
