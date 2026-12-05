/// One passkey makes two addresses: the EVM wallet a Desk profile is kept under, and the Solana
/// address where the account's money and trades live. A link says they are the same person, so
/// a Solana address can show the profile's name. Both keys sign the same message; neither
/// alone can claim the other.
import { ed25519 } from "@noble/curves/ed25519";
import { verifyMessage } from "viem";

import { fromBase58 } from "./_solana-tx.mjs";

export const LINK_WINDOW_MS = 10 * 60_000;
const LINK_GAP_SECONDS = 20;

const evmAddress = (value) => /^0x[a-fA-F0-9]{40}$/.test(String(value ?? ""));
const solanaAddress = (value) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(value ?? ""));
const solKey = (solana) => `link:sol:${solana}`;
const evmKey = (evm) => `link:evm:${evm.toLowerCase()}`;

export function linkMessage(evm, solana, timestamp) {
  return `Desk link\n${String(evm).toLowerCase()}\n${solana}\n${timestamp}`;
}

function solanaSigned(solana, message, signatureBase64) {
  try {
    const publicKey = fromBase58(solana);
    const signature = Buffer.from(String(signatureBase64 ?? ""), "base64");
    if (publicKey.length !== 32 || signature.length !== 64) return false;
    return ed25519.verify(signature, new TextEncoder().encode(message), publicKey);
  } catch { return false; }
}

export async function linkedEvm(store, solanaAddresses) {
  const found = new Map();
  const wanted = solanaAddresses.filter(solanaAddress);
  if (!store || wanted.length === 0) return found;
  const rows = await store.mget(wanted.map(solKey)).catch(() => wanted.map(() => null));
  wanted.forEach((solana, index) => { if (evmAddress(rows[index])) found.set(solana, String(rows[index]).toLowerCase()); });
  return found;
}

export async function linkedSolana(store, evmAddresses) {
  const found = new Map();
  const wanted = evmAddresses.filter(evmAddress).map((value) => value.toLowerCase());
  if (!store || wanted.length === 0) return found;
  const rows = await store.mget(wanted.map(evmKey)).catch(() => wanted.map(() => null));
  wanted.forEach((evm, index) => { if (solanaAddress(rows[index])) found.set(evm, String(rows[index])); });
  return found;
}

/// The cached identities of an EVM wallet and the Solana address linked to it, so a changed
/// profile shows on both at once.
export async function forgetIdentities(store, evm) {
  if (!store || !evmAddress(evm)) return;
  const me = evm.toLowerCase();
  const solana = (await linkedSolana(store, [me])).get(me);
  await store.del(`id2:${me}`).catch(() => {});
  if (solana) await store.del(`id2:${solana}`).catch(() => {});
}

export async function saveLink(store, body, { now = Date.now(), verify = verifyMessage } = {}) {
  if (!store) return { status: 503, body: { error: "Profiles are not configured." } };
  const evm = String(body?.address ?? "");
  const solana = String(body?.solana ?? "");
  if (!evmAddress(evm)) return { status: 400, body: { error: "A wallet address is required." } };
  if (!solanaAddress(solana)) return { status: 400, body: { error: "A Solana address is required." } };
  const timestamp = Number(body?.timestamp);
  if (!Number.isInteger(timestamp) || Math.abs(now - timestamp) > LINK_WINDOW_MS) {
    return { status: 400, body: { error: "This request is too old. Try again." } };
  }
  const signature = String(body?.signature ?? "");
  if (!/^0x[a-fA-F0-9]{130}$/.test(signature)) return { status: 400, body: { error: "A wallet signature is required." } };
  const message = linkMessage(evm, solana, timestamp);
  let valid = false;
  try { valid = await verify({ address: evm, message, signature }); } catch { valid = false; }
  if (!valid) return { status: 401, body: { error: "That signature does not belong to this wallet." } };
  if (!solanaSigned(solana, message, body?.solanaSignature)) {
    return { status: 401, body: { error: "That signature does not belong to this Solana address." } };
  }

  const me = evm.toLowerCase();
  const rateKey = `link:rate:${solana}`;
  const attempts = await store.incr(rateKey);
  if (attempts === 1) await store.expire(rateKey, LINK_GAP_SECONDS);
  if (attempts > 1) return { status: 429, body: { error: "Give it a moment before trying again." } };

  const [previousEvm, previousSolana] = await Promise.all([
    store.get(solKey(solana)).catch(() => null),
    store.get(evmKey(me)).catch(() => null),
  ]);
  if (previousEvm === me && previousSolana === solana) return { status: 200, body: { linked: true, address: me, solana } };

  // Whatever either side was linked to before lets go of it, so each link stays one to one.
  if (previousEvm && previousEvm !== me && (await store.get(evmKey(previousEvm)).catch(() => null)) === solana) await store.del(evmKey(previousEvm));
  if (previousSolana && previousSolana !== solana && (await store.get(solKey(previousSolana)).catch(() => null)) === me) await store.del(solKey(previousSolana));
  await store.set(solKey(solana), me);
  await store.set(evmKey(me), solana);
  const stale = [me, solana, previousEvm, previousSolana].filter(Boolean);
  await Promise.all(stale.map((address) => store.del(`id2:${address}`).catch(() => {})));
  return { status: 200, body: { linked: true, address: me, solana } };
}
