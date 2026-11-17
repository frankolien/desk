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
  return { slots, slotBytes, message, versioned, signers, signed, feePayer: signers[0] ?? null };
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
