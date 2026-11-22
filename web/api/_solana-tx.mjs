/// Signing a Solana transaction that someone else built, with nothing but an Ed25519 key.
///
/// A serialized transaction is a count of signature slots, that many 64-byte signatures, then
/// the message. The message names its signers first: the first account is the fee payer, and
/// the first `required` accounts each own the signature slot at their index. Signing is one
/// Ed25519 signature over the message bytes, written into the signer's slot. The phone does
/// the same in Swift; this is the tested reference for it.

import crypto from "node:crypto";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function base58(bytes) {
  const data = Buffer.from(bytes);
  let n = data.length ? BigInt("0x" + data.toString("hex")) : 0n;
  let out = "";
  while (n > 0n) { out = ALPHABET[Number(n % 58n)] + out; n /= 58n; }
  for (const byte of data) { if (byte === 0) out = "1" + out; else break; }
  return out;
}

export function fromBase58(text) {
  let n = 0n;
  for (const char of String(text)) {
    const digit = ALPHABET.indexOf(char);
    if (digit < 0) throw new Error("not base58");
    n = n * 58n + BigInt(digit);
  }
  let hex = n.toString(16);
  if (hex.length % 2) hex = "0" + hex;
  const body = n === 0n ? Buffer.alloc(0) : Buffer.from(hex, "hex");
  let zeros = 0;
  for (const char of String(text)) { if (char === "1") zeros += 1; else break; }
  return Buffer.concat([Buffer.alloc(zeros), body]);
}

/// Solana's compact-u16: seven bits a byte, low bits first. Returns [value, bytes read].
export function compactU16(bytes, at) {
  let value = 0;
  for (let i = 0; i < 3; i += 1) {
    const byte = bytes[at + i];
    if (byte === undefined) throw new Error("transaction is cut short");
    value |= (byte & 0x7f) << (7 * i);
    if (!(byte & 0x80)) return [value, i + 1];
  }
  throw new Error("bad length");
}

/// Where a transaction's parts are: its signature slots, its message, and who has to sign.
export function inspectTransaction(serialized) {
  const tx = Buffer.from(serialized);
  const [slots, slotBytes] = compactU16(tx, 0);
  const messageAt = slotBytes + 64 * slots;
  const message = tx.subarray(messageAt);
  if (!message.length) throw new Error("transaction is cut short");
  const versioned = (message[0] & 0x80) !== 0;
  const header = versioned ? 1 : 0;
  const required = message[header];
  const [count, countBytes] = compactU16(message, header + 3);
  const keysAt = header + 3 + countBytes;
  if (required > slots || required > count || message.length < keysAt + 32 * count) throw new Error("transaction is malformed");
  const signers = [];
  for (let i = 0; i < required; i += 1) signers.push(base58(message.subarray(keysAt + 32 * i, keysAt + 32 * (i + 1))));
  const signed = signers.map((_, i) => tx.subarray(slotBytes + 64 * i, slotBytes + 64 * (i + 1)).some((byte) => byte !== 0));
  const instructions = instructionsOf(message, keysAt, count);
  return { slots, slotBytes, message, versioned, signers, signed, feePayer: signers[0] ?? null, programs: instructions.map((ix) => ix.program), instructions };
}

/// Each instruction in order: the program it calls, the accounts it names and its data. A
/// program is always one of the message's own keys, never one loaded through a lookup table;
/// an account that is loaded through one is `null`, since only the table knows what it is.
function instructionsOf(message, keysAt, count) {
  let at = keysAt + 32 * count + 32;
  const [instructions, read] = compactU16(message, at);
  at += read;
  const key = (index) => (index < count ? base58(message.subarray(keysAt + 32 * index, keysAt + 32 * (index + 1))) : null);
  const list = [];
  for (let i = 0; i < instructions; i += 1) {
    const program = message[at];
    if (program === undefined || program >= count) throw new Error("transaction is malformed");
    at += 1;
    const [accounts, accountBytes] = compactU16(message, at);
    at += accountBytes;
    const named = Array.from(message.subarray(at, at + accounts), key);
    at += accounts;
    const [length, lengthBytes] = compactU16(message, at);
    at += lengthBytes;
    if (at + length > message.length) throw new Error("transaction is cut short");
    list.push({ program: key(program), accounts: named, data: message.subarray(at, at + length) });
    at += length;
  }
  return list;
}

function encodeCompactU16(value) {
  const out = [];
  let rest = value;
  do { out.push((rest & 0x7f) | (rest > 0x7f ? 0x80 : 0)); rest >>= 7; } while (rest > 0);
  return Buffer.from(out);
}

/// An unsigned transaction from loose instructions, for a service that hands those back
/// instead of a finished transaction. Each instruction is { programId, keys: [{ pubkey,
/// isSigner, isWritable }], data } with data as bytes. The message is the legacy kind, with
/// every account written out: fine for a handful of instructions, too big for a long route.
export function compileTransaction({ payer, blockhash, instructions }) {
  const accounts = new Map([[payer, { signer: true, writable: true }]]);
  const note = (key, signer, writable) => {
    const seen = accounts.get(key) ?? { signer: false, writable: false };
    accounts.set(key, { signer: seen.signer || signer, writable: seen.writable || writable });
  };
  for (const ix of instructions) {
    for (const key of ix.keys) note(key.pubkey, Boolean(key.isSigner), Boolean(key.isWritable));
    note(ix.programId, false, false);
  }
  // Signers first, and within each group the writable ones: the header counts depend on it.
  const rank = ([key, flags]) => (key === payer ? -1 : (flags.signer ? 0 : 2) + (flags.writable ? 0 : 1));
  const ordered = [...accounts].sort((a, b) => rank(a) - rank(b));
  const keys = ordered.map(([key]) => key);
  const signers = ordered.filter(([, f]) => f.signer).length;
  const header = Buffer.from([
    signers,
    ordered.filter(([, f]) => f.signer && !f.writable).length,
    ordered.filter(([, f]) => !f.signer && !f.writable).length,
  ]);
  const key32 = (text) => { const bytes = fromBase58(text); if (bytes.length !== 32) throw new Error("not a Solana key"); return bytes; };
  const parts = [header, encodeCompactU16(keys.length), ...keys.map(key32), key32(blockhash), encodeCompactU16(instructions.length)];
  for (const ix of instructions) {
    const data = Buffer.from(ix.data);
    parts.push(Buffer.from([keys.indexOf(ix.programId)]), encodeCompactU16(ix.keys.length), Buffer.from(ix.keys.map((k) => keys.indexOf(k.pubkey))), encodeCompactU16(data.length), data);
  }
  const out = Buffer.concat([encodeCompactU16(signers), Buffer.alloc(64 * signers), ...parts]);
  if (out.length > 1232) throw new Error("transaction is too large");
  return out;
}

/// The transaction with `address`'s signature in its slot. Throws if the transaction doesn't
/// ask for that signature: a wallet must never sign something that isn't addressed to it.
export function signTransaction(serialized, { address, sign }) {
  const tx = Buffer.from(serialized);
  const { slotBytes, message, signers } = inspectTransaction(tx);
  const index = signers.indexOf(address);
  if (index < 0) throw new Error("this transaction doesn't ask for this wallet's signature");
  const signature = Buffer.from(sign(message));
  if (signature.length !== 64) throw new Error("a signature is 64 bytes");
  const out = Buffer.from(tx);
  signature.copy(out, slotBytes + 64 * index);
  return out;
}

/// A signer from a PKCS#8 Ed25519 private key, as Node keeps it.
export function ed25519Signer(pkcs8Base64) {
  const key = crypto.createPrivateKey({ key: Buffer.from(pkcs8Base64, "base64"), format: "der", type: "pkcs8" });
  const address = base58(crypto.createPublicKey(key).export({ type: "spki", format: "der" }).subarray(-32));
  return { address, sign: (message) => crypto.sign(null, message, key) };
}

/// The transaction's id: its first signature.
export function transactionId(signed) {
  const tx = Buffer.from(signed);
  const [, slotBytes] = compactU16(tx, 0);
  return base58(tx.subarray(slotBytes, slotBytes + 64));
}
