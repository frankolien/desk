// Placing a bet from the browser, as the phone does (App/Desk/Predictions.swift): the AUSD the
// bet needs is moved to the account's Solana side first, then the bet is signed by the Solana
// key. Everything Desk's API hands back is checked here before a key touches it: the any-chain
// send line for line against DeskKit's AnyChainSend, the Solana transactions against the
// programs a bet or a payout may call.
import { hashTypedData, hex, integersAsBigInt, keccak, toBigInt } from "./keys.js";

export const DESK_SEND = "41fa5ca5b73fb6ea8e3ca219f8f2bc8ce35fa04e";
export const AUSD = "00000000efe302beaa2b3e6e1b18d08d69a9012a";
const RELAY = ["4cd00e387622c35bddb9b4c962c136462338bc31", "ccc88a9d1b4ed6b0eaba998850414b24f1c315be"];
export const MONAD = 143;
export const SOLANA_CHAIN = 792703809;
const DEADLINE_WINDOW_S = 300;
const APPROVE = "095ea7b3";
const TRANSFER = "a9059cbb";

export class Refused extends Error {}
const refuse = (why) => { throw new Refused(why); };

const strip = (text) => String(text ?? "").replace(/^0x/i, "").toLowerCase();
const digits = (text) => /^(0|[1-9][0-9]{0,77})$/.test(String(text ?? ""));
const bytes = (text) => hex.decode(strip(text));
const sameNumber = (a, b) => { try { return toBigInt(String(a)) === toBigInt(String(b)); } catch { return false; } };
const sameWord = (got, want) => strip(got) === hex.encode(want);

export function hashCalls(calls) {
  const packed = [];
  for (const call of calls) packed.push(...bytes(call.to), ...keccak(bytes(call.data)));
  return keccak(Uint8Array.from(packed));
}
export const destinationTag = (chainId, recipient) => keccak(new TextEncoder().encode(`${chainId}:${recipient}`));

/// The same fence DeskSend applies on chain: AUSD may go to the recipient (Monad) or be approved
/// to Relay, for no more than the amount; Relay's contracts take any call.
function checkCall(target, data, amountRaw, chainId, recipient) {
  if (RELAY.includes(target)) return;
  if (target !== AUSD || data.length !== 136) refuse(`A call Desk doesn't allow: ${target}`);
  const selector = data.slice(0, 8), argument = data.slice(32, 72), value = BigInt("0x" + data.slice(72, 136));
  if (selector === TRANSFER) {
    if (chainId !== MONAD || argument !== strip(recipient) || value !== BigInt(amountRaw)) refuse("The calls aren't the ones asked for.");
    return;
  }
  if (selector !== APPROVE || !RELAY.includes(argument)) refuse(`A call Desk doesn't allow: ${target}`);
  if (value > BigInt(amountRaw)) refuse("The amount isn't the one asked for.");
}

/// What a typed message must be before its digest is signed: these exact types, this domain on
/// Monad, and the signer field naming this wallet.
function digestOf(typed, { primary, fields, name, version, signerField, signer }) {
  const types = typed?.types ?? {};
  const expectTypes = { EIP712Domain: ["string name", "string version", "uint256 chainId", "address verifyingContract"], [primary]: fields };
  if (Object.keys(types).sort().join() !== Object.keys(expectTypes).sort().join() || typed.primaryType !== primary) refuse("The message to sign isn't one Desk writes.");
  for (const [type, want] of Object.entries(expectTypes)) {
    const got = (types[type] ?? []).map((f) => `${f.type} ${f.name}`);
    if (got.join() !== want.join()) refuse("The message to sign isn't one Desk writes.");
  }
  const domain = typed.domain ?? {};
  if (domain.name !== name || domain.version !== version || !sameNumber(domain.chainId, MONAD)) refuse("The message names another chain or contract.");
  if (strip(typed.message?.[signerField]) !== strip(signer)) refuse("The message names another wallet.");
  const clean = { [primary]: types[primary] };
  return hashTypedData({
    domain: { ...domain, chainId: toBigInt(domain.chainId) },
    types: clean, primaryType: primary, message: integersAsBigInt(clean, primary, typed.message),
  });
}

/// Checks a prepared any-chain send (GET /api/relay-quote?view=send) against what was asked:
/// `wallet` sends `amountRaw` AUSD to `recipient` on `chainId`. Returns the two digests to sign.
export function checkAnyChainSend(prepared, { wallet, amountRaw, chainId, recipient, now = Date.now() }) {
  const intent = prepared?.intent ?? {};
  if (!digits(amountRaw) || amountRaw === "0" || !digits(intent.nonce) || !digits(intent.deadline)) refuse("The send can't be read.");
  if (!sameNumber(intent.amount, amountRaw)) refuse("The amount isn't the one asked for.");
  if (Number(prepared.chainId) !== chainId || prepared.recipient !== recipient) refuse("The route isn't the one asked for.");
  const deadline = Number(intent.deadline), nowS = now / 1000;
  if (!(deadline > nowS && deadline <= nowS + DEADLINE_WINDOW_S)) refuse("The send's deadline isn't as expected.");
  const calls = prepared.calls ?? [];
  if (!calls.length || calls.length > 3) refuse("The calls aren't the ones asked for.");
  const checked = calls.map((call) => {
    const target = strip(call.to), data = strip(call.data);
    if (target.length !== 40 || !/^[0-9a-f]*$/.test(data) || data.length % 2) refuse("The send can't be read.");
    checkCall(target, data, amountRaw, chainId, recipient);
    return { to: target, data };
  });
  if (chainId === MONAD) {
    if (checked.length !== 1 || !checked[0].data.startsWith(TRANSFER)) refuse("The calls aren't the ones asked for.");
  } else if (!checked.some((c) => RELAY.includes(c.to))) refuse("The calls aren't the ones asked for.");
  const callsHash = hashCalls(checked);
  const destination = destinationTag(chainId, recipient);
  if (!sameWord(intent.callsHash, callsHash)) refuse("The calls aren't the ones asked for.");
  if (!sameWord(intent.destination, destination)) refuse("The send names another destination.");

  const send = prepared.typedData?.send, permit = prepared.typedData?.permit;
  if (strip(send?.domain?.verifyingContract) !== DESK_SEND) refuse("The send isn't for Desk's contract.");
  const m = send.message ?? {};
  if (strip(m.from) !== strip(wallet)) refuse("The send names another wallet.");
  if (!sameNumber(m.amount, amountRaw) || !sameNumber(m.nonce, intent.nonce) || !sameNumber(m.deadline, intent.deadline)) refuse("The send isn't the one asked for.");
  if (!sameWord(m.callsHash, callsHash) || !sameWord(m.destination, destination)) refuse("The send isn't the one asked for.");
  if (strip(permit?.domain?.verifyingContract) !== AUSD) refuse("The permit isn't AUSD's.");
  const p = permit.message ?? {};
  if (strip(p.owner) !== strip(wallet) || strip(p.spender) !== DESK_SEND || !sameNumber(p.value, amountRaw) || !sameNumber(p.nonce, intent.nonce) || !sameNumber(p.deadline, intent.deadline)) {
    refuse("The permit isn't the one asked for.");
  }
  return {
    send: digestOf(send, { primary: "Send", fields: ["address from", "uint256 amount", "uint256 nonce", "uint256 deadline", "bytes32 callsHash", "bytes32 destination"], name: "Desk Send", version: "1", signerField: "from", signer: wallet }),
    permit: digestOf(permit, { primary: "Permit", fields: ["address owner", "address spender", "uint256 value", "uint256 nonce", "uint256 deadline"], name: "Agora Dollar", version: "1", signerField: "owner", signer: wallet }),
  };
}

// ---------- MON to AUSD ----------

const ALLOWANCE_HOLDER = "0x0000000000001ff3684f28c67538d4d072c22734";

/// A prepared MON-for-AUSD swap, held to the rule the server applies before handing one over:
/// it calls 0x's allowance holder on Monad and carries exactly the MON being sold, so the most
/// a bad route can take is that MON. Returns the transaction to sign, or null.
export function checkMonSwap(quote, wei) {
  const tx = quote?.transaction;
  const ok = tx && Number(tx.chainId) === MONAD && String(tx.to ?? "").toLowerCase() === ALLOWANCE_HOLDER
    && /^0x[0-9a-fA-F]{8,}$/.test(tx.data ?? "") && /^\d+$/.test(String(tx.value ?? "")) && BigInt(tx.value) === wei
    && quote.pay?.symbol === "MON" && quote.pay?.wei === wei.toString()
    && quote.receive?.symbol === "AUSD" && Number(quote.receive?.minimum) > 0;
  return ok ? tx : null;
}

// ---------- moving AUSD to the Solana side ----------

export async function postJSON(path, body) {
  const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) throw new Refused(json.error ?? "Desk couldn't do that right now.");
  return json;
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/// Moves at least `short` dollars of the wallet's AUSD to `owner` on Solana (the phone's
/// Predictions.topUp): a little over, never under $5, the route checked line for line before the
/// wallet signs it. Waits for Relay, then for `arrived()` to say the dollars have landed.
export async function topUpSolana({ current, owner, short, progress = () => {}, arrived }) {
  const amount = Math.max(Math.ceil((short * 1.01 + 0.05) * 100) / 100, 5);
  const amountRaw = String(Math.round(amount * 1_000_000));
  progress(`Moving ${amount.toFixed(2)} AUSD across…`);
  const response = await fetch(`/api/relay-quote?view=send&user=${current.address}&to=${owner}&chainId=${SOLANA_CHAIN}&amount=${amount.toFixed(2)}`);
  const prepared = await response.json().catch(() => ({}));
  if (!response.ok) throw new Refused(prepared.error ?? "The move couldn't be prepared.");
  const digests = checkAnyChainSend(prepared, { wallet: current.address, amountRaw, chainId: SOLANA_CHAIN, recipient: owner });
  const signature = await current.wallet.account.sign({ hash: digests.send });
  const permit = await current.wallet.account.sign({ hash: digests.permit });
  await postJSON("/api/relay-quote?view=send-submit", { id: prepared.id, signature, permit });
  let filled = false;
  for (let i = 0; i < 60 && !filled; i += 1) {
    await wait(1_500);
    const status = await fetch(`/api/relay-quote?view=send-status&id=${prepared.id}`).then((r) => r.json()).catch(() => null);
    if (status?.status === "failed" || status?.status === "refunded") throw new Refused("The AUSD couldn't be moved, so nothing was traded. It's back in your wallet.");
    filled = status?.status === "filled";
  }
  if (!filled) throw new Refused("Moving your AUSD is taking longer than usual. Nothing was traded; check your balance in a minute.");
  progress("Almost there…");
  for (let i = 0; i < 12; i += 1) {
    if (await arrived()) return;
    await wait(1_500);
  }
  throw new Refused("Your AUSD is on its way but hasn't landed yet. Try again in a moment.");
}

// ---------- Solana transactions ----------

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(view) {
  let n = 0n;
  for (const b of view) n = n * 256n + BigInt(b);
  let out = "";
  while (n > 0n) { out = ALPHABET[Number(n % 58n)] + out; n /= 58n; }
  for (const b of view) { if (b === 0) out = "1" + out; else break; }
  return out;
}
function compactU16(view, at) {
  let value = 0;
  for (let i = 0; i < 3; i += 1) {
    const b = view[at + i];
    if (b === undefined) throw new Refused("The transaction is cut short.");
    value |= (b & 0x7f) << (7 * i);
    if (!(b & 0x80)) return [value, i + 1];
  }
  throw new Refused("The transaction can't be read.");
}

export const SOLANA_PROGRAMS = {
  computeBudget: "ComputeBudget111111111111111111111111111111",
  associatedToken: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  jupiterSwap: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
  jupiterPrediction: "3ZZuTbwC6aJbvteyVxXUS7gtFYdf7AuXeitx6VyvjvUp",
};
/// Placing a bet and collecting one: the phone's SolanaPrograms.prediction, unchanged.
export const PREDICTION = new Set(Object.values(SOLANA_PROGRAMS));
/// Opening and closing a Jupiter perp: the phone's SolanaPrograms.perps.
export const PERPS = new Set([SOLANA_PROGRAMS.computeBudget, "PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu"]);
/// Buying and selling a token through Jupiter Ultra: the routers a swap was seen calling
/// (Metis, DFlow, Jupiter's RFQ) with the token and system programs they use, and nothing
/// else. The same list the server holds a swap to before handing it over.
export const SWAPS = new Set([
  SOLANA_PROGRAMS.computeBudget, SOLANA_PROGRAMS.associatedToken, SOLANA_PROGRAMS.jupiterSwap,
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", "11111111111111111111111111111111",
  "61DFfeTKM7trxYcPQCM78bJ794ddZprZpAwAnLiwTpYH", "DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH",
]);

/// The transaction with `key`'s signature in its slot, if it asks for that key's signature and
/// calls only `allowed` programs. A key never signs what isn't addressed to it.
export function signSolana(base64, key, allowed) {
  const tx = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const [slots, slotBytes] = compactU16(tx, 0);
  const message = tx.subarray(slotBytes + 64 * slots);
  const versioned = (message[0] & 0x80) !== 0;
  let at = versioned ? 1 : 0;
  const required = message[at];
  at += 3;
  const [count, countBytes] = compactU16(message, at);
  at += countBytes;
  if (required > slots || required > count || message.length < at + 32 * count + 32) throw new Refused("The transaction can't be read.");
  const keys = Array.from({ length: count }, (_, i) => base58(message.subarray(at + 32 * i, at + 32 * (i + 1))));
  at += 32 * count + 32;
  const [instructions, read] = compactU16(message, at);
  at += read;
  for (let i = 0; i < instructions; i += 1) {
    const program = keys[message[at]];
    if (!program || !allowed.has(program)) throw new Refused("This transaction calls a program this kind of trade doesn't use, so nothing was signed.");
    at += 1;
    for (let part = 0; part < 2; part += 1) { const [length, n] = compactU16(message, at); at += n + length; }
  }
  const index = keys.slice(0, required).indexOf(key.address);
  if (index < 0) throw new Refused("This transaction isn't addressed to your account, so nothing was signed.");
  const signature = key.sign(message);
  const out = Uint8Array.from(tx);
  out.set(signature, slotBytes + 64 * index);
  let text = "";
  for (const b of out) text += String.fromCharCode(b);
  return btoa(text);
}

