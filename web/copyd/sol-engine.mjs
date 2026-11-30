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
///
/// With an `executor` (sol-executor.mjs), a copier whose rules say "live" has each decision carried
/// out for real, and its book changes only for what actually went through; everyone else stays on
/// paper. The executor's own gates decide whether anything is signed.
export function createSolEngine({ store, reads, executor = null, now = Date.now, logger = console, balanceEvery = 6 }) {
  const day = () => new Date(now()).toISOString().slice(0, 10);
  let ticks = 0;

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

  const isLive = (copier) => Boolean(executor) && copier.rules?.mode === "live";

  async function log(owner, rows) {
    if (!rows.length) return;
    await store.lpush(SC.log(owner), ...rows.map((row) => JSON.stringify({ at: now(), mode: "shadow", ...row })));
    await store.ltrim(SC.log(owner), 0, LOG_LIMIT - 1);
  }

  /// A live decision carried out: the row says what happened, and only a success changes the book.
  async function carry(copier, move, today, row) {
    const done = await executor.act(copier, move, today);
    if (!done.ok) return { ok: false, row: { ...row, mode: "live", status: done.refused ? "skipped" : "failed", reason: done.reason } };
    if (done.spent) today.spent += done.spent;
    if (done.pnl < 0) today.lost += -done.pnl;
    return { ok: true, done, row: { ...row, mode: "live", status: done.nothing ? "nothing to do" : "copied", signature: done.signature ?? null } };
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
      const live = isLive(copier);
      const running = { ...today };
      const rows = [];
      let next = open;
      for (const move of moves) {
        const id = positionKey(move);
        const what = `${move.side === "long" ? "Long" : "Short"} ${move.market}`;
        const label = { open: "open", increase: "add", decrease: "trim", close: "close" }[move.kind];
        let row = { leader, kind: label, what, ...(move.margin ? { margin: move.margin } : {}), ...(move.leverage ? { leverage: move.leverage } : {}), ...(move.fraction ? { fraction: move.fraction } : {}), status: "would copy" };
        if (live) {
          const carried = await carry(copier, move, running, row);
          row = carried.row;
          if (!carried.ok) { rows.push(row); continue; }
        }
        if (move.kind === "open") {
          next = [...next, { leader, market: move.market, side: move.side, size: move.size, collateral: move.margin, share: move.share, openedAt: now() }];
        } else if (move.kind === "increase") {
          next = next.map((copy) => (copy.leader === leader && positionKey(copy) === id ? { ...copy, size: copy.size + move.size, collateral: copy.collateral + move.margin } : copy));
        } else if (move.kind === "decrease") {
          next = next.map((copy) => (copy.leader === leader && positionKey(copy) === id ? { ...copy, size: copy.size * (1 - move.fraction), collateral: copy.collateral * (1 - move.fraction) } : copy));
        } else if (move.kind === "close") {
          next = next.filter((copy) => !(copy.leader === leader && positionKey(copy) === id));
        }
        rows.push(row);
      }
      for (const skip of skipped) rows.push({ leader, kind: "skip", what: skip.id, status: "skipped", reason: skip.reason, ...(live ? { mode: "live" } : {}) });
      await store.set(SC.open(copier.owner), JSON.stringify(next));
      await store.set(SC.today(copier.owner, day()), JSON.stringify(live ? running : { ...today, spent }), { ex: 2 * 86_400 });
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
        const live = isLive(copier);
        if (plan.skipped) { rows.push({ leader, kind: "skip", what: event.mint, status: "skipped", reason: plan.skipped, ...(live ? { mode: "live" } : {}) }); continue; }
        const { move } = plan;
        let row = move.kind === "buy"
          ? { leader, kind: "buy", what: move.mint, usd: move.usd, status: "would copy" }
          : { leader, kind: "sell", what: move.mint, fraction: move.fraction, status: "would copy" };
        if (live) {
          // The live book holds a buy as what it cost; a sale's loss is its share of that, less what came back.
          const cost = (held[move.mint] ?? 0) * (move.fraction ?? 0);
          const carried = await carry(copier, move, today, row);
          row = carried.row;
          if (!carried.ok) { rows.push(row); continue; }
          if (move.kind === "sell" && carried.done.received != null && carried.done.received < cost) today.lost += cost - carried.done.received;
        } else if (move.kind === "buy") {
          today = { ...today, spent: today.spent + move.usd };
        }
        if (move.kind === "buy") {
          // The book holds a buy as its dollars; a sale takes its share of them.
          held[move.mint] = move.usd;
        } else {
          const left = (held[move.mint] ?? 0) * (1 - move.fraction);
          if (left < 0.01) delete held[move.mint]; else held[move.mint] = left;
        }
        rows.push(row);
      }
      await store.set(SC.held(copier.owner), JSON.stringify(held));
      await store.set(SC.today(copier.owner, day()), JSON.stringify(today), { ex: 2 * 86_400 });
      await log(copier.owner, rows);
      decided += rows.length;
    }
    return decided;
  }

  /// The copier's record patched, read fresh first so a change the API made meanwhile stands.
  async function patch(owner, change) {
    const copier = parse(await store.get(SC.copier(owner)));
    if (!copier) return null;
    const next = change(copier);
    await store.set(SC.copier(owner), JSON.stringify(next));
    return next;
  }

  /// Money out that the owner asked for (sol-withdraw), and turning off (sol-disable): closed and
  /// sold first if asked, then paid to the owner, then the record says how much actually left.
  /// A copier that never held money finishes without touching the chain.
  async function payouts() {
    let done = 0;
    for (const owner of await store.smembers(SC.copiers)) {
      const copier = parse(await store.get(SC.copier(owner)));
      const ask = copier?.withdraw;
      if (!ask || ask.doneAt || (ask.retryAt && ask.retryAt > now())) continue;
      const turningOff = copier.stage === "closing";
      let paid = 0, signature = null;
      if (Number(copier.budget ?? 0) > 0) {
        if (!executor) continue;
        const held = parse(await store.get(SC.held(owner))) ?? {};
        try {
          ({ paid, signature } = await executor.withdraw(copier, { closeAll: Boolean(ask.closeAll), turningOff, heldMints: Object.keys(held) }));
        } catch (error) {
          const reason = error?.message ?? "unknown";
          await patch(owner, (c) => ({ ...c, withdraw: { ...c.withdraw, lastError: reason, retryAt: now() + 5 * 60_000, tries: (c.withdraw?.tries ?? 0) + 1 } }));
          await log(owner, [{ kind: "withdraw", what: "Money back to you", status: "failed", reason, mode: "live" }]);
          continue;
        }
      }
      await patch(owner, (c) => ({
        ...c,
        budget: Math.max(0, Math.round((Number(c.budget ?? 0) - paid) * 100) / 100),
        withdraw: { ...c.withdraw, doneAt: now(), paid, signature, lastError: null },
        ...(turningOff ? { stage: "off", offAt: now() } : {}),
      }));
      if (ask.closeAll) { await store.set(SC.open(owner), "[]"); await store.set(SC.held(owner), "{}"); }
      if (turningOff) { await store.srem(SC.copiers, owner); await store.sadd(SC.retire, owner); }
      await log(owner, [{ kind: turningOff ? "off" : "withdraw", what: "Money back to you", usd: paid, status: "done", signature, mode: Number(copier.budget ?? 0) > 0 ? "live" : "shadow" }]);
      done += 1;
    }
    return done;
  }

  /// One round: every followed leader read once, every follower decided on. Halted, nothing is read.
  async function tick() {
    if (await store.get(SC.halt)) return { halted: true };
    await store.set(SC.heartbeat, String(now()));
    ticks += 1;
    const paidOut = await payouts().catch((error) => { logger.warn?.(`sol-copy: payouts: ${error.message}`); return 0; });
    const active = await copiers();
    if (executor && ticks % balanceEvery === 1) {
      for (const copier of active.filter((c) => isLive(c) || Number(c.budget ?? 0) > 0)) {
        try {
          const held = await executor.balance(copier);
          await store.set(SC.balance(copier.owner), JSON.stringify({ usdc: held.usdc, sol: held.sol, at: held.at }));
        } catch (error) { logger.warn?.(`sol-copy: ${copier.owner}'s balance couldn't be read: ${error.message}`); }
      }
    }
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
    return { copiers: active.length, leaders: leaders.size, decided, paidOut };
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
