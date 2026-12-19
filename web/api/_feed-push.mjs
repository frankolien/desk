import { KEYS } from "./_follows.mjs";

/// Now and then, a push about a real trade from Desk's feed: someone the person follows first,
/// else one of the biggest trades on it. Only trades the feed itself shows, never the person's
/// own, at most two a day in their time zone, none between 23:00 and 08:00.
export const FEED_DAILY_CAP = 2;
export const FEED_GAP_MS = 4 * 3_600_000;
/// The feed is looked at once every ten minutes, not every round.
export const FEED_EVERY_MS = 10 * 60_000;
const FRESH_S = 3 * 3_600;
export const BIG_TRADE_USD = 1_000;
const KINDS = new Set(["buy", "open", "bet"]);
const SENT_KEPT = 50;
const STATE_TTL_S = 3 * 86_400;
const TICK_KEY = "feedpush:tick";

export const feedStateKey = (id) => `feedpush:${id}`;
const addressKey = (address) => (/^0x/i.test(address) ? address.toLowerCase() : address);

export function validTimeZone(value) {
  if (typeof value !== "string" || value.length > 64 || !value) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return value;
  } catch {
    return null;
  }
}

export function localClock(timeZone, now) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(now));
  const part = (type) => parts.find((entry) => entry.type === type)?.value;
  return { hour: Number(part("hour")) % 24, day: `${part("year")}-${part("month")}-${part("day")}` };
}

export const isQuiet = (hour) => hour >= 23 || hour < 8;

const postValue = (post) => Number(post.kind === "open" ? post.size : post.amount);

/// The post to tell someone about, or null: a fresh trade from someone they follow, newest
/// first, else the biggest fresh trade on the feed. Their own trades and posts they have
/// already heard about are skipped.
export function pickPost(posts, { self, following, sent, now }) {
  const since = now / 1000 - FRESH_S;
  const fresh = (Array.isArray(posts) ? posts : []).filter((post) => post && KINDS.has(post.kind) && post.owner && post.id
    && post.at >= since && post.at <= now / 1000 + 60 && postValue(post) > 0
    && !sent.has(post.id) && !self.has(addressKey(post.owner)));
  const followed = fresh.filter((post) => following.has(addressKey(post.owner))).sort((a, b) => b.at - a.at);
  if (followed.length) return { post: followed[0], followed: true };
  const big = fresh.filter((post) => postValue(post) >= BIG_TRADE_USD).sort((a, b) => postValue(b) - postValue(a));
  return big.length ? { post: big[0], followed: false } : null;
}

function dollars(value) {
  const v = Math.abs(value);
  return v >= 1e6 ? `$${(v / 1e6).toFixed(1)}M` : `$${Math.round(v).toLocaleString("en-US")}`;
}

export function feedPayload(post, who, { followed }) {
  const amount = dollars(postValue(post));
  const title = post.kind === "buy" ? `${who} bought ${amount} of ${post.symbol}`
    : post.kind === "open" ? `${who} opened a ${amount} ${post.market} ${post.side === "short" ? "short" : "long"}`
      : `${who} bet ${amount} on ${post.side ? `“${post.side}”` : "a market"}`;
  const parts = [];
  if (post.kind === "bet" && post.subject) parts.push(post.subject);
  if (!followed && post.record && !String(post.record).startsWith("@")) parts.push(post.record);
  parts.push("Tap to see the trade.");
  return {
    aps: { alert: { title, body: parts.join("\n") }, sound: "default", "thread-id": "feed", "relevance-score": 0.3 },
    desk: {
      type: "feed", post: post.id, owner: post.owner, kind: post.kind,
      ...(post.symbol ? { symbol: post.symbol } : {}), ...(post.market ? { market: post.market } : {}),
      ...(post.chainIndex ? { chainIndex: post.chainIndex } : {}), ...(post.token ? { token: post.token } : {}),
    },
  };
}

/// Who a post is from, by a name Desk already has: the person's own label for that wallet, its
/// cached identity, the name it shared under, a known trader's handle. Never a raw address.
function nameFor(post, record, identity, followed) {
  const key = addressKey(post.owner);
  const own = record.names?.[key] ?? (record.wallets ?? []).find((wallet) => addressKey(wallet.address) === key)?.name;
  const handle = String(post.record ?? "").startsWith("@") ? post.record : null;
  return own || identity?.name || post.name || handle || (followed ? "Someone you follow" : post.shared ? "A Desk trader" : "A top trader");
}

async function following(store, record) {
  const out = new Set([...(record.traders ?? []), ...(record.copying ?? []), ...(record.wallets ?? []).map((wallet) => wallet.address)].map(addressKey));
  const me = record.account ?? record.me?.address;
  if (me) for (const address of await store.zrevrange(KEYS.following(me), 0, 1_999).catch(() => []) ?? []) out.add(addressKey(address));
  return out;
}

export async function feedDeliveries({ store, subscribers, posts, now = Date.now() }) {
  const none = { deliveries: [], events: 0 };
  if (!posts) return none;
  const wanting = subscribers.filter(({ record }) => record.feed === true && validTimeZone(record.tz));
  if (wanting.length === 0) return none;
  const tick = Number(await store.get(TICK_KEY));
  if (Number.isFinite(tick) && now - tick < FEED_EVERY_MS) return none;
  await store.set(TICK_KEY, String(now), { ex: 3_600 });

  const awake = wanting.map((entry) => ({ ...entry, clock: localClock(entry.record.tz, now) })).filter(({ clock }) => !isQuiet(clock.hour));
  if (awake.length === 0) return none;
  const list = await posts();
  if (!Array.isArray(list) || list.length === 0) return none;
  const states = await store.mget(awake.map(({ id }) => feedStateKey(id)));

  const picks = [];
  for (let index = 0; index < awake.length; index += 1) {
    const { id, record, clock } = awake[index];
    let state = {};
    try { state = JSON.parse(states[index] ?? "{}") ?? {}; } catch {}
    const count = state.day === clock.day ? Number(state.count) || 0 : 0;
    if (count >= FEED_DAILY_CAP || now - (Number(state.last) || 0) < FEED_GAP_MS) continue;
    const sent = new Set(Array.isArray(state.sent) ? state.sent : []);
    const self = new Set([record.account, record.me?.address, record.solana, record.perpOwner].filter(Boolean).map(addressKey));
    const pick = pickPost(list, { self, following: await following(store, record), sent, now });
    if (!pick) continue;
    picks.push({ id, record, pick, state: { day: clock.day, count: count + 1, last: now, sent: [pick.post.id, ...sent].slice(0, SENT_KEPT) } });
  }
  if (picks.length === 0) return none;

  const owners = [...new Set(picks.map(({ pick }) => addressKey(pick.post.owner)))];
  const cached = await store.mget(owners.map((owner) => `id2:${owner}`)).catch(() => owners.map(() => null));
  const identities = new Map(owners.map((owner, index) => { try { return [owner, JSON.parse(cached[index])]; } catch { return [owner, null]; } }));

  await store.setMany(picks.map(({ id, state }) => [feedStateKey(id), JSON.stringify(state), STATE_TTL_S]), STATE_TTL_S);
  const deliveries = picks.map(({ id, record, pick }) => ({
    id, record, part: "feed",
    payload: feedPayload(pick.post, nameFor(pick.post, record, identities.get(addressKey(pick.post.owner)), pick.followed), { followed: pick.followed }),
    collapseId: "feed",
  }));
  return { deliveries, events: deliveries.length };
}

/// The feed the app shows (Signals' Feed), from the copy the pulse view keeps in Redis. One
/// older than ten minutes is rebuilt in the background and used as it is meanwhile.
export function pulseFeed(store) {
  return async () => {
    const [{ pulse, PULSE_KEY }, { lastGood }] = await Promise.all([import("./_pulse.mjs"), import("./_swr.mjs")]);
    const { value } = await lastGood(store, PULSE_KEY, { freshMs: FEED_EVERY_MS, keepS: 86_400 }, () => pulse({ store }));
    return value?.posts ?? [];
  };
}
