// The signed-in account. Keys are derived from the passkey's PRF at sign-in, then kept on this
// browser so trades and bets never ask again (asked for on 17 Dec 2026): the PRF is stored in
// IndexedDB encrypted under a non-extractable AES key, which script can use but never read out.
// It comes back on any later visit, tab or reload, for 30 days, until Lock or sign-out.
import { deriveTradingKey, deriveWallet } from "./keys.js";

const DB = "desk-keys";
const STORE = "session";
const KEEP_MS = 30 * 86_400_000;
let current = null;
const listeners = new Set();

function wipe(bytes) { if (bytes instanceof Uint8Array) bytes.fill(0); }
function emit() { for (const fn of listeners) { try { fn(current); } catch {} } }

function database() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
async function held(mode, run) {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const out = run(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(out?.result);
      tx.onerror = () => reject(tx.error);
    });
  } finally { db.close(); }
}

async function keep(prf, address) {
  try {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, prf));
    await held("readwrite", (store) => store.put({ key, iv, cipher, address: address.toLowerCase(), savedAt: Date.now() }, "current"));
  } catch {} finally { wipe(prf); }
}

/// Forgets the kept keys on this browser: the next trade asks for the passkey.
export async function forgetKept() {
  try { await held("readwrite", (store) => store.delete("current")); } catch {}
}

/// Brings back the keys kept for `address`, with no prompt. False when there are none, they
/// belong to another account, or they are older than 30 days.
export async function restoreSession(address) {
  if (current || !address) return Boolean(current);
  let record = null;
  try { record = await held("readonly", (store) => store.get("current")); } catch { return false; }
  if (!record) return false;
  if (record.address !== String(address).toLowerCase() || Date.now() - record.savedAt > KEEP_MS) { await forgetKept(); return false; }
  try {
    const prf = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: record.iv }, record.key, record.cipher));
    if (current) { wipe(prf); return true; }
    unlockWithPRF(prf, { keepKeys: false });
    wipe(prf);
    return true;
  } catch { await forgetKept(); return false; }
}

/// Derives the wallet and the trading key at `tradingIndex`, and keeps them on this browser.
export function unlockWithPRF(prf, { tradingIndex = 0, keepKeys = true } = {}) {
  lock("replace");
  const wallet = deriveWallet(prf);
  const trading = deriveTradingKey(prf, tradingIndex);
  current = { address: wallet.address, wallet, trading, prf: new Uint8Array(prf), at: Date.now() };
  if (keepKeys) keep(new Uint8Array(prf), wallet.address);
  emit();
  return current;
}

/// Another trading key from the same PRF, for an enrolment that has to move to the next index.
export function retradingKey(index) {
  if (!current) return null;
  wipe(current.trading.seed);
  current.trading = deriveTradingKey(current.prf, index);
  return current.trading;
}

export const session = () => current;
export const isUnlocked = () => current !== null;

/// Locking by choice ("user") or signing out ("disconnect") forgets the kept keys too.
export function lock(reason = "user") {
  if (reason === "user" || reason === "disconnect") forgetKept();
  if (!current) return;
  wipe(current.wallet.privateKey); wipe(current.trading.seed); wipe(current.prf);
  current = null;
  emit();
  return reason;
}

export function onSession(fn) { listeners.add(fn); return () => listeners.delete(fn); }
