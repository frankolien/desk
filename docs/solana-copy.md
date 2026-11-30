# Solana auto-copy: the copy wallet

Status (30 Nov 2026): branch `solana-venues`. Steps 1–3 and 5 are built; the shadow run has been
live in production since 21 Nov (one copier, the owner's). The live path (step 4) is built and
tested, and every live transaction shape was simulated on mainnet with a funded wallet, but it is
switched off and has never signed: see "Going live" at the end. Decided 19 Nov 2026: a copy wallet whose key
Desk's server holds (custodial), chosen over one-tap copy. Read with
[server-copy.md](server-copy.md) (Perpl) and [spot-copy.md](spot-copy.md) (Monad tokens): this
reuses their device key, request signing, engine shape, intents, halt and notifications.

## What it does

Pick a trader (a top Jupiter Perps trader, or any Solana wallet you follow). Give Desk a budget
and limits. From then on, with the app closed:

- When they **open, add to, trim or close a perp on Jupiter**, the copy wallet does the same, at
  your size, within your limits.
- When they **buy a Solana token** (memecoins and pump.fun launches included), the copy wallet
  buys your fixed amount. When they sell, it sells the same share of what it copied.

Every result is a push. The app shows the copy wallet's balance, open copies and log, and
**Withdraw** sends everything back to your own balance at any time.

## Custody, said plainly

Perpl's keys can only trade, and Monad's spot copy runs inside a hook the wallet enforces. Solana
has neither for a plain wallet: whatever the copy wallet's key can sign, it can sign anything,
including a transfer out. So:

- **The copy wallet is custodial.** Its key is made inside AWS KMS (Ed25519) and never leaves it.
  Nobody, Desk included, can read it, but Desk's copy engine can ask KMS to sign with it. A
  compromise of that engine, or of its AWS credentials, could move what the copy wallets hold.
- **Your main balance never is.** Your own Solana side and your Monad wallet stay keyed to your
  passkey. Only what you choose to move into the copy wallet is at risk, and the app says so in
  those words before the Face ID that funds it.

What narrows the risk:

| Guard | Where |
|---|---|
| One KMS key per copy wallet, never reused, tagged `desk:purpose=solana-copy` | AWS |
| Only `desk-copyd` may `Sign`, only on those keys, only `ED25519_SHA_512`; the API that creates them can never sign | IAM (below) |
| Every transaction is built by the engine and passes a firewall before KMS is asked: the only signer is the copy wallet; programs are only Jupiter Perps, Jupiter Ultra's routers, Token, Token-2022, ATA, ComputeBudget, System; a transfer out may go **only** to the owner's own Solana address recorded in the signed grant | copyd, checked again immediately before signing |
| Budget cap per copy wallet (beta: 100 AUSD) and a cap on the total Desk holds across all copy wallets (beta: 1,000 AUSD); deposits that would pass either are refused | API |
| Per-trade, per-day and daily-loss caps from the signed grant, which the device key can lower but not raise | copyd |
| Global halt (`scopy:halt`, env flag), checked before every signature | copyd |
| Append-only audit of every signature: copier, transaction hash, purpose, result | Redis (`scopy:audit:*`), and CloudTrail for KMS |

**Non-custodial follow-up.** Swig (Anagram's smart wallet for Solana)
give Solana what Calibur gives Monad: a wallet whose root is the user's passkey (secp256r1), with a
second role for Desk's key limited to named programs and spending limits. The open questions are
whether Jupiter Ultra routes and Jupiter Perps accept a smart-wallet PDA as owner through one more
CPI level, and the work to build Swig transactions from Ultra's `/swap-instructions`. That's a
spike for after 5 Dec, not this build.

## Shape

```
 iPhone (Desk)                          Desk API (Vercel fra1)             copyd (Railway, EU)
 ─────────────                          ──────────────────────             ───────────────────
 Turn on: Face ID                       /api/copy/sol-prepare
   ├─ Solana key signs the grant   ───▶   creates the KMS key  ───▶ AWS KMS
   └─ signs the funding transfer        /api/copy/sol-enable                 leader watcher
        (owner USDC → copy wallet)        checks grant, stores copier          ├─ perps: Jupiter position accounts
 Rules, pause, withdraw, off            /api/copy/sol-* (device-key signed)    └─ tokens: worker's wallet ledgers
   signed by the device key        ───▶   writes scopy:copier:*, dirty  ──▶  planner (rules, caps)
                                                                             executor
                                                                               ├─ builds: _jupiter-perps, Ultra
                                                                               ├─ firewall, then KMS Sign
                                                                               └─ sends, reconciles
                                                                             notifier ──▶ APNs
```

## Turning it on (one Face ID)

1. **Prepare.** The app asks `/api/copy/sol-prepare`. The API creates a KMS key (alias
   `alias/desk-copy/solana/<owner>/<n>`) and returns its public key, which **is** the copy
   wallet's address. Rate limited as server copy's `prepare` (six an hour, reused for 20 minutes).
2. **The sheet.** Budget (default 50 AUSD), what to copy (perps, tokens, or both), per-trade size,
   max leverage, daily loss limit, and the custody sentence above. Then Face ID.
3. **One Face ID** opens the wallet and Solana keys (`withWalletAndSolana`) and:
   - signs the **grant** with the Solana owner key (Ed25519), plain text, line for line;
   - tops the Solana side up from the wallet's AUSD if it's short (the existing `fund()`);
   - signs the **funding transfer**: USDC from the owner's account to the copy wallet's
     (`createIdempotent` + `transferChecked`), built by the API, checked on the phone against a new
     `SolanaPrograms.copyFunding` set (Token, ATA, ComputeBudget). Desk's sponsor pays the fee.
4. **Enable.** `/api/copy/sol-enable` checks the grant's signature against the owner address, that
   the copy wallet in it is the key it just made, the caps against the beta limits, and sends the
   funding transfer. The copier is stored and added to `scopy:copiers`; the engine picks it up
   from `scopy:dirty`.
5. **Fees.** The copy wallet needs a little SOL for network fees and Jupiter Perps' position rent
   (about 0.0055 SOL per open position, returned on close). On the first copy the engine swaps
   1.5 USDC into SOL through Ultra's gasless route, the same move as a first bet's.

The grant:

```
Desk Solana Auto-Copy grant
I let Desk's server trade this copy wallet within these limits, and pay out only to me.
Owner: <base58, the account's Solana address>
Copy wallet: <base58, the KMS key>
Device key: <P-256, b64url>
Copy perps: yes
Copy tokens: yes
Max per perp (margin): 20 AUSD
Max leverage: 10x
Max per token buy: 10 AUSD
Max spent per day: 100 AUSD
Max daily loss: 50 AUSD
Issued: 2026-11-19T12:00:00.000Z
```

Every later request (rules, pause, resume, withdraw, off) is signed by the Secure Enclave device key
in server copy's canonical form (`desk-copy\n{chain}\n POST\n/api/copy/{action}\n…`), so routine
changes need no Face ID. Raising a cap needs a fresh owner-signed grant (Face ID); lowering one
doesn't.

## What gets copied

### Perps on Jupiter

**Detection.** A Jupiter position lives at an address derived from the owner, the market and the
side (seeds to be confirmed against Jupiter's program in step 1), so each leader has at most six
(BTC, ETH, SOL × long, short). copyd subscribes to those
accounts over the RPC's websocket (`accountSubscribe`), so a change arrives within a slot or two,
and reads `/positions?walletAddress=` every 15 s regardless (a dropped socket costs at most 15 s).
The read is the truth; the socket is a hint, as in server copy.

**Moves.** Diffing a leader's last read against the new one gives: opened, increased (size up),
decreased (size down), closed (gone). Jupiter fills requests through a keeper within 45 s, so a
leader's request that hasn't filled is invisible until it has; copies follow fills, not requests.

**Rules (per followed leader):**

| Rule | Default | Limit |
|---|---|---|
| Margin per copy | 10 AUSD, fixed | grant's max per perp |
| Or a share of the leader's collateral | off | same |
| Leverage | the leader's | grant's max leverage; Jupiter's floor of 1.1x |
| Markets | all three | |
| Copy increases | yes, same proportion | per-trade cap applies to each |
| Copy closes and trims | always, same proportion | never blocked by caps |
| Skip if the price has moved more than | 1% from the leader's entry | |

Jupiter keeps one position per owner, market and side. Two leaders long SOL become one copy
position; the engine keeps each leader's share of it (`scopy:share:<copier>:<market>:<side>`), so
a leader's close trims only their part (a decrease by size). The minimum collateral is $10, so a
copy below it is skipped with a sentence, not rounded up.

**Orders.** Opening and trimming reuse `_jupiter-perps.mjs` (`open`, a decrease by size, `close`)
with the copy wallet as owner. The firewall is `checkTrade` with the copy wallet as the owner.

### Tokens (memecoins included)

**Detection.** The worker already indexes followed Solana wallets into `wl:<address>` ledgers
every 12 s (`indexSolanaWallet`). Leaders being copied join that fast lane through
`scopy:leaders`, as spot copy does on Monad. copyd diffs each ledger against
`scopy:seen:<leader>`. Latency: 15–25 s, the same as Monad spot copy today; direct log
subscription for leaders is the next step.

**Buy rule:** spot copy's, on Solana:

- Skip the leader's buy if it's under 250 USD (dust, tests) or over a bait maximum, if the
  token's mint or freeze authority is still held, if Jupiter scores it low on organic trading,
  if its pool is under 25k USD, or (buy-once, on by default) if the copy already holds it.
- Amount: the fixed amount (default 5 AUSD), capped by the grant.
- **Round-trip check:** quote the amount back from the token through Ultra. Under 85% of the
  spend (tax, honeypot, no depth) is skipped as "Can't sell back".
- Order: `_solana-tokens.mjs` `order` with the copy wallet as taker; firewall `checkSwap`.

**Sell rule.** The leader sold a fraction *f* of their holding: sell *f* of what the copy bought
(`scopy:held:<copier>:<mint>`), all of it when they sold out. A copy never sells what it didn't
buy.

## Executing

As server copy:

1. An intent `scopy:intent:<copier>:<id>` is written (`planned`) before anything is built.
2. Build through the existing modules, run the firewall, check the halt, the lease and the
   grant's caps again, then ask KMS to sign the transaction's message (`MessageType RAW`; a
   Solana message is at most 1,232 bytes, inside KMS's 4,096). Splice the signature into the
   owner's slot.
3. Send (`perp-send` / Ultra `execute`); write `sent`, then the result.
4. Reconcile on restart from positions and holdings, never by sending again.

Single-flight per copier; pause after three failures in a row; an hourly order cap (30).

## Money out

**Withdraw** (device key): the engine sells nothing on its own. It moves the copy wallet's USDC to
the owner address in the grant, the only destination the firewall accepts. **Close everything and
withdraw** closes open copies, sells copied tokens, then moves the USDC. **Turn off** does the
latter, then disables the KMS key and schedules its deletion; the SOL float goes with the last
transfer (the account rent is reclaimed by closing the token accounts).

If Desk's engine were ever down, the owner still has the grant and Desk's API can run the same
withdrawal from Vercel with copyd's role; this is the one other path allowed to sign, and only a
payout to the grant's owner.

## Notifications

Server copy's, with Solana wording: "Copied AhHd…EKQ7: Short SOL 10x, 20 AUSD", "Closed with
AhHd…EKQ7: +3.40 AUSD", "Bought 5 AUSD of DCTY with 43sD…KvxP", "Couldn't copy: the price had
moved 1.4%", "Paused: today's copy losses reached 50 AUSD", "Withdrew 61.20 AUSD to your balance".

## Storage (Redis)

| Key | What |
|---|---|
| `scopy:copier:<owner>` | grant, device key, KMS key id, copy wallet, rules, paused |
| `scopy:copiers` | enabled copiers |
| `scopy:followers:<leader>` | copiers following a leader |
| `scopy:leaders` | leaders the worker's fast lane must index |
| `scopy:base:<leader>` | last perps read |
| `scopy:seen:<leader>` | last token ledger event acted on |
| `scopy:share:<copier>:<market>:<side>` | each leader's share of a merged copy position |
| `scopy:held:<copier>:<mint>` | what token copies bought |
| `scopy:intent:<copier>:<id>` | intents and their states |
| `scopy:log:<copier>` | the Recent list (400) |
| `scopy:audit:<copier>` | every signature: hash, purpose, result |
| `scopy:dirty`, `scopy:pause:<copier>`, `scopy:halt` | as server copy |
| `scopy:custody` | total AUSD Desk holds in copy wallets, for the global cap |

The engine shares server copy's leader lease (`copy:lease`): one copyd, one engine, Perpl and
Solana in the same loop.

## AWS

Two changes, applied with `web/copyd/iam/update.sh` by the account owner:

- `desk-copy-api`: may also `CreateKey` Ed25519 `SIGN_VERIFY` keys tagged
  `desk:purpose=solana-copy` (no `stage`), name them `alias/desk-copy/solana/*`, read their public
  keys, disable them and schedule their deletion. Still denied `Sign` on them.
- `desk-copyd`: may `Sign` with `ED25519_SHA_512` on keys tagged `desk:purpose=solana-copy`.

The IAM simulator cases go in beside the existing 20: the API can't sign with a Solana copy key,
copyd can't create, tag or delete one, and neither can touch a key tagged otherwise.

Railway: `SOLANA_RPC` and `SOLANA_WS` (a paid endpoint; the public one rate-limits websockets).
Vercel: nothing new beyond the existing `COPY_AWS_*`.

## Order of work

1. **Pure core, tested without network or keys:** grant text and its Ed25519 check; the firewall
   (signers, programs, payout destination); perps move diff and the share ledger; token buy and
   sell rules; a signer interface with a local Ed25519 signer for tests and KMS for production.
2. **API:** `sol-prepare`, `sol-enable` (grant, caps, funding transfer), `sol-state`, `sol-rules`,
   `sol-pause`, `sol-withdraw`, `sol-disable`, in `_copy.mjs` beside Perpl's.
3. **Engine in shadow** on mainnet: real leaders, decisions logged, nothing signed, for a day.
4. **IAM and Railway** (account owner), then **live with one copier and a 20 AUSD budget**,
   halt and withdraw exercised first.
5. **App:** Auto-Copy on Solana profiles and Top traders rows; the turn-on sheet; the copy wallet
   screen (balance, open copies, log, Withdraw, Turn off).
6. Beta caps lifted only after a week without an unexplained signature in the audit.

## Open questions

- Jupiter's keyless perps API rate limit under one engine reading many leaders every 15 s. The
  account subscriptions carry most of it; a paid key may still be needed.
- Whether Ultra quotes gasless for the copy wallet's small buys. If not, the SOL float pays the
  fee (about 0.00001 SOL a transaction).
- Regulatory: holding users' money, even small budgets, is a different position from Desk's
  non-custodial rest. Worth a lawyer's read before mainnet beyond the founder's own account.

## Going live (written 30 Nov 2026)

What is built: `web/copyd/sol-executor.mjs` (every gate, the firewall on Jupiter's real shapes,
KMS signing, intents and audit, money out), the engine carrying out a live copier's decisions,
`sol-fund` for money into a copy wallet that's already on, the app's Go live and Withdraw, and the
API's sweep retiring a turned-off wallet's key. Proven without money: unit tests for every gate and
refusal, and mainnet `simulateTransaction` (signature checks off) of a perps open short and long,
a trim, a close, a token buy, the USDC-to-SOL fee top-up (gasless) and a payout, each built fresh
for a funded wallet and passed through the firewall first. A token sale was not simulated (no test
wallet held a token Jupiter would route); it uses the same builder as the buy.

Every switch below is off today. Do them in order; each step can be stopped at.

1. **AWS** (the account owner). Renew the session, check the policies, then apply them:
   ```
   aws login --profile desk
   cd ~/hackatons/desk/web/copyd/iam
   ./check-solana.sh        # every line must say ok
   ./update.sh              # only if the check passed
   ./check-solana.sh        # again: now against what's live
   ```
2. **Railway, service `copyd`.** A paid Solana RPC (the public one rate-limits: on 30 Nov the
   shadow run read no token trades for six hours because of it), and the owner list:
   ```
   cd ~/hackatons/desk/web/copyd
   railway variables --service copyd --set "SOLANA_RPC=<paid https endpoint>"
   railway variables --service copyd --set "SOLANA_COPY_OWNERS=DTyR54C98jtA2CVqZtSXN8afQasGyYMkdnJt2KNQoHYb"
   ```
   Leave `SOLANA_COPY_LIVE` unset for now. Deploy copyd (`./deploy.sh`) and read its log for
   `Solana copy on … live copies off (shadow only)`.
3. **Fund in shadow.** Deploy the web API first (`cd ~/hackatons/desk/web && vercel deploy --prod`)
   so `sol-fund` exists. In the app: Signals → Following → the Solana copy wallet → Copy for real,
   budget 20 AUSD, Face ID. The copy wallet shows 20 AUSD within a couple of minutes and stays in
   shadow because live isn't switched on yet: the API refuses it.
4. **Exercise halt and withdraw before any copy.** Withdraw everything in the app; the 20 AUSD must
   come back to your balance (the payout needs a little SOL in the copy wallet: if it says so, that
   is the gap described below). Then fund 20 AUSD again.
5. **Switch live on, both sides:**
   ```
   cd ~/hackatons/desk/web && vercel env add SOLANA_COPY_LIVE production   # value: 1
   vercel deploy --prod
   railway variables --service copyd --set "SOLANA_COPY_LIVE=1" && (cd copyd && ./deploy.sh)
   ```
   copyd's log now says `live copies allowed for invited owners in live mode`. In the app, Go live.
6. **Watch** the copy wallet's log in the app and `railway logs --service copyd`. Every signature
   is in Redis `scopy:audit:<owner>` with its purpose and result.

**Stop everything, at once:** `scopy:halt` stops the engine before it reads anything and is
checked again right before every signature.
```
cd ~/hackatons/desk/web && node -e 'import("./api/_store.mjs").then(async ({ redisStore }) => { await redisStore().set("scopy:halt", "1"); console.log("halted") })'
```
Remove the key to resume. `SOLANA_COPY_HALT=1` on Railway does the same for live copies across a
redeploy.

**A clean first run:** each leader move appears in the log as Copied with a signature you can open
on a Solana explorer, from the copy wallet, to Jupiter; Skipped rows give a reason; no Didn't go
through rows, or each with a reason that explains itself; `scopy:audit` has one row per signature
and no purpose you don't recognise; the copy wallet's balance moves only by trades and fees; Withdraw
brings back what the balance said.

**Known gaps:**
- The first live copy pays for SOL with a gasless 2 USDC swap. That shape passed the firewall and
  simulated, but Jupiter only offers gasless above some size it doesn't publish; if it refuses,
  the copy wallet has no SOL and every copy says so. Until that is proven, a cheap fallback is to
  send 0.02 SOL to the copy wallet's address by hand after funding.
- No push notifications for Solana copies yet; the log in the app is the record.
- The phone checks the funding transfer's programs, not its destination; the server builds it and
  checks it byte for byte before sending.
- A trader's token buys are copied however small the trader's own buy was; the doc's 250 USD floor
  needs the buy valued, which the engine doesn't do yet.
