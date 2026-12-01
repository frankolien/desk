/// Messages between two Desk users who follow each other.
///
/// The sender is whoever owns the social token (web/api/_follows.mjs); a message is refused
/// unless both follow each other and neither has blocked the other. Reading needs the token too,
/// so a conversation is only ever read by the two people in it.
///
///   POST view=social-dm-send    { token, to, text }           → { message }
///   POST view=social-dm-thread  { token, with, before? }      → { messages, mutual, blocked }  (marks it read)
///   POST view=social-dm-inbox   { token }                     → { conversations, unread }
///   POST view=social-dm-block   { token, who, on }            → { blocked }
///   POST view=social-dm-report  { token, who, id?, reason? }  → { reported }
///   POST view=social-dm-device  { token, device, environment } (the phone's push token, for new-message pushes)

import crypto from "node:crypto";

import { cleanText } from "./_chat.mjs";
import { deskProfiles } from "./_profile.mjs";
import { limited as rateLimited, mutual, whoseToken } from "./_follows.mjs";

export const MAX_MESSAGE = 1_000;
export const KEEP_MESSAGES = 500;
export const KEEP_DAYS = 90;
const PAGE = 60;
const RATE = { dm: [20, 60], dmDay: [300, 86_400], dmBlock: [20, 60], dmReport: [10, 3_600] };

const evm = (value) => /^0x[a-fA-F0-9]{40}$/.test(String(value ?? ""));
const lower = (value) => String(value).toLowerCase();
const pair = (a, b) => [lower(a), lower(b)].sort().join(":");

export const DM_KEYS = {
  thread: (a, b) => `dm:c:${pair(a, b)}`,
  inbox: (address) => `dm:inbox:${lower(address)}`,
  unread: (address) => `dm:unread:${lower(address)}`,
  blocks: (address) => `dm:block:${lower(address)}`,
  devices: (address) => `dm:dev:${lower(address)}`,
  reports: "dm:reports",
};

/// A message as typed, with control characters gone and at most MAX_MESSAGE characters. Line
/// breaks are kept; nothing else about it is changed.
export function cleanMessage(value) {
  const text = String(value ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f\u200b-\u200f\u2028-\u202e]/g, "")
    .replace(/\n{3,}/g, "\n\n").trim();
  return text.length > MAX_MESSAGE ? text.slice(0, MAX_MESSAGE).trim() : text;
}

async function signedIn(store, token) {
  const me = await whoseToken(store, token);
  return me ? { me } : { refusal: { status: 401, body: { error: "Sign in to message people.", reason: "session" } } };
}

async function blockedEither(store, a, b) {
  const [ab, ba] = await Promise.all([store.sismember(DM_KEYS.blocks(a), lower(b)), store.sismember(DM_KEYS.blocks(b), lower(a))]);
  return { byMe: Number(ab) === 1, byThem: Number(ba) === 1 };
}

const parse = (raw) => { try { return JSON.parse(raw); } catch { return null; } };

export async function send(store, { token, to, text }, { now = Date.now(), push = null } = {}) {
  const { me, refusal } = await signedIn(store, token);
  if (refusal) return refusal;
  if (!evm(to) || lower(to) === me) return { status: 400, body: { error: "Someone to message is required." } };
  const body = cleanMessage(text);
  if (!body) return { status: 400, body: { error: "Write something first." } };
  const them = lower(to);
  const blocks = await blockedEither(store, me, them);
  if (blocks.byMe) return { status: 403, body: { error: "You blocked them. Unblock to message.", reason: "blocked" } };
  if (blocks.byThem) return { status: 403, body: { error: "You can't message them.", reason: "blocked" } };
  if (!(await mutual(store, me, them))) return { status: 403, body: { error: "You can only message people who follow you back.", reason: "mutual" } };
  if ((await rateLimited(store, "dm", me, RATE)) || (await rateLimited(store, "dmDay", me, RATE))) {
    return { status: 429, body: { error: "Slow down a little." } };
  }
  const message = { id: `${now.toString(36)}-${crypto.randomBytes(4).toString("hex")}`, from: me, at: now, text: body };
  const thread = DM_KEYS.thread(me, them);
  await store.rpush(thread, JSON.stringify(message));
  await store.ltrim(thread, -KEEP_MESSAGES, -1);
  await store.expire(thread, KEEP_DAYS * 86_400);
  await store.zadd(DM_KEYS.inbox(me), now, them);
  await store.zadd(DM_KEYS.inbox(them), now, me);
  await store.hincrby(DM_KEYS.unread(them), me, 1);
  if (push) await push({ to: them, from: me, text: body }).catch(() => {});
  return { status: 200, body: { message } };
}

export async function thread(store, { token, with: other, before }) {
  const { me, refusal } = await signedIn(store, token);
  if (refusal) return refusal;
  if (!evm(other)) return { status: 400, body: { error: "Someone to read is required." } };
  const them = lower(other);
  const all = (await store.lrange(DM_KEYS.thread(me, them), 0, -1)).map(parse).filter(Boolean);
  const cutoff = Number(before);
  const older = Number.isFinite(cutoff) && cutoff > 0 ? all.filter((m) => m.at < cutoff) : all;
  const messages = older.slice(-PAGE);
  await store.hdel(DM_KEYS.unread(me), them);
  const [isMutual, blocks] = await Promise.all([mutual(store, me, them), blockedEither(store, me, them)]);
  return { status: 200, body: { messages, more: older.length > messages.length, mutual: isMutual, blocked: blocks.byMe, blockedByThem: blocks.byThem } };
}

export async function inbox(store, { token }) {
  const { me, refusal } = await signedIn(store, token);
  if (refusal) return refusal;
  const peers = (await store.zrevrange(DM_KEYS.inbox(me), 0, 99)).filter(evm).map(lower);
  const [unread, blocked, profiles] = await Promise.all([store.hgetall(DM_KEYS.unread(me)), store.smembers(DM_KEYS.blocks(me)), deskProfiles(store, peers)]);
  const hidden = new Set(blocked.map(lower));
  const last = await Promise.all(peers.map((peer) => store.lrange(DM_KEYS.thread(me, peer), -1, -1).then((rows) => parse(rows?.[0]))));
  const conversations = peers.map((peer, i) => {
    const profile = profiles.get(peer) ?? null;
    return {
      with: peer, name: profile?.name ?? null, tag: profile?.tag ?? null, avatar: profile?.avatar ?? null,
      last: last[i] ? { text: last[i].text, at: last[i].at, mine: last[i].from === me } : null,
      unread: Number(unread?.[peer] ?? 0),
    };
  }).filter((c) => c.last && !hidden.has(c.with));
  return { status: 200, body: { conversations, unread: conversations.reduce((sum, c) => sum + c.unread, 0) } };
}

export async function block(store, { token, who, on }) {
  const { me, refusal } = await signedIn(store, token);
  if (refusal) return refusal;
  if (!evm(who) || lower(who) === me) return { status: 400, body: { error: "Someone to block is required." } };
  if (await rateLimited(store, "dmBlock", me, RATE)) return { status: 429, body: { error: "Slow down a little." } };
  if (on === false) await store.srem(DM_KEYS.blocks(me), lower(who));
  else await store.sadd(DM_KEYS.blocks(me), lower(who));
  return { status: 200, body: { blocked: on !== false } };
}

/// A report keeps the reported message's words, so a moderator can read what was said.
export async function reportMessage(store, { token, who, id, reason }, now = Date.now()) {
  const { me, refusal } = await signedIn(store, token);
  if (refusal) return refusal;
  if (!evm(who)) return { status: 400, body: { error: "Someone to report is required." } };
  if (await rateLimited(store, "dmReport", me, RATE)) return { status: 429, body: { error: "You've sent a lot of reports. Try later." } };
  const message = id ? (await store.lrange(DM_KEYS.thread(me, who), 0, -1)).map(parse).find((m) => m?.id === id && m.from === lower(who)) : null;
  const entry = { at: now, by: me, who: lower(who), message: message ?? null, reason: cleanText(reason) || null };
  await store.lpush(DM_KEYS.reports, JSON.stringify(entry));
  await store.ltrim(DM_KEYS.reports, 0, 499);
  return { status: 200, body: { reported: true } };
}

/// The phone's push token, kept per person (up to three phones) for new-message pushes.
export async function device(store, { token, device: pushToken, environment }) {
  const { me, refusal } = await signedIn(store, token);
  if (refusal) return refusal;
  if (!/^[0-9a-fA-F]{64,200}$/.test(String(pushToken ?? ""))) return { status: 400, body: { error: "A push token is required." } };
  const entry = { token: lower(pushToken), environment: environment === "production" ? "production" : "sandbox" };
  const held = parse(await store.get(DM_KEYS.devices(me))) ?? [];
  const kept = [entry, ...held.filter((d) => d?.token !== entry.token)].slice(0, 3);
  await store.set(DM_KEYS.devices(me), JSON.stringify(kept), { ex: KEEP_DAYS * 86_400 });
  return { status: 200, body: { devices: kept.length } };
}

/// A push to the recipient's phones: who wrote, and the start of what they said.
export function pusher(store, apns) {
  if (!apns) return null;
  return async ({ to, from, text }) => {
    const devices = parse(await store.get(DM_KEYS.devices(to))) ?? [];
    if (!devices.length) return;
    const profile = (await deskProfiles(store, [from])).get(from);
    const title = profile?.name ?? (profile?.tag ? `@${profile.tag}` : `${from.slice(0, 6)}…${from.slice(-4)}`);
    const payload = {
      aps: { alert: { title, body: text.length > 140 ? `${text.slice(0, 140)}…` : text }, sound: "default", "thread-id": `dm-${from}` },
      desk: { type: "dm", from },
    };
    await Promise.all(devices.map((d) => apns.send(d, payload, { collapseId: `dm-${from}` }).catch(() => null)));
    // An open HTTP/2 session would keep the function running after it has answered.
    apns.close();
  };
}
