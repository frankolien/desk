export const FEEDS = [
  { source: "CoinDesk", url: "https://www.coindesk.com/arc/outboundfeeds/rss/" },
  { source: "Cointelegraph", url: "https://cointelegraph.com/rss" },
  { source: "Decrypt", url: "https://decrypt.co/feed" },
  { source: "The Block", url: "https://www.theblock.co/rss.xml" },
];

export const MENTIONS = {
  BTC: ["bitcoin", "btc"],
  ETH: ["ethereum", "ether", "eth"],
  SOL: ["solana", "sol"],
  MON: ["monad", "mon"],
  HYPE: ["hyperliquid", "hype"],
  ZEC: ["zcash", "zec"],
  LIT: ["lighter"],
  PUMP: ["pump.fun", "pumpfun", "pump"],
  VVV: ["venice", "vvv"],
};

export const NEWS_CAP = 40;
export const NEWS_KEY = "news:items";
export const NEWS_TTL_SECONDS = 300;

const tag = (name, xml) => xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"))?.[1] ?? "";
const attribute = (name, xml) => xml.match(new RegExp(`<${name}\\s[^>]*?url="([^"]+)"`, "i"))?.[1] ?? null;

export function decodeEntities(text) {
  return String(text ?? "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/\s+/g, " ").trim();
}

export function mentions(text) {
  const lower = ` ${String(text ?? "").toLowerCase()} `;
  return Object.entries(MENTIONS)
    .filter(([, words]) => words.some((word) => new RegExp(`[^a-z0-9]${word.replace(".", "\\.")}[^a-z0-9]`).test(lower)))
    .map(([symbol]) => symbol);
}

export function parseFeed(xml, source) {
  const items = [];
  for (const match of String(xml ?? "").matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const item = match[1];
    const title = decodeEntities(tag("title", item));
    const url = decodeEntities(tag("link", item)) || null;
    const publishedAt = Date.parse(decodeEntities(tag("pubDate", item)));
    if (!title || !url || !Number.isFinite(publishedAt)) continue;
    const image = attribute("media:content", item) ?? attribute("enclosure", item);
    const summary = decodeEntities(tag("description", item)).slice(0, 280);
    items.push({
      title, url, source, publishedAt, summary,
      image: image ? decodeEntities(image) : null,
      symbols: mentions(`${title} ${summary}`),
    });
  }
  return items;
}

export function merge(lists, now = Date.now()) {
  const seen = new Set();
  return lists.flat()
    .filter((item) => item.publishedAt <= now + 60_000)
    .sort((a, b) => b.publishedAt - a.publishedAt)
    .filter((item) => { const key = item.url.toLowerCase(); if (seen.has(key)) return false; seen.add(key); return true; })
    .slice(0, NEWS_CAP);
}

async function fetchFeed(feed, fetchImpl) {
  try {
    const response = await fetchImpl(feed.url, {
      headers: { "user-agent": "Desk/1.0 (+https://trydesk.trade)", accept: "application/rss+xml, application/xml, text/xml" },
      signal: AbortSignal.timeout(6_000),
    });
    if (!response.ok) return [];
    return parseFeed(await response.text(), feed.source);
  } catch {
    return [];
  }
}

export async function headlines({ store, fetchImpl = fetch, feeds = FEEDS, now = Date.now() } = {}) {
  if (store) {
    const cached = await store.get(NEWS_KEY).catch(() => null);
    if (cached) { try { return JSON.parse(cached); } catch {} }
  }
  const items = merge(await Promise.all(feeds.map((feed) => fetchFeed(feed, fetchImpl))), now);
  if (store && items.length) await store.set(NEWS_KEY, JSON.stringify(items), { ex: NEWS_TTL_SECONDS }).catch(() => {});
  return items;
}

export function filter(items, symbols) {
  const wanted = String(symbols ?? "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  if (!wanted.length) return items;
  return items.filter((item) => item.symbols.some((symbol) => wanted.includes(symbol)));
}

// ---------- headlines behind a prediction market ----------

const BBC = (path) => `https://feeds.bbci.co.uk/${path}/rss.xml`;
const WORLD = { source: "BBC News", url: BBC("news/world") };
const BUSINESS = { source: "BBC News", url: BBC("news/business") };
/// Public feeds by the board's categories; anything else reads world and business news.
export const TOPIC_FEEDS = {
  politics: [{ source: "BBC News", url: BBC("news/politics") }, WORLD, { source: "NPR", url: "https://feeds.npr.org/1014/rss.xml" }],
  sports: [{ source: "BBC Sport", url: BBC("sport") }, { source: "ESPN", url: "https://www.espn.com/espn/rss/news" }],
  crypto: FEEDS,
  economics: [BUSINESS, WORLD],
  finance: [BUSINESS, ...FEEDS.slice(0, 2)],
  tech: [{ source: "BBC News", url: BBC("news/technology") }, BUSINESS],
  culture: [{ source: "BBC News", url: BBC("news/entertainment_and_arts") }, WORLD],
  world: [WORLD, BUSINESS],
};

const STOP = new Set(("the a an and or of in on at to for by with from will would be is are was were what which who whom whose when where how "
  + "than then this that these those it its as into over under after before above below up down out more most less least "
  + "next new end ends ending yes no not any all each per vs versus win wins winner winners price prices hit reach above below "
  + "january february march april may june july august september october november december jan feb mar apr jun jul aug sep sept oct nov dec "
  + "2025 2026 2027 2028 day days week weeks month months year years today tomorrow first second third league phase season game match").split(" "));

/// Names that headlines spell out differently from markets.
const ALSO = {
  fed: ["federal reserve", "interest rate", "interest rates", "fomc", "rate cut", "rate hike", "powell"],
  ai: ["artificial intelligence"],
  btc: ["bitcoin"], eth: ["ethereum"], sol: ["solana"],
  us: ["united states", "america"], uk: ["britain", "united kingdom"],
  french: ["france", "macron"],
};

/// What a headline must share with the market. An answer named in full counts most (a team, a
/// person, a company), an acronym from the title next (NBA, Fed), any other title word least.
export function terms(title, answers = []) {
  const phrases = new Map();
  const add = (phrase, weight) => { const p = phrase.toLowerCase().trim(); if (p.length >= 3 && !STOP.has(p)) phrases.set(p, Math.max(phrases.get(p) ?? 0, weight)); };
  for (const raw of String(title ?? "").split(/[^A-Za-z0-9.'-]+/)) {
    const word = raw.replace(/^['.-]+|['.-]+$/g, "");
    const lower = word.toLowerCase();
    if (!lower || STOP.has(lower) || /^\d+$/.test(lower)) continue;
    const acronym = /^[A-Z]{2,5}$/.test(word) || lower === "fed";
    const coin = Object.values(MENTIONS).some((names) => names.includes(lower) && lower.length >= 4);
    if (lower.length >= 3 || acronym) add(lower, acronym || coin ? 2 : 1);
    for (const also of ALSO[lower] ?? []) add(also, 2);
  }
  for (const answer of answers.slice(0, 12)) {
    const name = String(answer ?? "").replace(/[^A-Za-z0-9.' -]+/g, " ").replace(/\s+/g, " ").trim();
    if (name.length >= 4 && /[a-z]/i.test(name) && !/^\d/.test(name)) add(name, 3);
  }
  return phrases;
}

/// The headlines that share enough with the market, best match first, newest among equals.
export function relevant(items, phrases, limit = 8) {
  const scored = [];
  for (const item of items) {
    const text = ` ${`${item.title} ${item.summary ?? ""}`.toLowerCase().replace(/[^a-z0-9.' ]+/g, " ")} `;
    let score = 0;
    for (const [phrase, weight] of phrases) if (text.includes(` ${phrase} `) || text.includes(` ${phrase}'`)) score += weight;
    if (score >= 2) scored.push({ item, score });
  }
  return scored.sort((a, b) => b.score - a.score || b.item.publishedAt - a.item.publishedAt).slice(0, limit)
    .map(({ item }) => ({ title: item.title, url: item.url, source: item.source, publishedAt: item.publishedAt, image: item.image, summary: item.summary }));
}

/// A day of headlines for a category, kept ten minutes.
export async function topicHeadlines({ store, category, fetchImpl = fetch, now = Date.now() }) {
  const key = TOPIC_FEEDS[category] ? category : "world";
  if (store) {
    const cached = await store.get(`news:topic:${key}`).catch(() => null);
    if (cached) { try { return JSON.parse(cached); } catch {} }
  }
  const lists = await Promise.all(TOPIC_FEEDS[key].map((feed) => fetchFeed(feed, fetchImpl)));
  const seen = new Set();
  const items = lists.flat().filter((i) => i.publishedAt <= now + 60_000 && now - i.publishedAt < 7 * 86_400_000)
    .sort((a, b) => b.publishedAt - a.publishedAt)
    .filter((i) => { const k = i.url.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; })
    .slice(0, 300);
  if (store && items.length) await store.set(`news:topic:${key}`, JSON.stringify(items), { ex: 600 }).catch(() => {});
  return items;
}

export async function eventNews({ store, category, title, answers = [], fetchImpl = fetch, now = Date.now() }) {
  const items = await topicHeadlines({ store, category, fetchImpl, now });
  return relevant(items, terms(title, answers));
}
