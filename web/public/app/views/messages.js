import { $, esc, ago, short, knownIdentity, identity, person, hydratePeople, poll, toast } from "../app.js";
import { block, inbox, isMe, list, me, report, sendMessage, storedToken, thread } from "../social.js";
import { isUnlocked } from "../session.js";

// Messages between Desk users who follow each other (web/api/_dm.mjs): the inbox beside the
// open conversation. Both are polled while the page is open, as on the phone.

const CSS = `<style>
.msg { display: grid; grid-template-columns: 300px minmax(0, 1fr); height: calc(100dvh - var(--topbar) - var(--status) - 62px); min-height: 420px; border: 1px solid var(--line); border-radius: 12px; overflow: hidden; background: var(--card); }
.msg-side { display: flex; flex-direction: column; min-height: 0; border-right: 1px solid var(--line); }
.msg-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; height: 56px; padding: 0 14px; border-bottom: 1px solid var(--line); flex: none; }
.msg-head h1 { margin: 0; font-size: 16px; font-weight: 800; }
.msg-convs { flex: 1; overflow-y: auto; padding: 6px; }
.msg-conv { display: grid; grid-template-columns: 36px minmax(0, 1fr) auto; align-items: center; gap: 10px; padding: 9px 8px; border-radius: 10px; color: inherit; }
.msg-conv:hover { background: var(--chip); }
.msg-conv[aria-current="page"] { background: var(--chip-hover); }
.msg-conv .name { display: grid; gap: 2px; min-width: 0; }
.msg-conv .name b { font-size: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.msg-conv .name span { font-size: 12px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.msg-conv .when { display: grid; justify-items: end; gap: 5px; font-size: 11px; color: var(--faint); }
.msg-conv .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--brand); }
.msg-pick { display: flex; padding: 9px 8px; border-radius: 10px; }
.msg-pick:hover { background: var(--chip); }
.msg-back { display: none; }
.msg-main { display: flex; flex-direction: column; min-height: 0; min-width: 0; }
.msg-main .msg-head .person { pointer-events: auto; }
.msg-tools { display: flex; gap: 6px; }
.msg-body { flex: 1; overflow-y: auto; padding: 14px 18px; display: flex; flex-direction: column; gap: 6px; }
.msg-bubble { position: relative; max-width: min(520px, 78%); padding: 8px 12px; border-radius: 16px; background: var(--card-2); border: 1px solid var(--line); font-size: 14px; line-height: 1.4; white-space: pre-wrap; overflow-wrap: anywhere; align-self: flex-start; }
.msg-bubble.own { align-self: flex-end; background: var(--brand); border-color: transparent; color: #fff; }
.msg-bubble time { display: block; margin-top: 3px; font-size: 10px; opacity: .6; }
.msg-bubble [data-report] { position: absolute; top: 50%; left: calc(100% + 6px); transform: translateY(-50%); opacity: 0; white-space: nowrap; }
.msg-bubble:hover [data-report] { opacity: 1; }
.msg-more { align-self: center; }
.msg-compose { flex: none; display: flex; align-items: flex-end; gap: 8px; padding: 10px 14px; border-top: 1px solid var(--line); }
.msg-compose textarea { flex: 1; min-height: 40px; max-height: 120px; resize: none; padding: 10px 12px; border-radius: 12px; border: 1px solid var(--line); background: var(--card-2); color: var(--text); font: inherit; font-size: 14px; outline: none; }
.msg-compose textarea:focus { border-color: var(--line-strong); }
.msg-closed { flex: none; padding: 14px 18px; border-top: 1px solid var(--line); font-size: 13px; color: var(--muted); text-align: center; }
.msg-problem { padding: 0 14px 8px; font-size: 12px; font-weight: 600; color: var(--fall); }
.msg-gate { display: grid; justify-items: center; gap: 12px; padding: 60px 16px; text-align: center; color: var(--muted); font-size: 13px; }
.msg-gate b { color: var(--text); font-size: 16px; }
@media (max-width: 760px) {
  .msg { grid-template-columns: minmax(0, 1fr); }
  .msg[data-open="thread"] .msg-side, .msg[data-open="list"] .msg-main { display: none; }
  .msg-back { display: inline-flex; }
}
</style>`;

const INBOX_MS = 8_000;
const THREAD_MS = 4_000;
let lastInbox = null;

const label = (row) => row?.name ?? (row?.tag ? `@${row.tag}` : null);
const idFor = (address, row) => (label(row) ? { name: label(row), avatar: row.avatar ?? null } : knownIdentity(address) ?? undefined);
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const quiet = (error) => error?.reason === "signin" || error?.reason === "locked";

export default async function mount(el, params) {
  const peer = /^0x[0-9a-fA-F]{40}$/.test(params.address ?? "") ? params.address.toLowerCase() : null;
  const stops = [];
  const cleanup = () => { for (const stop of stops.splice(0)) { try { stop(); } catch {} } };

  const gate = () => {
    cleanup();
    const signedIn = Boolean(me());
    el.innerHTML = `${CSS}<div class="msg-gate">
      <b>${signedIn ? "Unlock to read your messages" : "Messages"}</b>
      <span>${signedIn ? "Your passkey opens your conversations on this browser." : "Desk accounts that follow each other can message here and in the app. Sign in with your passkey to read yours."}</span>
      <button class="btn btn-primary" type="button" data-unlock>${signedIn ? "Unlock" : "Sign in"}</button></div>`;
    $("[data-unlock]", el).addEventListener("click", () => document.dispatchEvent(new CustomEvent("desk:unlock")));
  };
  const ready = () => Boolean(me()) && (Boolean(storedToken()) || isUnlocked());
  const onSession = () => { if (ready() && el.isConnected && !$(".msg", el)) open(); };
  document.addEventListener("session", onSession);
  document.addEventListener("wallet", onSession);

  function open() {
    cleanup();
    el.innerHTML = `${CSS}<div class="msg" data-open="${peer ? "thread" : "list"}">
      <aside class="msg-side">
        <div class="msg-head"><h1>Messages</h1><button class="btn btn-ghost btn-xs" type="button" data-new>New message</button></div>
        <div class="msg-convs" data-convs></div>
      </aside>
      <section class="msg-main" data-main></section>
    </div>`;
    const convs = $("[data-convs]", el);
    const main = $("[data-main]", el);
    let picking = false;

    const paintInbox = () => {
      if (picking) return;
      const out = lastInbox;
      if (!out) { convs.innerHTML = `<div class="skel-row"><div class="skel"></div><div class="skel"></div></div>`.repeat(4); return; }
      if (out.failed) { convs.innerHTML = `<div class="empty">Messages could not be read right now.</div>`; return; }
      if (!out.conversations.length) { convs.innerHTML = `<div class="empty">No messages yet.<br><span class="faint">You can message people who follow you back.</span></div>`; return; }
      convs.innerHTML = out.conversations.map((c) => {
        const id = idFor(c.with, c);
        const face = id?.avatar ? `<span class="logo logo-36"><img src="${esc(id.avatar)}" alt="" loading="lazy" referrerpolicy="no-referrer" data-fallback></span>` : `<span class="logo logo-36" data-face="${esc(c.with)}"></span>`;
        const last = c.last ? `${c.last.mine ? "You: " : ""}${c.last.text}` : "";
        return `<a class="msg-conv" href="/app/messages/${esc(c.with)}" data-link${c.with === peer ? ` aria-current="page"` : ""}>
          ${face}<span class="name"><b>${esc(id?.name ?? short(c.with))}</b><span>${esc(last)}</span></span>
          <span class="when">${c.last ? esc(ago(c.last.at, { suffix: false })) : ""}${c.unread ? `<i class="dot" aria-label="${c.unread} unread"></i>` : ""}</span></a>`;
      }).join("");
      for (const face of convs.querySelectorAll("[data-face]")) face.style.background = "linear-gradient(135deg, var(--brand-deep), #221a55)";
    };

    async function loadInbox() {
      try {
        const out = await inbox();
        lastInbox = out;
        const unknown = out.conversations.filter((c) => !label(c) && !knownIdentity(c.with));
        if (unknown.length) Promise.all(unknown.map((c) => identity(c.with))).then(() => { if (el.isConnected) paintInbox(); });
      } catch (error) {
        if (quiet(error)) { gate(); return; }
        if (!lastInbox) lastInbox = { failed: true };
      }
      if (el.isConnected) paintInbox();
    }

    // New message: the people you follow; the server says whether they can be written to.
    $("[data-new]", el).addEventListener("click", async () => {
      picking = !picking;
      if (!picking) { paintInbox(); return; }
      convs.innerHTML = `<div class="skel-row"><div class="skel"></div><div class="skel"></div></div>`.repeat(3);
      try {
        const rows = await list(me(), "following");
        if (!picking) return;
        convs.innerHTML = `<div class="al-h" style="padding:8px 8px 4px">People you follow</div>` + (rows.length
          ? rows.map((row) => `<a class="msg-pick" href="/app/messages/${esc(row.address)}" data-link>${person(row.address, idFor(row.address, row), { size: 36, via: false, link: false })}</a>`).join("")
          : `<div class="empty">You don't follow anyone on Desk yet.</div>`);
        hydratePeople(convs);
      } catch {
        if (picking) convs.innerHTML = `<div class="empty">Your list could not be read right now.</div>`;
      }
    });

    paintInbox();
    stops.push(poll(loadInbox, INBOX_MS));
    if (peer) stops.push(openThread(main, peer, () => loadInbox()));
    else main.innerHTML = `<div class="msg-gate"><b>Your messages</b><span>Pick a conversation, or start one with someone who follows you back.</span></div>`;
  }

  if (ready()) open(); else gate();
  return () => { cleanup(); document.removeEventListener("session", onSession); document.removeEventListener("wallet", onSession); };
}

function openThread(main, peer, onChange) {
  const state = { messages: [], more: false, mutual: true, blocked: false, blockedByThem: false, loaded: false, failed: false, problem: "", sending: false };
  const row = () => lastInbox?.conversations?.find((c) => c.with === peer);
  main.innerHTML = `<div class="msg-head">
      <a href="/app/messages" data-link class="btn btn-ghost btn-xs msg-back" aria-label="All messages">←</a>
      <span data-who style="flex:1;min-width:0"></span>
      <div class="msg-tools"><button class="btn btn-ghost btn-xs" type="button" data-block>Block</button><button class="btn btn-ghost btn-xs" type="button" data-report-person>Report</button></div>
    </div>
    <div class="msg-body" data-body></div>
    <div data-foot></div>`;
  const body = $("[data-body]", main);
  const foot = $("[data-foot]", main);
  const who = $("[data-who]", main);

  const paintWho = () => {
    who.innerHTML = person(peer, idFor(peer, row()), { size: 32, via: false });
    if (!label(row()) && !knownIdentity(peer)) identity(peer).then(() => { if (who.isConnected) who.innerHTML = person(peer, idFor(peer, row()), { size: 32, via: false }); });
  };
  paintWho();

  const atBottom = () => body.scrollHeight - body.scrollTop - body.clientHeight < 40;
  const paintBody = ({ stick = false } = {}) => {
    const keep = stick || atBottom();
    if (state.failed && !state.loaded) { body.innerHTML = `<div class="empty">This conversation could not be read right now.</div>`; return; }
    if (!state.loaded) { body.innerHTML = `<div class="empty pulse">Reading…</div>`; return; }
    const more = state.more ? `<button class="btn btn-ghost btn-xs msg-more" type="button" data-older>Earlier messages</button>` : "";
    const rows = state.messages.map((m) => {
      const mine = isMe(m.from);
      return `<div class="msg-bubble${mine ? " own" : ""}">${esc(m.text)}<time>${esc(clock(m.at))}</time>${mine ? "" : `<button class="btn btn-ghost btn-xs" type="button" data-report="${esc(m.id)}">Report</button>`}</div>`;
    }).join("");
    body.innerHTML = more + (rows || `<div class="empty">No messages yet. Say hello.</div>`);
    if (keep) body.scrollTop = body.scrollHeight;
  };

  const paintFoot = () => {
    $("[data-block]", main).textContent = state.blocked ? "Unblock" : "Block";
    // The bar says why sending isn't possible, in the server's words.
    const closed = state.blocked ? "You blocked them. Unblock to message."
      : state.blockedByThem ? "You can't message them."
      : !state.mutual ? "You can only message people who follow you back." : "";
    if (closed && state.loaded) { foot.innerHTML = `<div class="msg-closed">${esc(closed)}</div>`; return; }
    if (!$("textarea", foot)) {
      foot.innerHTML = `<div class="msg-problem" data-problem hidden></div><form class="msg-compose"><textarea rows="1" maxlength="1000" placeholder="Message" aria-label="Message"></textarea><button class="btn btn-primary" type="submit">Send</button></form>`;
      const input = $("textarea", foot);
      input.addEventListener("input", () => { input.style.height = "auto"; input.style.height = `${Math.min(120, input.scrollHeight)}px`; });
      input.addEventListener("keydown", (event) => { if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); send(); } });
      $("form", foot).addEventListener("submit", (event) => { event.preventDefault(); send(); });
      input.focus();
    }
    const problem = $("[data-problem]", foot);
    problem.hidden = !state.problem;
    problem.textContent = state.problem;
    $("button[type=submit]", foot).disabled = state.sending;
  };

  const merge = (incoming) => {
    const byId = new Map(state.messages.map((m) => [m.id, m]));
    for (const m of incoming) byId.set(m.id, m);
    state.messages = [...byId.values()].sort((a, b) => a.at - b.at);
  };

  async function load() {
    try {
      const out = await thread(peer);
      const fresh = out.messages.some((m) => !state.messages.some((held) => held.id === m.id));
      if (!state.loaded) state.more = out.more;
      merge(out.messages);
      Object.assign(state, { mutual: out.mutual, blocked: out.blocked, blockedByThem: out.blockedByThem, loaded: true });
      if (fresh || !body.querySelector(".msg-bubble")) paintBody({ stick: !body.querySelector(".msg-bubble") });
      // Reading a thread marks it read; the inbox's dot goes with it.
      if (row()?.unread) onChange();
    } catch (error) {
      state.failed = true;
      if (!state.loaded) paintBody();
    }
    paintFoot();
  }

  async function send() {
    const input = $("textarea", foot);
    const text = input?.value.trim();
    if (!text || state.sending) return;
    state.sending = true;
    state.problem = "";
    paintFoot();
    try {
      const message = await sendMessage(peer, text);
      merge([message]);
      input.value = "";
      input.style.height = "auto";
      paintBody({ stick: true });
      onChange();
    } catch (error) {
      if (!quiet(error)) state.problem = error.message;
      if (error.reason === "mutual") state.mutual = false;
      if (error.reason === "blocked") load();
    }
    state.sending = false;
    paintFoot();
  }

  main.addEventListener("click", async (event) => {
    if (event.target.closest("[data-older]")) {
      const oldest = state.messages[0]?.at;
      if (!oldest) return;
      try {
        const out = await thread(peer, oldest);
        const top = body.scrollHeight - body.scrollTop;
        merge(out.messages);
        state.more = out.more;
        paintBody();
        body.scrollTop = body.scrollHeight - top;
      } catch {}
      return;
    }
    const name = idFor(peer, row())?.name ?? "this person";
    if (event.target.closest("[data-block]")) {
      const on = !state.blocked;
      if (on && !confirm(`Block ${name}? Neither of you will be able to message the other.`)) return;
      try { await block(peer, on); state.blocked = on; paintFoot(); onChange(); }
      catch (error) { if (!quiet(error)) toast({ title: "That didn't go through", sub: error.message }); }
      return;
    }
    const reported = event.target.closest("[data-report]");
    if (reported || event.target.closest("[data-report-person]")) {
      if (!confirm(reported ? "Report this message to Desk?" : `Report ${name} to Desk?`)) return;
      try {
        await report(peer, reported?.dataset.report ?? null);
        toast({ title: "Reported", sub: "Thanks. Desk will look at it." });
        if (!state.blocked && confirm(`Block ${name} too?`)) { await block(peer, true); state.blocked = true; paintFoot(); onChange(); }
      } catch (error) { if (!quiet(error)) toast({ title: "That didn't go through", sub: error.message }); }
    }
  });

  paintBody();
  return poll(load, THREAD_MS);
}

