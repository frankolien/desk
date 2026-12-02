/// The prediction board: what can be bet on, read from Jupiter's Prediction API.
///
/// Bets are placed through Jupiter, so the board is read from Jupiter too: an event listed
/// here is one a bet can be built for. (Polymarket's own list splits a match into the game and
/// a separate "More Markets" event; Jupiter folds them into one, so the second could be listed
/// and never bought. That was the "can't be bet on yet" refusal of 22 Nov 2026.)
///
/// Jupiter's answers are large (a football match carries three hundred markets, with a page of
/// rules on each), so nothing is passed through: a card keeps the match result or the three
/// likeliest answers, and a match's page keeps the result, the spreads and the totals.
/// Everything is kept for a few seconds and handed out stale while it is rebuilt.

import { JUPITER } from "./_jupiter.mjs";
import { leaders, trader } from "./_bet-leaders.mjs";
import { PULSE_KEY, pulse } from "./_pulse.mjs";
import { kolLeaders } from "./_kols.mjs";
import { redisStore } from "./_store.mjs";
import { lastGood } from "./_swr.mjs";

/// Desk's categories and the name Jupiter files each under.
export const CATEGORIES = [
  { id: "all", name: "All", upstream: "all" },
  { id: "sports", name: "Sports", upstream: "sports" },
  { id: "crypto", name: "Crypto", upstream: "crypto" },
  { id: "politics", name: "Politics", upstream: "politics" },
  { id: "economics", name: "Economics", upstream: "economics" },
  { id: "esports", name: "Esports", upstream: "esports" },
  { id: "culture", name: "Culture", upstream: "culture" },
  { id: "tech", name: "Tech", upstream: "tech" },
  { id: "finance", name: "Finance", upstream: "finance" },
  { id: "weather", name: "Weather", upstream: "weather" },
  { id: "mentions", name: "Mentions", upstream: "mentions" },
  { id: "climate", name: "Climate & Science", upstream: "climate & science" },
];
const CATEGORY = new Map(CATEGORIES.map((c) => [c.id, c]));

/// The sports a list can be narrowed to: each is a tag Jupiter carries on its events.
export const SPORTS = [
  { id: "basketball", name: "Basketball" },
  { id: "soccer", name: "Soccer" },
  { id: "tennis", name: "Tennis" },
  { id: "football", name: "Football" },
  { id: "hockey", name: "Hockey" },
  { id: "cricket", name: "Cricket" },
  { id: "mma", name: "MMA" },
  { id: "table-tennis", name: "Table tennis" },
  { id: "golf", name: "Golf" },
  { id: "racing", name: "Racing" },
];
const SPORT = new Map(SPORTS.map((s) => [s.id, s]));

/// Leagues whose events don't name them: the short code is all there is.
const LEAGUES = { nba: "NBA", nfl: "NFL", nhl: "NHL", cfb: "College Football", ucl: "Champions League", uel: "Europa League", ucol: "Conference League",
  sea: "Serie A", bun: "Bundesliga", tur: "Süper Lig", ere: "Eredivisie", mex: "Liga MX", bra: "Brasileirão", ufc: "UFC", f1: "Formula 1", pga: "PGA Tour", mlb: "MLB" };

const PAGE = 20;
const DRAW = "#565a63";

const number = (value) => { const n = Number(value); return Number.isFinite(n) ? n : null; };
const micro = (value) => { const n = number(value); return n == null ? null : n / 1_000_000; };
/// Team logos are filed under names with spaces in them ("FC Barcelona-14a7.png").
const image = (value) => { const url = String(value ?? "").trim(); return /^https:\/\/[a-z0-9.-]+\/[^\n\r"<>]+$/i.test(url) ? url.replaceAll(" ", "%20") : null; };
const colour = (value) => (/^#[0-9a-f]{6}$/i.test(String(value ?? "")) ? String(value).toLowerCase() : null);
/// `POLY-6895883` is market 6895883 bought as Yes or No; `POLY-6898356-1` is its second side.
const parts = (marketId) => { const m = /^POLY-(\d+)(?:-([01]))?$/.exec(String(marketId ?? "")); return m ? { market: m[1], side: m[2] == null ? null : Number(m[2]) } : null; };
const eventNumber = (eventId) => /^POLY-(\d{1,12})$/.exec(String(eventId ?? ""))?.[1] ?? null;
const price = (value) => { const p = micro(value); return p == null ? null : Math.min(1, Math.max(0, p)); };

async function ask(fetchImpl, path, { apiKey = process.env.JUPITER_API_KEY, timeoutMs = 12_000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${JUPITER}${path}`, { signal: controller.signal, headers: { accept: "application/json", ...(apiKey ? { "x-api-key": apiKey } : {}) } });
    // Not there is an answer; not reachable isn't, and must not be kept as one.
    if (response.status === 404 || response.status === 400) return null;
    if (!response.ok) throw new Error(`jupiter ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

/// Runs `work` over `items`, a few at a time.
async function each(items, limit, work) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next; next += 1; out[i] = await work(items[i], i); }
  }));
  return out;
}

// ---------- shaping ----------

function teamOf(team) {
  if (!team?.name) return null;
  return { name: String(team.name), short: String(team.abbreviation ?? "").toUpperCase().slice(0, 5) || String(team.name).slice(0, 3).toUpperCase(), color: colour(team.color), logo: image(team.imageUrl) };
}

/// One thing that can be bought: what the button says, what it costs, and the bet it places
/// (`market` and `side`, as the bets route takes them). `pair` is both sides of that market,
/// for the ticket, where the person can still switch.
function optionOf(market, { label, name, color = null, team = null } = {}) {
  const id = parts(market?.marketId);
  const buy = price(market?.pricing?.buyYesPriceUsd);
  if (!id || buy == null) return null;
  const token = Array.isArray(market.clobTokenIds) ? String(market.clobTokenIds[id.side ?? 0] ?? "") : "";
  return {
    label: String(label ?? market.title ?? ""), name: String(name ?? market.title ?? ""), price: buy, color, team,
    market: id.market, side: id.side ?? 0, token: /^\d{1,90}$/.test(token) ? token : null,
    open: market.status === "open", volume: number(market.pricing?.volume) ?? 0,
    // A Yes/No market carries both prices; a sided one is paired with its twin by `pairUp`.
    pair: id.side == null ? [{ label: "Yes", price: buy }, { label: "No", price: price(market.pricing?.buyNoPriceUsd) ?? Math.max(0, 1 - buy) }] : null,
  };
}

/// Gives the two sides of one market each other's label and price.
function pairUp(options) {
  const byMarket = new Map();
  for (const option of options) if (option.pair == null) byMarket.set(option.market, [...(byMarket.get(option.market) ?? []), option]);
  for (const sides of byMarket.values()) {
    const ordered = [...sides].sort((a, b) => a.side - b.side);
    const pair = [0, 1].map((side) => { const o = ordered.find((s) => s.side === side); return o ? { label: o.label, price: o.price } : null; });
    for (const option of sides) {
      if (pair.every(Boolean)) { option.pair = pair; continue; }
      const mine = { label: option.label, price: option.price }, other = { label: "Other side", price: Math.max(0, 1 - option.price) };
      option.pair = option.side === 0 ? [mine, other] : [other, mine];
    }
  }
  return options;
}

/// The match result as buttons: each team (and the draw, where there is one), home first.
function resultOf(markets, title) {
  const moneyline = markets.filter((m) => m?.sportsMarketType === "moneyline" && parts(m.marketId));
  if (moneyline.length < 2) return [];
  const options = moneyline.map((m) => {
    const team = teamOf(m.team);
    const draw = !team && /^draw$/i.test(String(m.title ?? ""));
    return optionOf(m, { label: draw ? "Draw" : team?.short ?? String(m.title ?? ""), name: team?.name ?? String(m.title ?? ""), color: draw ? DRAW : team?.color ?? null, team });
  }).filter(Boolean);
  // "A vs. B": A is at home and goes first, the draw between them.
  const [home, away] = String(title ?? "").split(/\s+vs\.?\s+/i).map((s) => s.trim().toLowerCase());
  const place = (o) => {
    if (o.label === "Draw") return 1;
    const names = [o.name, o.team?.name, o.label].filter(Boolean).map((s) => String(s).toLowerCase());
    if (home && names.some((n) => home.includes(n) || n.includes(home))) return 0;
    if (away && names.some((n) => away.includes(n) || n.includes(away))) return 2;
    return o.side === 0 ? 0 : 2;
  };
  return pairUp(options.sort((a, b) => place(a) - place(b)));
}

/// An event as a card. `markets` are the few the list read for it.
export function cardOf(event, markets = [], score = null, now = Date.now()) {
  const id = eventNumber(event?.eventId);
  const meta = event?.metadata ?? {};
  if (!id || !meta.title) return null;
  const tags = (Array.isArray(event.tags) ? event.tags : []).map((t) => String(t).toLowerCase());
  const game = tags.includes("games");
  const sport = SPORTS.find((s) => tags.includes(s.id))?.id ?? null;
  const league = String(event.subcategory ?? "") || null;
  const result = game ? resultOf(markets, meta.title) : [];
  const answers = result.length ? [] : markets.map((m) => optionOf(m)).filter((o) => o && o.open).sort((a, b) => b.price - a.price).slice(0, 3);
  const teams = result.filter((o) => o.team).map((o) => o.team);
  const begins = number(event.beginAt) ? number(event.beginAt) * 1000 : null;
  const ends = Date.parse(meta.closeTime ?? "") || null;
  const live = score ? score.live && !score.ended : event.isLive === true && game && (begins == null || begins <= now);
  return {
    id, title: String(meta.title).trim(), image: image(meta.imageUrl), category: String(event.category ?? "") || null,
    sport, league, leagueName: String(meta.league ?? "").replace(/\s+20\d\d(-\d\d)?$/, "") || LEAGUES[league] || (league ? league.toUpperCase() : null),
    kind: game ? "game" : "question", live, startsAt: begins, endsAt: ends,
    volume: micro(event.volumeUsd) ?? 0, volume24h: micro(event.volume24hr) ?? 0,
    score: score ? scoreOf(score) : null, teams: teams.length === 2 ? teams : [],
    options: result.length ? result : answers,
  };
}

function scoreOf(score) {
  const both = /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(String(score.score ?? ""));
  return {
    text: String(score.score ?? ""), home: both ? Number(both[1]) : null, away: both ? Number(both[2]) : null,
    period: String(score.period ?? ""), clock: String(score.elapsed ?? ""), ended: score.ended === true, live: score.live === true,
  };
}

/// A handicap or a total as a ruler: one stop per line, each with its two buttons. Starts on
/// the line the market thinks is closest to even.
function linesOf(markets, { label, value }) {
  const byMarket = new Map();
  for (const m of markets) {
    const id = parts(m?.marketId);
    if (!id || id.side == null) continue;
    byMarket.set(id.market, [...(byMarket.get(id.market) ?? []), m]);
  }
  const lines = [];
  for (const sides of byMarket.values()) {
    if (sides.length !== 2) continue;
    const options = pairUp(sides.map((m) => optionOf(m, { label: label(m), name: label(m), color: colour(m.team?.color), team: teamOf(m.team) })).filter(Boolean));
    if (options.length !== 2) continue;
    const at = value(sides, options);
    if (at == null) continue;
    lines.push({ value: at.value, label: at.label, options: at.order(options) });
  }
  lines.sort((a, b) => a.value - b.value);
  if (!lines.length) return null;
  // The nearest to even, among lines that are really traded: on a thin line the two asking
  // prices add up to far more than a dollar, and neither says what the line is worth.
  const traded = (line) => { const sum = line.options[0].price + line.options[1].price; return sum >= 0.9 && sum <= 1.15; };
  const even = (line) => Math.abs(line.options[0].price - 0.5) + (traded(line) ? 0 : 1);
  let main = 0;
  lines.forEach((line, i) => { if (even(line) < even(lines[main])) main = i; });
  return { lines, main };
}

const optionLabel = (m) => String(m?.marketOptions?.[0]?.label ?? m?.title ?? "");

/// Everything a match's page shows: the card, the result, the spreads and the totals as
/// rulers, the lines for the chart, and for a question every answer with its Yes and No.
export function detailOf(event, score = null, now = Date.now()) {
  const all = (Array.isArray(event?.markets) ? event.markets : []).filter((m) => m && parts(m.marketId));
  const open = all.filter((m) => m.status === "open");
  const card = cardOf(event, open, score, now);
  if (!card) return null;
  const groups = [];
  const home = card.teams[0] ?? null;
  if (card.kind === "game" && card.options.length) {
    groups.push({ id: "result", title: "Make your prediction", kind: "options", options: card.options, rules: rulesOf(open.find((m) => m.sportsMarketType === "moneyline")) });
    const spreads = open.filter((m) => m.sportsMarketType === "spreads");
    const handicap = linesOf(spreads, {
      label: optionLabel,
      value: (sides, options) => {
        // The line as the home side's handicap: "BAR -1.5" is -1.5, "BAR +1.5" is +1.5.
        const mine = options.find((o) => home && o.team?.short === home.short) ?? options[0];
        const signed = /([+-]\d+(?:\.\d+)?)\s*$/.exec(mine.label);
        if (!signed) return null;
        const n = Number(signed[1]);
        return { value: n, label: `${n > 0 ? "+" : "−"}${Math.abs(n)}`, order: (pair) => [mine, ...pair.filter((o) => o !== mine)] };
      },
    });
    if (handicap) groups.push({ id: "spreads", title: "Spreads", kind: "lines", ...handicap, rules: rulesOf(spreads[0]) });
    const totals = open.filter((m) => m.sportsMarketType === "totals" || m.sportsMarketType === "tennis_match_totals");
    const total = linesOf(totals, {
      label: optionLabel,
      value: (sides) => { const n = number(sides[0].sportsLine); return n == null ? null : { value: n, label: String(n), order: (pair) => [...pair].sort((a, b) => a.side - b.side) }; },
    });
    if (total) groups.push({ id: "totals", title: "Totals", kind: "lines", ...total, rules: rulesOf(totals[0]) });
  } else {
    const answers = open.map((m) => optionOf(m, { label: String(m.title ?? "") })).filter(Boolean);
    pairUp(answers);
    // A sided market is two rows of one question: keep the first of each.
    const seen = new Set();
    const rows = answers.sort((a, b) => b.price - a.price).filter((o) => (seen.has(`${o.market}:${o.side}`) ? false : seen.add(`${o.market}:${o.side}`)));
    groups.push({ id: "answers", title: rows.length > 1 ? "Make your prediction" : "Yes or no", kind: "answers", options: rows.slice(0, 60), rules: rulesOf(open[0]) });
  }
  const lead = groups[0]?.options ?? [];
  const palette = ["#b8eb6b", "#33b8f5", "#ff73a8", "#ffa826"];
  const chart = lead.filter((o) => o.token).slice(0, 4).map((o, i) => ({ label: o.name || o.label, color: o.color ?? palette[i % palette.length], token: o.token }));
  return { ...card, groups, chart, markets: all.map((m) => String(m.marketId)), closes: String(event.closeCondition ?? "").trim() || null };
}

const rulesOf = (market) => String(market?.rulesPrimary ?? "").trim().slice(0, 3_000) || null;

// ---------- reading ----------

async function scoresFor(fetchImpl, eventIds) {
  if (!eventIds.length) return new Map();
  const body = await ask(fetchImpl, `/events/scores?eventIds=${eventIds.map(encodeURIComponent).join(",")}`, { timeoutMs: 6_000 }).catch(() => null);
  return new Map((Array.isArray(body?.data) ? body.data : []).map((s) => [String(s.eventId), s]));
}

/// A page of the board. `sport` and `league` narrow sports; `kind` is games or props (the
/// outright questions: who wins the league); `live` is only what is being played now.
///
/// One read per page, markets included. That answer is megabytes for a page of football, but
/// it is one request: reading the events and then each one's markets is twenty, and the key
/// that reads this board is the one that builds people's bets.
/// Over in all but name: every side priced as decided and no game being played. Jupiter keeps
/// such an event open until it is paid out, but there is nothing left on it to bet on.
export const settled = (card) => !card.live && card.options.every((o) => o.price <= 0.02 || o.price >= 0.98);

export async function list({ fetchImpl = fetch, category = "all", sport = null, league = null, kind = null, live = false, start = 0, now = Date.now() } = {}) {
  const chosen = CATEGORY.get(category) ?? CATEGORY.get("all");
  const sports = chosen.id === "sports";
  const query = new URLSearchParams({ category: chosen.upstream, includeMarkets: "true" });
  if (sports && league && /^[a-z0-9]{2,16}$/i.test(league)) query.set("subcategory", league);
  else if (sports && SPORT.has(sport)) query.set("tags", sport);
  if (live) query.set("filter", "live");
  // Jupiter can't be asked for a sport and for games at once, so games and props are told
  // apart here, and a page that comes up thin is topped up from the next one.
  let at = Math.max(0, Math.floor(Number(start) || 0));
  const rows = [];
  let more = false;
  for (let page = 0; page < 2; page += 1) {
    query.set("start", String(at)); query.set("end", String(at + PAGE));
    const body = await ask(fetchImpl, `/events?${query}`, { timeoutMs: 15_000 });
    const read = Array.isArray(body?.data) ? body.data : [];
    at += read.length;
    more = body?.pagination?.hasNext === true && read.length > 0;
    for (const row of read) {
      const tags = (Array.isArray(row.tags) ? row.tags : []).map((t) => String(t).toLowerCase());
      if (row.isActive === false) continue;
      if (sports && kind === "games" && !tags.includes("games")) continue;
      if (sports && kind === "props" && tags.includes("games")) continue;
      rows.push(row);
    }
    if (!more || rows.length >= 8) break;
  }
  const scores = await scoresFor(fetchImpl, rows.filter((e) => e.isLive === true).map((e) => String(e.eventId)));
  const open = (event) => (Array.isArray(event.markets) ? event.markets : []).filter((m) => m?.status === "open");
  const events = rows.map((event) => cardOf(event, open(event), scores.get(String(event.eventId)) ?? null, now)).filter((card) => card && card.options.length && !settled(card));
  // The leagues a sport's list can be narrowed to: the ones on this read, most events first.
  const counts = new Map();
  if (sports) for (const card of events) if (card.league) counts.set(card.league, { id: card.league, name: card.leagueName ?? card.league.toUpperCase(), count: (counts.get(card.league)?.count ?? 0) + 1 });
  return {
    category: chosen.id, categories: CATEGORIES.map(({ id, name }) => ({ id, name })), sports: sports ? SPORTS : [],
    leagues: [...counts.values()].sort((a, b) => b.count - a.count).map(({ id, name }) => ({ id, name })),
    events, next: more ? at : null,
  };
}

export async function detail({ fetchImpl = fetch, id, now = Date.now() }) {
  if (!/^\d{1,12}$/.test(String(id ?? ""))) return null;
  const event = await ask(fetchImpl, `/events/POLY-${id}?includeMarkets=true`, { timeoutMs: 15_000 });
  if (!event?.eventId) return null;
  const score = event.isLive === true ? (await scoresFor(fetchImpl, [String(event.eventId)])).get(String(event.eventId)) ?? null : null;
  return detailOf(event, score, now);
}

/// The categories by what was traded in them over the last day, each with a picture from its
/// busiest event, and whether it has moved up or down the order since yesterday.
export async function ranking({ fetchImpl = fetch, store = null, now = Date.now() } = {}) {
  const ranked = (await each(CATEGORIES.filter((c) => c.id !== "all"), 6, async (category) => {
    const body = await ask(fetchImpl, `/events?${new URLSearchParams({ category: category.upstream, includeMarkets: "false", sortBy: "volume", start: "0", end: "40" })}`).catch(() => null);
    const rows = Array.isArray(body?.data) ? body.data : [];
    if (!rows.length) return null;
    return { id: category.id, name: category.name, image: image(rows.find((r) => image(r.metadata?.imageUrl))?.metadata?.imageUrl), volume24h: rows.reduce((sum, r) => sum + (micro(r.volume24hr) ?? 0), 0) };
  })).filter(Boolean).sort((a, b) => b.volume24h - a.volume24h);
  const day = (ms) => new Date(ms).toISOString().slice(0, 10);
  let before = null;
  if (store && ranked.length) {
    try {
      before = JSON.parse((await store.get(`board:order:${day(now - 86_400_000)}`)) ?? "null");
      await store.set(`board:order:${day(now)}`, JSON.stringify(ranked.map((r) => r.id)), { ex: 3 * 86_400, nx: true });
    } catch { /* the order is shown without its arrows */ }
  }
  return ranked.map((row, i) => {
    const was = Array.isArray(before) ? before.indexOf(row.id) : -1;
    return { ...row, rank: i + 1, move: was < 0 ? 0 : Math.sign(was - i) };
  });
}

// ---------- the routes ----------

const flag = (value) => value === "1" || value === "true";

/// The `board`, `board-event` and `board-top` views, served by the market-snapshot function.
export async function handleBoard(req, res, { fetchImpl = fetch, store = redisStore() } = {}) {
  const view = String(req.query.view);
  try {
    if (view === "kol-leaders") {
      const { value, stale } = await lastGood(store, "swr:kol-leaders:3", { freshMs: 900_000, keepS: 86_400 }, () => kolLeaders({ fetchImpl, store }));
      res.setHeader("Cache-Control", "public, s-maxage=120, stale-while-revalidate=900");
      return res.status(200).json({ observedAt: Date.now(), stale, ...value });
    }
    if (view === "pulse") {
      // Twenty-odd histories and the news: rebuilt once a minute, and kept a day so a cold
      // function answers at once.
      const { value, stale } = await lastGood(store, PULSE_KEY, { freshMs: 60_000, keepS: 86_400 }, () => pulse({ fetchImpl, store }));
      res.setHeader("Cache-Control", "public, s-maxage=20, stale-while-revalidate=120");
      return res.status(200).json({ observedAt: Date.now(), stale, ...value });
    }
    if (view === "board-leaders") {
      // A ranking and twenty-five histories: read once a quarter of an hour, kept a day.
      const { value, stale } = await lastGood(store, "swr:board-leaders:1", { freshMs: 900_000, keepS: 86_400 }, () => leaders({ fetchImpl }));
      res.setHeader("Cache-Control", "public, s-maxage=120, stale-while-revalidate=900");
      return res.status(200).json({ observedAt: Date.now(), stale, ...value });
    }
    if (view === "board-trader") {
      const owner = String(req.query.owner ?? "");
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(owner)) return res.status(400).json({ error: "A Solana address is required." });
      const { value } = await lastGood(store, `swr:board-trader:1:${owner}`, { freshMs: 60_000, keepS: 3_600 }, () => trader({ fetchImpl, owner }));
      if (!value) return res.status(404).json({ error: "That wallet has no bets on Jupiter." });
      res.setHeader("Cache-Control", "public, s-maxage=30, stale-while-revalidate=120");
      return res.status(200).json({ observedAt: Date.now(), trader: value });
    }
    if (view === "board") {
      const ask_ = { category: String(req.query.category ?? "all"), sport: req.query.sport ? String(req.query.sport) : null, league: req.query.league ? String(req.query.league) : null,
        kind: ["games", "props"].includes(req.query.kind) ? req.query.kind : null, live: flag(req.query.live), start: Number(req.query.start) || 0 };
      const key = `swr:board:1:${ask_.category}:${ask_.sport ?? ""}:${ask_.league ?? ""}:${ask_.kind ?? ""}:${ask_.live ? 1 : 0}:${ask_.start}`.slice(0, 180);
      // Kept under a minute: a list nobody has looked at for a while is read again rather
      // than shown as it was. On 22 Nov 2026 a live match came up twenty minutes behind.
      const { value, stale } = await lastGood(store, key, { freshMs: ask_.live ? 6_000 : 12_000, keepS: 45 }, () => list({ fetchImpl, ...ask_ }));
      res.setHeader("Cache-Control", "public, s-maxage=4, stale-while-revalidate=20");
      return res.status(200).json({ observedAt: Date.now(), stale, ...value });
    }
    if (view === "board-event") {
      const id = String(req.query.id ?? "");
      if (!/^\d{1,12}$/.test(id)) return res.status(400).json({ error: "An event is required." });
      const { value, stale } = await lastGood(store, `swr:board-event:1:${id}`, { freshMs: 3_000, keepS: 20 }, () => detail({ fetchImpl, id }));
      if (!value) return res.status(404).json({ error: "That market isn't open." });
      res.setHeader("Cache-Control", "public, s-maxage=2, stale-while-revalidate=10");
      return res.status(200).json({ observedAt: Date.now(), stale, event: value });
    }
    if (view === "board-top") {
      const { value } = await lastGood(store, "swr:board-top:1", { freshMs: 300_000, keepS: 86_400 }, () => ranking({ fetchImpl, store }));
      res.setHeader("Cache-Control", "public, s-maxage=120, stale-while-revalidate=600");
      return res.status(200).json({ observedAt: Date.now(), categories: value ?? [] });
    }
    return res.status(404).json({ error: "Not found." });
  } catch {
    return res.status(502).json({ error: "Markets could not be read right now." });
  }
}
