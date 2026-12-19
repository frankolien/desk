/// Desk users following each other.
///
/// Who someone is comes from their wallet, never from what the app says. The first time a person
/// follows or messages, the app signs "Desk social / address / time" with their wallet (one Face
/// ID); the server checks the signature and hands back a random token, kept on the phone. Every
/// later write carries that token, and the server looks up whose it is. The graph itself is
/// public, like follower counts anywhere.
///
///   POST view=social-session   { address, timestamp, signature }   → { token, address, expiresAt }
///   POST view=social-follow    { token, target, on }                → { following, followers }
///   GET  view=social-graph&address=&viewer=                         counts and who follows whom
///   GET  view=social-follows&address=&list=followers|following&q=   a list, with profiles
///   GET  view=social-suggested&viewer=                              Desk users worth following
///   POST view=social-tracked   { token, list? }                     the Following list in Signals,
///                                                                   saved when `list` is sent

import crypto from "node:crypto";
import { verifyMessage } from "viem";

import { deskProfiles, readProfile } from "./_profile.mjs";

export const SESSION_DAYS = 90;
export const SIGNATURE_WINDOW_MS = 10 * 60_000;
export const MAX_FOLLOWING = 2_000;
const LIST_PAGE = 100;
const RATE = { session: [6, 600], follow: [30, 60] };

const evm = (value) => /^0x[a-fA-F0-9]{40}$/.test(String(value ?? ""));
const lower = (value) => String(value).toLowerCase();
const tokenHash = (token) => crypto.createHash("sha256").update(`social:${token}`).digest("hex");

export const KEYS = {
  session: (token) => `fl:s:${tokenHash(token)}`,
  following: (address) => `fl:following:${lower(address)}`,
  followers: (address) => `fl:followers:${lower(address)}`,
  users: "fl:users",
  popular: "fl:popular",
  rate: (kind, who) => `fl:rate:${kind}:${who}`,
  tracked: (address) => `fl:tracked:${lower(address)}`,
};

export const MAX_TRACKED = 25;
const solana = (value) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(value ?? ""));

/// The wallets someone watches in Signals, with their own names and alert settings. Private:
/// only the owner's token reads or writes it. Rows that can't be read are dropped, not refused.
export function parseTracked(list) {
  if (!Array.isArray(list)) return null;
  const out = [], seen = new Set();
  for (const row of list.slice(0, MAX_TRACKED)) {
    const raw = String(row?.address ?? "");
    const address = evm(raw) ? lower(raw) : solana(raw) ? raw : null;
    if (!address || seen.has(address)) continue;
    seen.add(address);
    const minUsd = Number(row.minUsd);
    out.push({
      address,
      name: String(row.name ?? "").slice(0, 24),
      minUsd: Number.isFinite(minUsd) && minUsd >= 0 && minUsd <= 1e9 ? minUsd : 250,
      firstBuysOnly: row.firstBuysOnly === true,
    });
  }
  return out;
}

export async function tracked(store, { token, list }, now = Date.now()) {
  const me = await whoseToken(store, token);
  if (!me) return { status: 401, body: { error: "Sign in to keep your list.", reason: "session" } };
  if (list !== undefined) {
    const rows = parseTracked(list);
    if (!rows) return { status: 400, body: { error: "A list is required." } };
    if (await limited(store, "follow", me)) return { status: 429, body: { error: "Slow down a little." } };
    await store.set(KEYS.tracked(me), JSON.stringify({ list: rows, at: now }));
    return { status: 200, body: { list: rows, at: now } };
  }
  let saved = null;
  try { saved = JSON.parse((await store.get(KEYS.tracked(me))) ?? "null"); } catch { saved = null; }
  if (saved) return { status: 200, body: { list: saved.list ?? [], at: saved.at ?? null } };
  return { status: 200, body: { list: await trackedFromAlerts(store, me), at: null } };
}

/// Before the list was kept here, each install sent it with its alert subscription
/// (`alerts:sub:<id>`, `wallets`, with the phone's own wallet in `me`). Those that are still
/// stored are the list a reinstall gets back the first time.
export async function trackedFromAlerts(store, me) {
  const ids = (await store.smembers("alerts:subs")) ?? [];
  const rows = [];
  for (let i = 0; i < ids.length; i += 100) {
    const records = await store.mget(ids.slice(i, i + 100).map((id) => `alerts:sub:${id}`));
    for (const text of records ?? []) {
      let record = null;
      try { record = text ? JSON.parse(text) : null; } catch { record = null; }
      if (record && lower(record.me?.address ?? "") === me && Array.isArray(record.wallets)) rows.push(...record.wallets);
    }
  }
  return parseTracked(rows) ?? [];
}

export function sessionMessage(address, timestamp) {
  return `Desk social\n${lower(address)}\n${timestamp}`;
}

export async function limited(store, kind, who, rates = RATE) {
  const [limit, seconds] = rates[kind];
  const key = KEYS.rate(kind, who);
  const sent = await store.incr(key);
  if (sent === 1) await store.expire(key, seconds);
  return sent > limit;
}

/// A token for a wallet that just proved it holds its key.
export async function openSession(store, body, { now = Date.now(), verify = verifyMessage } = {}) {
  const address = String(body?.address ?? "");
  if (!evm(address)) return { status: 400, body: { error: "A wallet address is required." } };
  const timestamp = Number(body?.timestamp);
  if (!Number.isInteger(timestamp) || Math.abs(now - timestamp) > SIGNATURE_WINDOW_MS) {
    return { status: 400, body: { error: "This request is too old. Try again." } };
  }
  const signature = String(body?.signature ?? "");
  if (!/^0x[a-fA-F0-9]{130}$/.test(signature)) return { status: 400, body: { error: "A wallet signature is required." } };
  if (await limited(store, "session", lower(address))) return { status: 429, body: { error: "Give it a moment and try again." } };
  let valid = false;
  try { valid = await verify({ address, message: sessionMessage(address, timestamp), signature }); } catch { valid = false; }
  if (!valid) return { status: 401, body: { error: "That signature does not belong to this wallet." } };
  const token = crypto.randomBytes(32).toString("hex");
  await store.set(KEYS.session(token), lower(address), { ex: SESSION_DAYS * 86_400 });
  await store.sadd(KEYS.users, lower(address));
  return { status: 200, body: { token, address: lower(address), expiresAt: now + SESSION_DAYS * 86_400_000 } };
}

/// Whose token this is, or null.
export async function whoseToken(store, token) {
  if (!/^[a-f0-9]{64}$/.test(String(token ?? ""))) return null;
  const address = await store.get(KEYS.session(token)).catch(() => null);
  return evm(address) ? lower(address) : null;
}

/// Someone can be followed once they are on Desk: they've signed in to social, or hold a profile.
export async function isDeskUser(store, address) {
  if (!evm(address)) return false;
  if (Number(await store.sismember(KEYS.users, lower(address))) === 1) return true;
  const profile = await readProfile(store, address);
  return Boolean(profile && (profile.tag || profile.name || profile.image));
}

export async function follow(store, { token, target, on }, now = Date.now()) {
  const me = await whoseToken(store, token);
  if (!me) return { status: 401, body: { error: "Sign in to follow people.", reason: "session" } };
  if (!evm(target)) return { status: 400, body: { error: "Someone to follow is required." } };
  const them = lower(target);
  if (them === me) return { status: 400, body: { error: "You can't follow yourself." } };
  if (await limited(store, "follow", me)) return { status: 429, body: { error: "Slow down a little." } };
  if (on !== false) {
    if (!(await isDeskUser(store, them))) return { status: 404, body: { error: "They aren't on Desk yet." } };
    const already = (await store.zscore(KEYS.following(me), them)) != null;
    if (!already && Number(await store.zcard(KEYS.following(me))) >= MAX_FOLLOWING) {
      return { status: 409, body: { error: `You can follow up to ${MAX_FOLLOWING.toLocaleString("en-US")} people.` } };
    }
    if (!already) {
      await store.zadd(KEYS.following(me), now, them);
      await store.zadd(KEYS.followers(them), now, me);
    }
  } else {
    await store.zrem(KEYS.following(me), them);
    await store.zrem(KEYS.followers(them), me);
  }
  const followers = Number(await store.zcard(KEYS.followers(them)));
  await store.zadd(KEYS.popular, followers, them);
  return { status: 200, body: { following: on !== false, followers } };
}

/// Before Desk users could follow each other, following someone meant getting their trade
/// alerts, kept in each phone's alert subscription (`traders`, with the phone's own wallet in
/// `me`). Those follows of Desk users count here too. Only adds: unfollowing stays a choice made
/// on the profile.
export async function carryAlertFollows(store, record, now = Date.now()) {
  const me = record?.me?.address;
  if (!evm(me) || !Array.isArray(record.traders)) return 0;
  let added = 0;
  for (const target of record.traders) {
    const them = lower(target);
    if (!evm(them) || them === lower(me)) continue;
    if ((await store.zscore(KEYS.following(me), them)) != null) continue;
    if (!(await isDeskUser(store, them))) continue;
    await store.zadd(KEYS.following(me), now, them);
    await store.zadd(KEYS.followers(them), now, lower(me));
    await store.zadd(KEYS.popular, Number(await store.zcard(KEYS.followers(them))), them);
    added += 1;
  }
  return added;
}

/// Once per deployment of this rule: every stored alert subscription's follows, carried over.
export async function carryAllAlertFollows(store, now = Date.now()) {
  if (!(await store.set("fl:carried:1", String(now), { nx: true }))) return 0;
  const ids = (await store.smembers("alerts:subs")) ?? [];
  let added = 0;
  for (let i = 0; i < ids.length; i += 100) {
    const records = await store.mget(ids.slice(i, i + 100).map((id) => `alerts:sub:${id}`));
    for (const text of records ?? []) {
      try { if (text) added += await carryAlertFollows(store, JSON.parse(text), now); } catch {}
    }
  }
  return added;
}

export async function follows(store, a, b) {
  if (!evm(a) || !evm(b)) return false;
  return (await store.zscore(KEYS.following(a), lower(b))) != null;
}

/// Both follow each other: the only pairs that may message.
export async function mutual(store, a, b) {
  const [ab, ba] = await Promise.all([follows(store, a, b), follows(store, b, a)]);
  return ab && ba;
}

export async function graph(store, { address, viewer }) {
  if (!evm(address)) return { status: 400, body: { error: "A wallet address is required." } };
  await carryAllAlertFollows(store).catch(() => 0);
  const [followers, following, viewerFollows, followsViewer, onDesk] = await Promise.all([
    store.zcard(KEYS.followers(address)),
    store.zcard(KEYS.following(address)),
    evm(viewer) ? follows(store, viewer, address) : false,
    evm(viewer) ? follows(store, address, viewer) : false,
    isDeskUser(store, address),
  ]);
  return {
    status: 200,
    body: {
      address: lower(address), onDesk, followers: Number(followers), following: Number(following),
      viewerFollows, followsViewer, mutual: viewerFollows && followsViewer,
    },
  };
}

async function rows(store, addresses, viewer) {
  const profiles = await deskProfiles(store, addresses);
  const counts = await Promise.all(addresses.map((a) => store.zcard(KEYS.followers(a))));
  const viewed = evm(viewer) ? await Promise.all(addresses.map((a) => follows(store, viewer, a))) : addresses.map(() => false);
  return addresses.map((address, i) => {
    const profile = profiles.get(address) ?? null;
    return {
      address, name: profile?.name ?? null, tag: profile?.tag ?? null, avatar: profile?.avatar ?? null,
      followers: Number(counts[i]) || 0, viewerFollows: viewed[i],
    };
  });
}

function matches(row, query) {
  if (!query) return true;
  const q = query.toLowerCase().replace(/^@/, "");
  return row.address.includes(q) || (row.tag ?? "").includes(q) || (row.name ?? "").toLowerCase().includes(q);
}

export async function list(store, { address, list: which, q, viewer }) {
  if (!evm(address)) return { status: 400, body: { error: "A wallet address is required." } };
  if (!["followers", "following"].includes(which)) return { status: 400, body: { error: "followers or following." } };
  const key = which === "followers" ? KEYS.followers(address) : KEYS.following(address);
  const query = String(q ?? "").trim().slice(0, 40);
  // A search looks further back than one page, then keeps the first page of matches.
  const members = (await store.zrevrange(key, 0, query ? 999 : LIST_PAGE - 1)).filter(evm).map(lower);
  const all = await rows(store, members, viewer);
  return { status: 200, body: { list: which, rows: all.filter((row) => matches(row, query)).slice(0, LIST_PAGE) } };
}

/// The most-followed Desk users the viewer doesn't already follow.
export async function suggested(store, { viewer }) {
  const top = (await store.zrevrange(KEYS.popular, 0, 60)).filter(evm).map(lower);
  // Early on few people have followers: everyone signed in fills the rest.
  if (top.length < 30) {
    const known = (await store.smembers(KEYS.users)).filter(evm).map(lower);
    for (const address of known) if (!top.includes(address) && top.length < 60) top.push(address);
  }
  const others = top.filter((a) => a !== lower(viewer ?? ""));
  const all = await rows(store, others, viewer);
  return { status: 200, body: { rows: all.filter((row) => !row.viewerFollows).slice(0, 30) } };
}
