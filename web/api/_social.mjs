/// Reactions, comments and shared trades on the feed.
///
/// A person is identified the way the market rooms identify them: by the phone's install
/// secret, hashed. The name and address beside a comment are what the app claimed. A shared
/// trade is different: it is checked against the venue before it is posted, so a post that
/// says someone bet $50 on Arsenal is one Jupiter has on record.
///
///   POST view=social          { ids, install }            counts for posts, and the caller's own reactions
///   POST view=social-react    { id, emoji, install }      a reaction on or off
///   GET  view=social-comments&post=&install=              a post's comments
///   POST view=social-comment  { id, install, address, name, text }
///   POST view=social-share    { install, address, name, owner, kind, ..., note }   a Desk trader's own trade

import crypto from "node:crypto";
import { cleanName, cleanText, who } from "./_chat.mjs";
import { blockedWhos, hiddenMessageIDs } from "./_moderation.mjs";

export const EMOJIS = ["fire", "rocket", "eyes", "laugh"];
export const COMMENTS_CAP = 200;
export const SHARED_CAP = 300;
const PAGE = 80;
const RATE = { react: [20, 10], comment: [3, 10], share: [5, 60] };

const COUNTS = "social:counts";
const mineKey = (whoId) => `social:mine:${whoId}`;
const commentsKey = (post) => `social:c:${post}`;
export const SHARED = "social:shared";

const validInstall = (value) => /^[a-f0-9]{64}$/.test(String(value ?? ""));
const validId = (value) => typeof value === "string" && value.length > 0 && value.length <= 600;
/// A post's key: short, the same for everyone, and safe in a Redis key.
export const postKey = (id) => crypto.createHash("sha256").update(`post:${id}`).digest("hex").slice(0, 20);

async function limited(store, kind, install) {
  const [limit, seconds] = RATE[kind];
  const key = `social:rate:${kind}:${who(install)}`;
  const sent = await store.incr(key);
  if (sent === 1) await store.expire(key, seconds);
  return sent > limit;
}

/// Counts for many posts in two commands: every count lives in one hash, and the caller's own
/// reactions in one set.
export async function counts(store, { ids, install }) {
  const list = (Array.isArray(ids) ? ids : []).filter(validId).slice(0, 150);
  const keys = list.map(postKey);
  const fields = keys.flatMap((k) => [...EMOJIS.map((e) => `${k}:${e}`), `${k}:c`]);
  const [values, mine] = await Promise.all([
    fields.length ? store.hmget(COUNTS, ...fields) : [],
    validInstall(install) ? store.smembers(mineKey(who(install))) : [],
  ]);
  const own = new Set(mine);
  const out = {};
  list.forEach((id, index) => {
    const at = index * (EMOJIS.length + 1);
    const reactions = {};
    EMOJIS.forEach((emoji, j) => { const n = Number(values[at + j]) || 0; if (n > 0) reactions[emoji] = n; });
    const comments = Number(values[at + EMOJIS.length]) || 0;
    const mineHere = EMOJIS.filter((emoji) => own.has(`${keys[index]}:${emoji}`));
    if (Object.keys(reactions).length || comments || mineHere.length) out[id] = { reactions, comments, mine: mineHere };
  });
  return { status: 200, body: { counts: out } };
}

/// A reaction on, or off when it was already on.
export async function react(store, { id, emoji, install }) {
  if (!validId(id) || !EMOJIS.includes(emoji)) return { status: 400, body: { error: "A post and a reaction are required." } };
  if (!validInstall(install)) return { status: 401, body: { error: "This install is not recognised." } };
  if (await limited(store, "react", install)) return { status: 429, body: { error: "Slow down a little." } };
  const key = postKey(id), field = `${key}:${emoji}`, mine = mineKey(who(install));
  const had = Number(await store.sismember(mine, field)) === 1;
  if (had) await store.srem(mine, field); else await store.sadd(mine, field);
  const count = Math.max(0, Number(await store.hincrby(COUNTS, field, had ? -1 : 1)));
  return { status: 200, body: { on: !had, count } };
}

export async function readComments(store, { post }) {
  if (!validId(post)) return { status: 400, body: { error: "A post is required." } };
  const [raw, hidden, blocked] = await Promise.all([store.lrange(commentsKey(postKey(post)), 0, PAGE - 1), hiddenMessageIDs(store), blockedWhos(store)]);
  const comments = raw.map((entry) => { try { return JSON.parse(entry); } catch { return null; } })
    .filter((c) => c && !hidden.has(c.id) && !blocked.has(c.who)).reverse();
  return { status: 200, body: { comments } };
}

export async function comment(store, { id, install, address, name, text }, now = Date.now()) {
  if (!validId(id)) return { status: 400, body: { error: "A post is required." } };
  if (!validInstall(install)) return { status: 401, body: { error: "This install is not recognised." } };
  const body = cleanText(text);
  if (!body) return { status: 400, body: { error: "Write something first." } };
  if ((await blockedWhos(store)).has(who(install))) return { status: 403, body: { error: "You can't comment right now." } };
  if (await limited(store, "comment", install)) return { status: 429, body: { error: "Slow down a little." } };
  const entry = {
    id: `${now.toString(36)}-${crypto.randomBytes(4).toString("hex")}`, at: now, who: who(install),
    address: /^0x[a-fA-F0-9]{40}$/.test(String(address ?? "")) ? String(address).toLowerCase() : null,
    name: cleanName(name) || null, text: body,
  };
  const key = commentsKey(postKey(id));
  await store.lpush(key, JSON.stringify(entry));
  await store.ltrim(key, 0, COMMENTS_CAP - 1);
  await store.hincrby(COUNTS, `${postKey(id)}:c`, 1);
  return { status: 200, body: { comment: entry } };
}

/// A Desk trader's own trade, posted to the feed once the venue has it on record. `verify`
/// answers whether `owner` (their Solana account) made that trade in the last half hour.
export async function share(store, input, { verify, now = Date.now() }) {
  const { install, address, name, owner, kind, note } = input ?? {};
  if (!validInstall(install)) return { status: 401, body: { error: "This install is not recognised." } };
  if (!/^0x[a-fA-F0-9]{40}$/.test(String(address ?? "")) || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(owner ?? ""))) return { status: 400, body: { error: "A wallet is required." } };
  if (!["bet", "open"].includes(kind)) return { status: 400, body: { error: "Only bets and trades can be shared." } };
  if ((await blockedWhos(store)).has(who(install))) return { status: 403, body: { error: "You can't post right now." } };
  if (await limited(store, "share", install)) return { status: 429, body: { error: "Slow down a little." } };
  const found = await verify({ owner, kind, input, now });
  if (!found) return { status: 404, body: { error: "That trade isn't on record yet. Try again in a moment." } };
  const post = {
    ...found, id: `desk:${found.id}`, owner: String(address).toLowerCase(), shared: true,
    name: cleanName(name) || null, note: cleanText(note) || null, who: who(install), at: found.at,
  };
  await store.lpush(SHARED, JSON.stringify(post));
  await store.ltrim(SHARED, 0, SHARED_CAP - 1);
  return { status: 200, body: { post } };
}

/// The trades Desk traders shared, newest first, without hidden or blocked ones.
export async function sharedPosts(store) {
  if (!store) return [];
  const [raw, hidden, blocked] = await Promise.all([store.lrange(SHARED, 0, SHARED_CAP - 1), hiddenMessageIDs(store), blockedWhos(store)]);
  return raw.map((entry) => { try { return JSON.parse(entry); } catch { return null; } })
    .filter((p) => p && !hidden.has(p.id) && !blocked.has(p.who))
    .map(({ who: _who, ...post }) => post);
}
