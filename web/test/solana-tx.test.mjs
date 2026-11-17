import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";

import { base58, compactU16, compileTransaction, ed25519Signer, fromBase58, inspectTransaction, signTransaction, transactionId } from "../api/_solana-tx.mjs";

const wallet = () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const signer = ed25519Signer(privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"));
  return { ...signer, publicKey };
};
const raw = (address) => fromBase58(address);
/// An unsigned transaction: empty slots, then a message naming `signers` first.
const unsigned = ({ signers, others = 1, versioned = true }) => Buffer.concat([
  Buffer.from([signers.length]), Buffer.alloc(64 * signers.length),
  Buffer.from([...(versioned ? [0x80] : []), signers.length, 0, 1, signers.length + others]),
  ...signers.map(raw), ...Array.from({ length: others }, () => crypto.randomBytes(32)),
  crypto.randomBytes(32), Buffer.from([0]), ...(versioned ? [Buffer.from([0])] : []),
]);

test("base58 round-trips, leading zeros included", () => {
  assert.equal(base58(Buffer.alloc(32)), "11111111111111111111111111111111");
  assert.equal(base58(fromBase58("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")), "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  assert.equal(fromBase58("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v").length, 32);
  assert.throws(() => fromBase58("0OIl"));
});

test("compact lengths read one to three bytes", () => {
  assert.deepEqual(compactU16(Buffer.from([5]), 0), [5, 1]);
  assert.deepEqual(compactU16(Buffer.from([0x80, 0x01]), 0), [128, 2]);
  assert.deepEqual(compactU16(Buffer.from([0xff, 0xff, 0x03]), 0), [65535, 3]);
});

test("a wallet signs the message into its own slot, versioned or legacy", () => {
  for (const versioned of [true, false]) {
    const me = wallet();
    const tx = unsigned({ signers: [me.address], versioned });
    const seen = inspectTransaction(tx);
    assert.deepEqual([seen.versioned, seen.signers, seen.signed, seen.feePayer], [versioned, [me.address], [false], me.address]);
    const signed = signTransaction(tx, me);
    assert.equal(signed.length, tx.length);
    assert.ok(crypto.verify(null, seen.message, me.publicKey, signed.subarray(1, 65)));
    assert.deepEqual(inspectTransaction(signed).signed, [true]);
    assert.equal(transactionId(signed), base58(signed.subarray(1, 65)));
  }
});

test("with a fee payer ahead of it, the wallet signs the second slot and leaves the first", () => {
  const payer = wallet(), me = wallet();
  const tx = unsigned({ signers: [payer.address, me.address] });
  const signed = signTransaction(tx, me);
  assert.ok(signed.subarray(1, 65).every((byte) => byte === 0));
  assert.ok(crypto.verify(null, inspectTransaction(tx).message, me.publicKey, signed.subarray(65, 129)));
  assert.equal(inspectTransaction(signed).feePayer, payer.address);
});

test("a wallet refuses a transaction that doesn't ask for its signature", () => {
  const tx = unsigned({ signers: [wallet().address] });
  assert.throws(() => signTransaction(tx, wallet()), /doesn't ask for this wallet/);
  assert.throws(() => inspectTransaction(Buffer.from([1])), /cut short/);
});

test("loose instructions compile to a message Solana's own layout reads back", () => {
  const key = (byte) => base58(Buffer.alloc(32, byte));
  const [payer, cosigner, vault, mint, program, other] = [1, 2, 3, 4, 5, 6].map(key);
  const tx = compileTransaction({
    payer, blockhash: key(9),
    instructions: [
      { programId: program, data: Buffer.from([7, 7]), keys: [{ pubkey: mint }, { pubkey: vault, isWritable: true }, { pubkey: payer, isSigner: true }] },
      { programId: other, data: Buffer.alloc(0), keys: [{ pubkey: cosigner, isSigner: true }, { pubkey: mint, isWritable: true }] },
    ],
  });
  const seen = inspectTransaction(tx);
  assert.deepEqual([seen.signers, seen.programs, seen.versioned, seen.slots], [[payer, cosigner], [program, other], false, 2]);
  assert.deepEqual(seen.signed, [false, false]);
  // One read-only signer (the cosigner), two read-only others (the two programs): the mint
  // was read-only in one instruction and writable in the next, so it is writable.
  assert.deepEqual([...seen.message.subarray(0, 4)], [2, 1, 2, 6]);
  const keys = [0, 1, 2, 3, 4, 5].map((i) => base58(seen.message.subarray(4 + 32 * i, 36 + 32 * i)));
  assert.deepEqual(keys.slice(0, 2), [payer, cosigner]);
  assert.deepEqual(new Set(keys.slice(2, 4)), new Set([vault, mint]));
  assert.deepEqual(new Set(keys.slice(4)), new Set([program, other]));
  const big = Array.from({ length: 40 }, (_, i) => ({ programId: program, data: Buffer.alloc(0), keys: [{ pubkey: key(20 + i) }] }));
  assert.throws(() => compileTransaction({ payer, blockhash: key(9), instructions: big }), /too large/);
});
