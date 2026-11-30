/// Solana Auto-Copy's engine, shadow only (docs/solana-copy.md, step 3): it reads every followed
/// leader's Jupiter perps and token trades, decides what each copier would do with the planners in
/// sol-copy.mjs, keeps a paper book of those copies and logs every decision. It signs nothing and
/// holds no keys; live execution is a later step behind its own switch.
///
/// A leader is first seen without copying: positions they already hold and trades already made are
/// the baseline, so only what they do after being followed is copied. A read that fails is
/// skipped, never taken as the leader holding nothing.

import { SC } from "../api/_sol-copy.mjs";
import { planPerps, planToken } from "./sol-copy.mjs";

const LOG_LIMIT = 400;

/// Whether the leader sold (nearly) all of the token bought at `index`, later in the same read.
export function soldOutLater(events, index) {
  const { mint } = events[index];
  return events.slice(index + 1).some((e) => e.mint === mint && e.kind === "sell" && e.before > 0 && e.amount / e.before >= 0.95);
}
const parse = (text) => { try { return text ? JSON.parse(text) : null; } catch { return null; } };
const positionKey = (p) => `${p.market}-${p.side}`;

/// reads: perps(leader) → [{ market, side, size, collateral }] or null when unreadable;
///        tokenEvents(leader, since) → { events: [{ kind, mint, amount, before, signature, at }], last } or null.
export function createSolEngine({ store, reads, now = Date.now, logger = console }) {
  const day = () => new Date(now()).toISOString().slice(0, 10);

  async function copiers() {
    const owners = await store.smembers(SC.copiers);
    const found = await Promise.all(owners.map(async (owner) => {
      const copier = parse(await store.get(SC.copier(owner)));
      if (!copier || copier.stage !== "on") return null;
      const engineStop = await store.get(SC.pause(owner));
      return { ...copier, stopped: Boolean(copier.paused) || Boolean(engineStop) };
    }));
    return found.filter(Boolean);
  }

  async function log(owner, rows) {
    if (!rows.length) return;
    await store.lpush(SC.log(owner), ...rows.map((row) => JSON.stringify({ at: now(), mode: "shadow", ...row })));
    await store.ltrim(SC.log(owner), 0, LOG_LIMIT - 1);
  }

  async function todayOf(owner) {
    return parse(await store.get(SC.today(owner, day()))) ?? { spent: 0, lost: 0 };
  }

  /// The paper book: every shadow copy, by leader, as the planners would hold it.
  async function book(owner) { return parse(await store.get(SC.open(owner))) ?? []; }

  async function perpsFor(leader, follows) {
    const current = await reads.perps(leader);
    if (!current) { logger.warn?.(`sol-copy: ${leader}'s perps couldn't be read; skipped this round`); return 0; }
    const after = current.map(({ market, side, size, collateral }) => ({ market, side, size, collateral }));
    const before = parse(await store.get(SC.base(leader)));
    await store.set(SC.base(leader), JSON.stringify(after));
    if (!before) return 0;
    let decided = 0;
    for (const copier of follows) {
      if (copier.stopped) continue;
      const open = await book(copier.owner);
      const mine = open.filter((copy) => copy.leader === leader);
      const held = Object.fromEntries(mine.map((copy) => [positionKey(copy), { size: copy.size, collateral: copy.collateral }]));
      const shares = Object.fromEntries(mine.map((copy) => [positionKey(copy), copy.share]));
      const today = await todayOf(copier.owner);
      const { moves, skipped, spent } = planPerps({ before, after, held, shares, rules: copier.rules, caps: copier.caps, today });
      if (!moves.length && !skipped.length) continue;
      const rows = [];
      let next = open;
      for (const move of moves) {
        const id = positionKey(move);
        const what = `${move.side === "long" ? "Long" : "Short"} ${move.market}`;
        if (move.kind === "open") {
          next = [...next, { leader, market: move.market, side: move.side, size: move.size, collateral: move.margin, share: move.share, openedAt: now() }];
          rows.push({ leader, kind: "open", what, margin: move.margin, leverage: move.leverage, status: "would copy" });
        } else if (move.kind === "increase") {
          next = next.map((copy) => (copy.leader === leader && positionKey(copy) === id ? { ...copy, size: copy.size + move.size, collateral: copy.collateral + move.margin } : copy));
          rows.push({ leader, kind: "add", what, margin: move.margin, status: "would copy" });
        } else if (move.kind === "decrease") {
          next = next.map((copy) => (copy.leader === leader && positionKey(copy) === id ? { ...copy, size: copy.size * (1 - move.fraction), collateral: copy.collateral * (1 - move.fraction) } : copy));
          rows.push({ leader, kind: "trim", what, fraction: move.fraction, status: "would copy" });
        } else if (move.kind === "close") {
          next = next.filter((copy) => !(copy.leader === leader && positionKey(copy) === id));
          rows.push({ leader, kind: "close", what, status: "would copy" });
        }
      }
      for (const skip of skipped) rows.push({ leader, kind: "skip", what: skip.id, status: "skipped", reason: skip.reason });
      await store.set(SC.open(copier.owner), JSON.stringify(next));
      await store.set(SC.today(copier.owner, day()), JSON.stringify({ ...today, spent }), { ex: 2 * 86_400 });
      await log(copier.owner, rows);
      decided += rows.length;
    }
    return decided;
  }

  async function tokensFor(leader, follows) {
    const since = await store.get(SC.seen(leader));
    const read = await reads.tokenEvents(leader, since);
    if (!read) { logger.warn?.(`sol-copy: ${leader}'s token trades couldn't be read; skipped this round`); return 0; }
    if (read.last) await store.set(SC.seen(leader), read.last);
    if (!since) return 0;
    let decided = 0;
    for (const copier of follows) {
      if (copier.stopped) continue;
      const held = parse(await store.get(SC.held(copier.owner))) ?? {};
      let today = await todayOf(copier.owner);
      const rows = [];
      for (const [i, event] of read.events.entries()) {
        // Bought and sold out again before Desk saw the buy: copying both would only pay the spread twice.
        if (event.kind === "buy" && !(held[event.mint] > 0) && soldOutLater(read.events, i)) {
          rows.push({ leader, kind: "skip", what: event.mint, status: "skipped", reason: "They sold it again before Desk saw the buy." });
          continue;
        }
        const plan = planToken({ event, held: held[event.mint] ?? 0, rules: copier.rules, caps: copier.caps, today });
        if (plan.skipped) { rows.push({ leader, kind: "skip", what: event.mint, status: "skipped", reason: plan.skipped }); continue; }
        const { move } = plan;
        if (move.kind === "buy") {
          // The paper book holds a buy as its dollars; a sale takes its share of them.
          held[move.mint] = move.usd;
          today = { ...today, spent: today.spent + move.usd };
          rows.push({ leader, kind: "buy", what: move.mint, usd: move.usd, status: "would copy" });
        } else {
          const left = (held[move.mint] ?? 0) * (1 - move.fraction);
          if (left < 0.01) delete held[move.mint]; else held[move.mint] = left;
          rows.push({ leader, kind: "sell", what: move.mint, fraction: move.fraction, status: "would copy" });
        }
      }
      await store.set(SC.held(copier.owner), JSON.stringify(held));
      await store.set(SC.today(copier.owner, day()), JSON.stringify(today), { ex: 2 * 86_400 });
      await log(copier.owner, rows);
      decided += rows.length;
    }
    return decided;
  }

  /// One round: every followed leader read once, every follower decided on. Halted, nothing is read.
  async function tick() {
    if (await store.get(SC.halt)) return { halted: true };
    await store.set(SC.heartbeat, String(now()));
    const active = await copiers();
    const leaders = new Map();
    for (const copier of active) {
      for (const [leader, what] of Object.entries(copier.rules.leaders ?? {})) {
        const entry = leaders.get(leader) ?? { perps: [], tokens: [] };
        if (what.perps && copier.perps) entry.perps.push(copier);
        if (what.tokens && copier.tokens) entry.tokens.push(copier);
        leaders.set(leader, entry);
      }
    }
    let decided = 0;
    for (const [leader, { perps, tokens }] of leaders) {
      try {
        if (perps.length) decided += await perpsFor(leader, perps);
        if (tokens.length) decided += await tokensFor(leader, tokens);
      } catch (error) {
        logger.warn?.(`sol-copy: ${leader}: ${error.message}`);
      }
    }
    return { copiers: active.length, leaders: leaders.size, decided };
  }

  return { tick };
}

/// The engine's reads in production: Jupiter's keyless perps API and Solana RPC.
///
/// Token trades are read oldest first and `last` is the newest one actually read, so a round
/// that is cut short (a rate limit, say) keeps what it got and the next round carries on from
/// there. A transaction the node still can't find a few minutes after it landed is passed over.
export function solReads({ rpc, openPositions, solanaMovement, limit = 25, now = Date.now, giveUpMs = 5 * 60_000 }) {
  return {
    perps: (leader) => openPositions({ owner: leader }).catch(() => null),
    async tokenEvents(leader, since) {
      let signatures;
      try { signatures = await rpc("getSignaturesForAddress", [leader, { limit, ...(since ? { until: since } : {}) }]); } catch { return null; }
      if (!Array.isArray(signatures)) return null;
      if (!since) return { events: [], last: signatures[0]?.signature ?? null };
      const events = [];
      let last = since;
      for (const entry of [...signatures].reverse()) {
        if (entry.err) { last = entry.signature; continue; }
        let tx;
        // null: the node doesn't have it. undefined: the node couldn't be asked (rate limit, timeout).
        try { tx = await rpc("getTransaction", [entry.signature, { maxSupportedTransactionVersion: 0, encoding: "jsonParsed", commitment: "confirmed" }]); }
        catch (error) { tx = /not found|-32020|-32009/i.test(String(error?.message)) ? null : undefined; }
        if (!tx) {
          const old = entry.blockTime && now() - entry.blockTime * 1000 > giveUpMs;
          if (tx === null && old) { last = entry.signature; continue; }
          break;
        }
        last = entry.signature;
        const movement = solanaMovement(leader, entry.signature, tx);
        if (!movement) continue;
        for (const leg of movement.out) {
          const before = Number(leg.raw + leg.after);
          events.push({ kind: "sell", mint: leg.token, amount: Number(leg.raw), before, signature: entry.signature, at: movement.time });
        }
        for (const leg of movement.in) events.push({ kind: "buy", mint: leg.token, amount: Number(leg.raw), signature: entry.signature, at: movement.time });
      }
      return { events, last };
    },
  };
}
