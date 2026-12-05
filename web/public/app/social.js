import { connectedWallet } from "./app.js";
import { session } from "./session.js";

// Desk users following and messaging each other (web/api/_follows.mjs, _dm.mjs). The server
// trusts a token it handed out for a wallet signature over "Desk social / address / time", the
// same message the phone signs; the token is kept in this browser, one per account.

const ENDPOINT = "/api/activity";
const EVM = /^0x[0-9a-fA-F]{40}$/;
const tokenKey = (address) => `desk.web.social.${address.toLowerCase()}`;

export class SocialError extends Error {
  constructor(sentence, reason = null) { super(sentence); this.reason = reason; }
}

/// The signed-in Desk account's wallet, lowercased: only a passkey account can sign for it.
export function me() {
  const wallet = connectedWallet();
  return wallet?.via === "passkey" && EVM.test(wallet.address ?? "") ? wallet.address.toLowerCase() : null;
}

export const isMe = (address) => Boolean(me()) && String(address ?? "").toLowerCase() === me();

async function send(url, init) {
  let response;
  try { response = await fetch(url, init); } catch { throw new SocialError("Desk couldn't be reached. Try again."); }
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new SocialError(body?.error ?? "That didn't go through. Try again.", body?.reason ?? null);
  return body;
}

const post = (view, payload) => send(`${ENDPOINT}?view=${view}`, {
  method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(payload),
});

function get(view, query) {
  const params = new URLSearchParams({ view });
  for (const [key, value] of Object.entries(query)) if (value != null && value !== "") params.set(key, value);
  return send(`${ENDPOINT}?${params}`, { headers: { accept: "application/json" } });
}

export function storedToken(address = me()) {
  if (!address) return null;
  try { const token = localStorage.getItem(tokenKey(address)); return /^[a-f0-9]{64}$/.test(token ?? "") ? token : null; } catch { return null; }
}

function forget(address) { try { localStorage.removeItem(tokenKey(address)); } catch {} }

/// The token, signing for one when there is none and the keys are in memory. With `prompt`,
/// a locked account is asked for its passkey (the caller tries again after).
export async function token({ prompt = true } = {}) {
  const address = me();
  if (!address) {
    if (prompt) document.dispatchEvent(new CustomEvent("desk:unlock"));
    throw new SocialError("Sign in with your passkey first.", "signin");
  }
  const held = storedToken(address);
  if (held) return held;
  const current = session();
  if (!current || current.address.toLowerCase() !== address) {
    if (prompt) document.dispatchEvent(new CustomEvent("desk:unlock"));
    throw new SocialError("Unlock with your passkey first.", "locked");
  }
  const timestamp = Date.now();
  const signature = await current.wallet.account.signMessage({ message: `Desk social\n${address}\n${timestamp}` });
  const answer = await post("social-session", { address, timestamp, signature });
  try { localStorage.setItem(tokenKey(address), answer.token); } catch {}
  return answer.token;
}

/// Runs `work` with the token; one the server no longer knows is dropped and made again once.
export async function withToken(work, options) {
  const held = await token(options);
  try {
    return await work(held);
  } catch (error) {
    if (error?.reason !== "session") throw error;
    forget(me());
    return work(await token(options));
  }
}

// Counts and who follows whom, kept for the screens that show them.
const graphs = new Map();
export const cachedGraph = (address) => graphs.get(String(address).toLowerCase()) ?? null;

export async function graph(address) {
  const fresh = await get("social-graph", { address, viewer: me() });
  graphs.set(String(address).toLowerCase(), fresh);
  return fresh;
}

export const list = (address, which, q = "") => get("social-follows", { address, list: which, q, viewer: me() }).then((out) => out.rows ?? []);
export const suggested = () => get("social-suggested", { viewer: me() }).then((out) => out.rows ?? []);

export async function setFollowing(address, on) {
  const answer = await withToken((t) => post("social-follow", { token: t, target: address, on }));
  const key = String(address).toLowerCase();
  const old = graphs.get(key);
  if (old) graphs.set(key, { ...old, followers: answer.followers, viewerFollows: answer.following, mutual: answer.following && old.followsViewer });
  const mine = me();
  if (mine) graph(mine).catch(() => {});
  document.dispatchEvent(new CustomEvent("social", { detail: { address: key, following: answer.following } }));
  return answer;
}

export const inbox = () => withToken((t) => post("social-dm-inbox", { token: t }), { prompt: false });
export const thread = (peer, before = null) => withToken((t) => post("social-dm-thread", { token: t, with: peer, ...(before ? { before } : {}) }), { prompt: false });
export const sendMessage = (peer, text) => withToken((t) => post("social-dm-send", { token: t, to: peer, text })).then((out) => out.message);
export const block = (peer, on) => withToken((t) => post("social-dm-block", { token: t, who: peer, on }));
export const report = (peer, id = null) => withToken((t) => post("social-dm-report", { token: t, who: peer, ...(id ? { id } : {}) }));

/// The Following list kept under the account: read without `list`, saved with it.
export const tracked = (list) => withToken((t) => post("social-tracked", { token: t, ...(list ? { list } : {}) }), { prompt: false });

// Disconnecting forgets the account's token, so the next person at this browser can't act as it.
let lastMe = null;
queueMicrotask(() => { try { lastMe = me(); } catch {} });
document.addEventListener("wallet", () => {
  const now = me();
  if (lastMe && !connectedWallet()) forget(lastMe);
  lastMe = now;
});
