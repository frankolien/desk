/// The best prediction traders on Jupiter, the venue Desk's own bets go through, and what each
/// of them mostly bets on.
///
/// Jupiter ranks owners by profit taken in a period. Its ranking can't be narrowed to a kind
/// of market, and its top is full of one-bet wonders (on 24 Nov 2026 the week's first five had
/// made one to six bets each). So a trader is listed only with a real number of bets, and what
/// they bet on is read from their own recent history, where every row names its event.
///
///   view=board-leaders          the month's best, with what each mostly bets on
///   view=board-trader&owner=    one wallet's record and its latest bets

import { leaderboard, ownerHistory, ownerProfile } from "./_jupiter.mjs";

export const MIN_BETS = 10;
export const LISTED = 25;
const RECENT = 40;

const dollars = (micro) => { const n = Number(micro); return Number.isFinite(n) ? Math.round(n / 10_000) / 100 : 0; };

export function leaderOf(row) {
  const bets = Number(row?.predictionsCount) || 0, wins = Number(row?.correctPredictions) || 0;
  return {
    owner: String(row?.ownerPubkey ?? ""),
    pnl: dollars(row?.realizedPnlUsd), volume: dollars(row?.totalVolumeUsd),
    bets, wins, winRate: bets ? Math.round(wins / bets * 1000) / 10 : 0,
  };
}

const KINDS = ["sports", "esports", "politics", "crypto", "economics", "finance", "tech", "culture"];

/// What a bet was on: "updown" for the short Up or Down rounds, else the first of the event's
/// tags that is a category.
export function kindOf(event) {
  if (/\bUp or Down\b/.test(String(event?.title ?? ""))) return "updown";
  const tags = (Array.isArray(event?.tags) ? event.tags : []).map((tag) => String(tag).toLowerCase());
  return KINDS.find((kind) => tags.includes(kind)) ?? "other";
}

/// From an owner's recent history: what they mostly bet on (counted by event, so ten orders on
/// one match are one), how much of it that is, and their latest bets, newest first.
export function recentOf(events, { latest = 5 } = {}) {
  const seen = new Map();
  for (const row of Array.isArray(events) ? events : []) {
    const id = String(row?.eventId ?? "");
    if (!id || seen.has(id)) continue;
    seen.set(id, {
      title: String(row?.eventMetadata?.title ?? ""), side: String(row?.marketMetadata?.title ?? ""),
      kind: kindOf(row?.eventMetadata), at: Number(row?.timestamp) || 0,
    });
  }
  const bets = [...seen.values()].filter((bet) => bet.title);
  const counts = new Map();
  for (const bet of bets) counts.set(bet.kind, (counts.get(bet.kind) ?? 0) + 1);
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  return { focus: top?.[0] ?? null, share: top ? Math.round(top[1] / bets.length * 100) / 100 : 0, recent: bets.slice(0, latest) };
}

async function each(items, limit, work) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await work(items[i]); }
  }));
  return out;
}

export async function leaders({ fetchImpl = fetch, period = "monthly" }) {
  const rows = await leaderboard({ fetchImpl, period, metric: "pnl", limit: 100 });
  // Thrown, not answered, so a failed read never replaces a list that was good.
  if (!rows) throw new Error("leaderboard");
  const picked = rows.map(leaderOf).filter((t) => t.owner && t.bets >= MIN_BETS && t.pnl > 0).slice(0, LISTED);
  const traders = await each(picked, 3, async (trader) => {
    const read = await ownerHistory({ fetchImpl, owner: trader.owner, pages: 1, size: RECENT }).catch(() => null);
    const { focus, share, recent } = recentOf(read?.events, { latest: 1 });
    return { ...trader, focus, share, last: recent[0] ?? null };
  });
  return { period, minimum: MIN_BETS, traders };
}

export async function trader({ fetchImpl = fetch, owner }) {
  const [profile, read] = await Promise.all([ownerProfile({ fetchImpl, owner }), ownerHistory({ fetchImpl, owner, pages: 1, size: RECENT }).catch(() => null)]);
  if (!profile) return null;
  return { ...leaderOf(profile), ...recentOf(read?.events) };
}
