import { connectedWallet, esc, identity, knownIdentity, navigate, toast } from "./app.js";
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

/// The unread count beside Messages in the top bar. Read only with a token already held, so
/// it never asks for the passkey.
export function startUnread() {
  const paint = (count) => {
    const badge = document.getElementById("msg-badge");
    if (!badge) return;
    badge.hidden = !count;
    badge.textContent = count > 9 ? "9+" : String(count);
  };
  const read = async () => {
    if (!me() || !storedToken()) { paint(0); return; }
    try { paint((await inbox()).unread ?? 0); } catch { paint(0); }
  };
  read();
  setInterval(() => { if (!document.hidden) read(); }, 30_000);
  for (const event of ["wallet", "session", "route"]) document.addEventListener(event, read);
}

const quiet = (error) => error?.reason === "signin" || error?.reason === "locked";

/// Follows or unfollows a Desk user on Desk's graph; following also turns their trade alerts
/// on, as on the phone. Returns the server's sentence when it refuses, or null.
export async function followDeskUser(address, on, name = null) {
  try {
    await setFollowing(address, on);
  } catch (error) {
    // Signed out or locked: the passkey sheet is already up.
    return quiet(error) ? null : error.message;
  }
  const { setTracked } = await import("./follows.js");
  setTracked(address, on, name);
  if (on) toast({ title: "Following", sub: "You'll get their top moves." });
  return null;
}

/// Under a Desk user's name: their bio, follower counts, "Follows you", and Message. `onChange`
/// runs after every paint, so the caller can keep its Follow button in step.
export function socialBar(host, address, { onList, onChange } = {}) {
  const key = String(address ?? "").toLowerCase();
  if (!EVM.test(key)) { host.innerHTML = ""; host.hidden = true; return { desk: () => false, following: () => false, follow: async () => null, destroy() {} }; }
  let note = "";
  let noteTimer = null;
  const paint = () => {
    if (!host.isConnected) return;
    const g = cachedGraph(key);
    const bio = knownIdentity(key)?.bio;
    const mine = isMe(key);
    const counts = g && (g.onDesk || mine) ? `<div class="soc-counts">
        <button type="button" data-soc-list="followers"><b class="num">${g.followers.toLocaleString("en-US")}</b> ${g.followers === 1 ? "Follower" : "Followers"}</button>
        <button type="button" data-soc-list="following"><b class="num">${g.following.toLocaleString("en-US")}</b> Following</button>
        ${mine ? "" : `<button class="btn btn-ghost btn-xs${g.mutual ? "" : " soc-off"}" type="button" data-soc-message>Message</button>`}
      </div>${g.followsViewer && !mine ? `<div class="soc-note">${g.mutual ? "You follow each other" : "Follows you"}</div>` : ""}` : "";
    host.innerHTML = `${bio ? `<p class="soc-bio">${esc(bio)}</p>` : ""}${counts}${note ? `<div class="soc-note soc-problem">${esc(note)}</div>` : ""}`;
    host.hidden = !host.innerHTML;
    onChange?.();
  };
  const show = (text) => {
    note = text;
    paint();
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => { note = ""; paint(); }, 3500);
  };
  const onClick = (event) => {
    const which = event.target.closest("[data-soc-list]");
    if (which) { onList?.(which.dataset.socList); return; }
    if (event.target.closest("[data-soc-message]")) {
      if (cachedGraph(key)?.mutual) navigate(`/app/messages/${key}`);
      else show("You can only message people who follow you back.");
    }
  };
  const onSocial = () => paint();
  host.addEventListener("click", onClick);
  document.addEventListener("social", onSocial);
  paint();
  graph(key).then(paint).catch(() => {});
  if (!knownIdentity(key)) identity(key).then(paint).catch(() => {});
  return {
    desk: () => Boolean(cachedGraph(key)?.onDesk) && !isMe(key),
    following: () => Boolean(cachedGraph(key)?.viewerFollows),
    async follow(name) {
      const problem = await followDeskUser(key, !cachedGraph(key)?.viewerFollows, name);
      if (problem) show(problem); else paint();
      return problem;
    },
    destroy() { clearTimeout(noteTimer); host.removeEventListener("click", onClick); document.removeEventListener("social", onSocial); },
  };
}
