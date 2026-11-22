import { $, api, connectedWallet, fmtUsd, toast } from "./app.js";
import { refreshBalances } from "./balance.js";
import { checkMonSwap as checked } from "./bets.js";
import { isUnlocked, session } from "./session.js";

// MON left in the wallet, turned into AUSD: one swap through 0x's allowance holder, signed
// by the passkey's wallet. Nothing is approved; the call carries exactly the MON being
// sold, so a bad route can take no more than that. A little MON stays behind for fees.

/// What the phone keeps back: half a MON for fees, and ten more for a wallet that sells gaslessly.
const KEEP = 10_500_000_000_000_000_000n;
const WEI = 10n ** 18n;

const whole = (wei) => { const s = wei.toString().padStart(19, "0"); const head = s.slice(0, -18), tail = s.slice(-18).replace(/0+$/, ""); return tail ? `${head}.${tail}` : head; };
const toWei = (text) => { if (!/^\d+(\.\d+)?$/.test(text)) return null; const [head, tail = ""] = text.split("."); return BigInt(head + tail.slice(0, 18).padEnd(18, "0")); };
const round = (wei) => (Number(wei / 10n ** 14n) / 10_000).toLocaleString("en-US", { maximumFractionDigits: 2 });

export async function openConvert({ onDone = () => {} } = {}) {
  const wallet = connectedWallet();
  if (!wallet || wallet.via !== "passkey") { document.dispatchEvent(new CustomEvent("desk:unlock")); return; }
  const { monBalance, sendCall, explorerTx } = await import("./chain.js");
  const overlay = document.createElement("div");
  overlay.className = "overlay sheet-center";
  overlay.innerHTML = `<div class="sheet sheet-sm" role="dialog" aria-label="Convert MON to AUSD" style="align-self:center">
    <div class="tix" style="padding:18px;gap:12px">
      <div class="row-between"><h2>Convert MON to AUSD</h2><button class="person-close" type="button" data-x aria-label="Close"><svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M2 2l8 8M10 2l-8 8"/></svg></button></div>
      <label class="tix-amount"><input data-mon inputmode="decimal" autocomplete="off" placeholder="0" aria-label="MON to convert"><span class="side"><b>MON</b><small data-have>Reading…</small></span></label>
      <div class="tix-quick"><button type="button" data-part="25">25%</button><button type="button" data-part="50">50%</button><button type="button" data-part="100">All of it</button></div>
      <div class="tix-rule"></div>
      <div class="tix-rows">
        <div><span>You get about</span><b data-get>—</b></div>
        <div><span>At least</span><b data-least>—</b></div>
        <div><span>Network fee</span><b data-fee>—</b></div>
      </div>
      <div class="tix-say" data-say>10.5 MON stays in the wallet for fees.</div>
      <button class="tix-go plain" type="button" data-go disabled>Enter an amount</button>
      <div class="tix-progress" data-progress></div>
      <div class="tix-problem" data-problem></div>
    </div></div>`;
  document.body.appendChild(overlay);
  const q = (selector) => $(selector, overlay);
  const input = q("[data-mon]");
  const state = { held: null, spare: 0n, quote: null, wei: 0n, quoting: false, working: false, done: false, seq: 0, timer: null };
  const close = () => { clearTimeout(state.timer); overlay.remove(); document.removeEventListener("keydown", onKey); if (state.done) onDone(); };
  const onKey = (event) => { if (event.key === "Escape" && !state.working) close(); };
  document.addEventListener("keydown", onKey);

  function paint() {
    q("[data-have]").textContent = state.held == null ? "Reading…" : `${round(state.held)} held`;
    const quote = state.quote;
    q("[data-get]").textContent = quote ? `${fmtUsd(Number(quote.receive.amount))} AUSD` : state.quoting ? "…" : "—";
    q("[data-least]").textContent = quote ? `${fmtUsd(Number(quote.receive.minimum))} AUSD` : "—";
    q("[data-fee]").textContent = quote ? `${Number(quote.feeMON).toFixed(3)} MON` : "—";
    const button = q("[data-go]");
    const over = state.wei > state.spare;
    button.disabled = state.working || (!state.done && (!quote || over || state.wei === 0n));
    button.className = `tix-go ${state.done ? "plain" : quote && !over ? "rise" : "plain"}`;
    button.textContent = state.done ? "Done" : state.working ? "Converting…"
      : state.wei === 0n ? "Enter an amount"
      : over ? `Only ${round(state.spare)} MON can be converted`
      : !quote ? (state.quoting ? "Getting a price…" : "No price right now")
      : !isUnlocked() ? "Unlock to convert"
      : `Convert ${round(state.wei)} MON to AUSD`;
  }

  function requote() {
    clearTimeout(state.timer);
    const seq = ++state.seq;
    state.quote = null;
    state.wei = toWei(input.value.trim()) ?? 0n;
    q("[data-problem]").textContent = "";
    if (state.wei === 0n || state.wei > state.spare) { state.quoting = false; paint(); return; }
    state.quoting = true; paint();
    state.timer = setTimeout(async () => {
      try {
        const out = await api(`/api/swap-quote?view=swap&user=${wallet.address}&amount=${whole(state.wei)}&sell=MON`);
        if (seq !== state.seq) return;
        state.quote = checked(out, state.wei) ? out : null;
        if (!state.quote) q("[data-problem]").textContent = "This price didn't pass Desk's check, so it can't be used.";
      } catch (error) {
        if (seq !== state.seq) return;
        q("[data-problem]").textContent = error?.message ?? "A live price is unavailable right now.";
      }
      state.quoting = false; paint();
    }, 350);
  }

  async function convert() {
    if (!isUnlocked()) { document.dispatchEvent(new CustomEvent("desk:unlock")); return; }
    // A price older than a few seconds is asked for again, not filled at a moved rate.
    const wei = state.wei;
    state.working = true; q("[data-problem]").textContent = ""; q("[data-progress]").textContent = "Checking the price…"; paint();
    try {
      const fresh = await api(`/api/swap-quote?view=swap&user=${wallet.address}&amount=${whole(wei)}&sell=MON`);
      const tx = checked(fresh, wei);
      if (!tx) throw new Error("This price didn't pass Desk's check, so nothing was signed.");
      state.quote = fresh; paint();
      q("[data-progress]").textContent = "Sending…";
      const hash = await sendCall({ account: session().wallet.account, to: tx.to, data: tx.data, value: wei, onSent: () => { q("[data-progress]").textContent = "Waiting for it to settle…"; } });
      state.done = true;
      q("[data-progress]").innerHTML = `Converted ${round(wei)} MON to about ${fmtUsd(Number(fresh.receive.amount))} AUSD. <a href="${explorerTx(hash)}" target="_blank" rel="noopener" style="text-decoration:underline">Receipt</a>`;
      toast({ title: "Converted to AUSD", sub: `${round(wei)} MON`, amount: fmtUsd(Number(fresh.receive.amount)) });
      refreshBalances();
    } catch (error) {
      q("[data-progress]").textContent = "";
      const text = String(error?.message ?? "");
      q("[data-problem]").textContent = /reverted/i.test(text) ? "The swap was rejected on the network. Only the fee was spent." : text || "That didn't go through. Nothing was converted.";
    } finally {
      state.working = false; paint();
    }
  }

  overlay.addEventListener("click", (event) => {
    if ((event.target === overlay || event.target.closest("[data-x]")) && !state.working) { close(); return; }
    const part = event.target.closest("[data-part]");
    if (part && !state.working && !state.done) { input.value = whole(state.spare * BigInt(part.dataset.part) / 100n); requote(); return; }
    if (event.target.closest("[data-go]")) { if (state.done) close(); else convert(); }
  });
  input.addEventListener("input", requote);
  const onSession = () => paint();
  document.addEventListener("session", onSession);

  paint();
  try {
    state.held = await monBalance(wallet.address);
    state.spare = state.held > KEEP ? state.held - KEEP : 0n;
    if (state.spare < WEI) { q("[data-say]").textContent = "There isn't enough MON here to convert once fees are kept back."; }
    else { input.value = whole(state.spare); requote(); }
  } catch { q("[data-problem]").textContent = "Your MON couldn't be read right now."; }
  paint();
}
