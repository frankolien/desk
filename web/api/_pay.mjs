/// Sending from the balance that lives on Solana: USDC on the account's own Solana address.
///
///   POST view=bet-pay       { owner, to, chainId, amount } → the next step to sign
///   POST view=bet-pay-send  { transaction } → sent
///   GET  view=bet-cash-status&id=  (shared with cash-out) for a cross-chain send
///
/// To a Solana address it is a plain USDC transfer, opening the recipient's USDC account if it
/// has none. To an EVM chain it is Relay's single deposit instruction from USDC on Solana,
/// delivering USDC there (AUSD on Monad). Winnings held as JupUSD are swapped to USDC first, as
/// a step of their own. Nothing here holds a key: each step comes back for the phone to sign.

import { JUPUSD, USDC, holdings, swapQuote } from "./_jupiter.mjs";
import { solanaRpc } from "./_solana.mjs";
import { compileTransaction, inspectTransaction } from "./_solana-tx.mjs";
import { PROGRAMS, tokenAccount } from "../copyd/sol-copy.mjs";

/// USDC from the owner's account to `to`'s, opening `to`'s if it has none (create-idempotent),
/// the owner paying. The same shape as the copy wallet's funding transfer.
export function transferTransaction({ owner, to, raw, blockhash }) {
  const data = Buffer.alloc(10);
  data[0] = 12;
  data.writeBigUInt64LE(BigInt(raw), 1);
  data[9] = 6;
  return compileTransaction({
    payer: owner, blockhash,
    instructions: [
      {
        programId: PROGRAMS.associated, data: Buffer.from([1]),
        keys: [
          { pubkey: owner, isSigner: true, isWritable: true },
          { pubkey: tokenAccount(to, USDC), isSigner: false, isWritable: true },
          { pubkey: to, isSigner: false, isWritable: false },
          { pubkey: USDC, isSigner: false, isWritable: false },
          { pubkey: PROGRAMS.system, isSigner: false, isWritable: false },
          { pubkey: PROGRAMS.token, isSigner: false, isWritable: false },
        ],
      },
      {
        programId: PROGRAMS.token, data,
        keys: [
          { pubkey: tokenAccount(owner, USDC), isSigner: false, isWritable: true },
          { pubkey: USDC, isSigner: false, isWritable: false },
          { pubkey: tokenAccount(to, USDC), isSigner: false, isWritable: true },
          { pubkey: owner, isSigner: true, isWritable: false },
        ],
      },
    ],
  });
}

export const RELAY_DEPOSIT = "99vQwtBwYtrqqD9YSXbdum3KBdxPAVxYTaQ3cfnJSrN2";
const RELAY = "https://api.relay.link";
const SOLANA_CHAIN = 792703809;
const AUSD = "0x00000000efe302beaa2b3e6e1b18d08d69a9012a";
/// What each EVM destination receives.
export const PAY_TO = {
  143: AUSD,
  1: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  8453: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  42161: "0xaf88d065e77c8cc2239327c5edb3a432268e5831",
  43114: "0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e",
  137: "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359",
};
/// Under this a cross-chain fee is most of it.
export const MIN_PAY = 1;
/// A transfer's fee, and a new USDC account's rent, paid in SOL by the sender.
const FEE_SOL = 0.0002;
const ACCOUNT_SOL = 0.00204;

const refusal = (status, error, reason) => ({ status, body: { error, reason } });
const solana = (value) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(value ?? ""));
const evm = (value) => /^0x[a-fA-F0-9]{40}$/.test(String(value ?? ""));

export async function payOut({ fetchImpl = fetch, rpc = solanaRpc(undefined, fetchImpl), owner, to, chainId, amount, apiKey = process.env.RELAY_API_KEY }) {
  const usd = Math.floor(Number(amount) * 1e6) / 1e6;
  const chain = Number(chainId);
  if (!solana(owner)) return refusal(400, "Your balance's address is required.", "invalid");
  if (!(usd >= MIN_PAY)) return refusal(400, `Send at least $${MIN_PAY}.`, "invalid");
  const toSolana = chain === SOLANA_CHAIN;
  if (toSolana ? !solana(to) || to === owner : !evm(to) || !PAY_TO[chain]) return refusal(400, "That address can't receive this.", "invalid");

  const held = await holdings({ fetchImpl, owner, fresh: true });
  if (!held) return refusal(502, "Your balance could not be read right now.", "unavailable");
  if (held.usdc + 1e-6 < usd) {
    if (held.usdc + held.jupusd + 1e-6 >= usd && held.jupusdRaw >= 10_000) {
      const quote = await swapQuote({ fetchImpl, owner, from: JUPUSD, to: USDC, amount: held.jupusdRaw });
      if (!quote || quote.out < held.jupusdRaw * 0.99) return refusal(502, "This couldn't be sent just now. Your balance hasn't moved.", "unavailable");
      return { status: 200, body: { step: "swap", transaction: quote.transaction, request: quote.request } };
    }
    return refusal(402, "There isn't that much in your balance.", "funds");
  }
  const raw = BigInt(Math.round(usd * 1e6));

  if (toSolana) {
    const account = tokenAccount(to, USDC);
    let opened = true;
    try { opened = Boolean((await rpc("getAccountInfo", [account, { encoding: "base64" }]))?.value); } catch {}
    if (held.sol < FEE_SOL + (opened ? 0 : ACCOUNT_SOL)) return refusal(409, "Your balance needs setting up first.", "fuel");
    const latest = await rpc("getLatestBlockhash", [{ commitment: "finalized" }]);
    const transaction = transferTransaction({ owner, to, raw, blockhash: latest.value.blockhash });
    return { status: 200, body: { step: "transfer", transaction: transaction.toString("base64"), sends: usd, arrives: usd, to, account } };
  }

  if (held.sol < FEE_SOL) return refusal(409, "Your balance needs setting up first.", "fuel");
  let quote;
  try {
    const response = await fetchImpl(RELAY + "/quote", {
      method: "POST",
      headers: { "content-type": "application/json", ...(apiKey ? { "x-api-key": apiKey } : {}) },
      body: JSON.stringify({ user: owner, recipient: to, originChainId: SOLANA_CHAIN, destinationChainId: chain, originCurrency: USDC, destinationCurrency: PAY_TO[chain], amount: String(raw), tradeType: "EXACT_INPUT" }),
    });
    quote = response.ok ? await response.json() : null;
  } catch {
    quote = null;
  }
  const step = quote?.steps?.length === 1 ? quote.steps[0] : null;
  const instructions = step?.items?.length === 1 ? step.items[0]?.data?.instructions : null;
  const arrives = Number(quote?.details?.currencyOut?.amountFormatted);
  const recipient = String(quote?.details?.recipient ?? to).toLowerCase();
  // Relay's one deposit instruction, signed by nobody but the owner, paying the address asked
  // for a fair amount. Anything else is not this send.
  const sound = Array.isArray(instructions) && instructions.length === 1 && instructions[0].programId === RELAY_DEPOSIT
    && Array.isArray(instructions[0].keys) && instructions[0].keys.every((key) => !key.isSigner || key.pubkey === owner)
    && /^0x[0-9a-f]{64}$/i.test(String(step.requestId ?? "")) && arrives >= usd * 0.97 && recipient === to.toLowerCase();
  if (!sound) return refusal(502, "This couldn't be sent just now. Your balance hasn't moved.", "unavailable");
  const latest = await rpc("getLatestBlockhash", [{ commitment: "finalized" }]);
  const transaction = compileTransaction({ payer: owner, blockhash: latest.value.blockhash, instructions: [{ ...instructions[0], data: Buffer.from(instructions[0].data, "hex") }] });
  return { status: 200, body: { step: "relay", transaction: transaction.toString("base64"), id: step.requestId, sends: usd, arrives, to } };
}

/// Sends a signed transfer or Relay deposit. Only those two shapes pass: this is not a relay
/// for whatever a caller signs.
export async function paySend({ rpc, fetchImpl = fetch, transaction }) {
  let programs;
  try { programs = inspectTransaction(Buffer.from(String(transaction ?? ""), "base64")).programs; } catch { programs = []; }
  const transfer = programs.length > 0 && programs.every((p) => p === PROGRAMS.associated || p === PROGRAMS.token) && programs.includes(PROGRAMS.token);
  const relay = programs.length === 1 && programs[0] === RELAY_DEPOSIT;
  if (!transfer && !relay) return refusal(400, "A signed send is required.", "invalid");
  try {
    const signature = await (rpc ?? solanaRpc(undefined, fetchImpl))("sendTransaction", [transaction, { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 5 }]);
    return { status: 200, body: { signature: String(signature) } };
  } catch {
    return refusal(502, "Solana didn't take this. Your balance hasn't moved.", "rejected");
  }
}
