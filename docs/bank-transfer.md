# Bank transfer (naira)

Add funds → Cash → Bank transfer: a person pays naira from their Nigerian banking app and
dollars land in their Desk balance. Built 30 Nov 2026. Cash-out to a bank is planned below
and not built.

The ramp partner is PAJ Cash, the one fliq runs in production. It is never named to the
person. Its docs are at docs.paj.cash; Desk uses the v2 API (`/pub/v2/…`).

## How a deposit moves

1. The app asks Desk's server for a transfer: wallet, the account's own Solana address,
   whole naira. (`POST /api/swap-quote?view=bank`, code in `web/api/_bank.mjs`.)
2. The server opens one order with the partner (`POST /pub/v2/onramp`, `fiatAmount`, USDC
   on Solana, `recipient` = that Solana address) and hands back the order's bank account,
   the exact naira to pay, the rate and the USDC it buys.
3. The person pays that account from their bank, within an hour, as the exact amount.
4. The partner sends USDC on Solana to the address. Desk reads the delivery transaction to
   say what actually arrived.

The app follows the order by asking Desk's server, which asks the partner. Nothing Desk
runs has to be up for the money to arrive.

### Why the money goes to the account's own Solana address

Desk's other route for Solana money is the wallet's converting deposit address (Relay),
which turns what lands into AUSD on Monad. It refunds a deposit it cannot fill, or one too
small for its fees, to whoever sent it. A bank transfer's sender is the partner's hot
wallet, so a refund would leave the person's money with the partner. fliq met the same
shape of problem on 14 Nov 2026: a delivery smaller than its converting address expected was
refunded to a place its app could not show.

The account's own Solana address is where "USDC on Solana" deposits already go: bets and
perps on Solana spend from it, and the one balance counts it. A token transfer to it
accepts any amount and has nothing that can send it back. The cost is one Face ID the first
time, to learn the address; nothing is signed.

## What the partner does that Desk had to plan for

| Behaviour | What Desk does |
| --- | --- |
| One order is at most ₦50,000 | Refused in the app as it is typed, and on the server |
| The bank account closes after an hour; pay the exact amount | Countdown on the pay step; the account is not handed out once closed |
| A repeat request opens a second order with a second account | Opening is sent once, never retried; the same unpaid amount gets the same order back for 45 minutes |
| `ERROR` can turn into a delivery hours later | Shown as "taking longer than usual", followed; only a day of it reads as stuck |
| A first delivery to a new wallet pays for its token account out of the USDC | "What arrived" is read from the delivery; the pay step warns; the done step says what it took |
| Calls can take seconds and time out | 30 s for opening, reads tried twice; the app waits longer than the server |
| Unfinished orders are deleted after 72 hours | A 404 after the first hour ends the order as expired, missing or stuck, by what was last known |
| People pay and close the app | An unpaid order is still asked about for three hours; the server's list brings open transfers back after a reinstall |

KYC is off for this business account, so an order needs no identity step and
`externalUserId` (`desk-<wallet>`) is only a label. If the partner turns KYC on, orders
answer 403 until each person is verified with a BVN or NIN (`/pub/v2/kyc/sessions`); the
app has no screen for that yet.

The partner reports no reason for a transfer it never matched (wrong amount, late, a
different account). Desk can only say "we haven't seen it" and give a reference.

## Setting it up

One secret, on the server only:

- `PAJ_BUSINESS_API_KEY`: the business key. Without it the route answers
  `{"available": false}` and the app shows "Bank transfers open soon".
- `PAJ_API_BASE_URL`: optional, defaults to `https://api.paj.cash`.

The key is on the Mac at `~/.paj_key`. From `web/`:

    vercel env add PAJ_BUSINESS_API_KEY production --sensitive < ~/.paj_key

There is no staging: the partner's staging does not know this business. Tests use fixtures
shaped like production's real answers (`web/test/bank.test.mjs`).

## A real test

Needs the key in Vercel, the server deployed, and a build with this on the phone.

1. `curl "https://web-lovat-nine-49.vercel.app/api/swap-quote?view=bank"` should say
   `"available":true` with a rate.
2. Add funds → Cash → Bank transfer. Type ₦2,000. Get bank details (Face ID once if this
   account has never shown its Solana address).
3. In a banking app, send exactly the amount shown to the account shown. Tap "I've sent it".
4. Expect "Received from your bank" within a few minutes, then "AUSD added". The first
   transfer arrives a little short: the token account's one-off.
5. Close Add funds mid-way on a second transfer to see it finish on its own, with the
   balance moving and a banner.

Not yet proven with money: steps 3 to 5.

## Launch flags (DEBUG)

`-bank-fixture` answers from memory. `-bank-step <waiting|looking|arriving|delayed|arrived|expired|missing|stuck|failed>`
starts there. `-bank-go` taps Get bank details, `-bank-sent` then says it was paid.
`-bank-refuse`, `-bank-off`, `-bank-amount <n>`, `-open-bank`. Add `-open-funds` and
`-predictions-owner <address>` to get there without Face ID.

## Cash-out to a Nigerian bank: the plan

Not built. Use the same partner's offramp order, not Paycrest.

**Why not Paycrest.** fliq's Paycrest order names an exact `amountToTransfer` (the quote plus
its network fee). A deposit that is short is swept and nothing is paid. Desk moves AUSD off
Monad through Relay as an exact amount *in*; what comes out the other side is the solver's
number, and `_send.mjs` records a route quoted at 2.4% that delivered 0.38%. Desk cannot
promise an exact amount out. Paycrest would also need its own Desk account, key and webhook
secret.

**Why the partner's offramp order fits.** `POST /pub/v2/offramp` with a bank code, an account
number and an amount returns a Solana address to pay. When the USDC arrives the partner
prices what actually arrived, at the business rate at that moment, and pays the bank. There
is no exact amount to hit, and the address is held for two hours.

The flow:

1. **Bank and account.** Bank list from `GET /pub/v2/bank`, cached. The person picks a bank
   and types the account number.
2. **Name check.** `POST /pub/v2/bank-account` checks the account with the bank and returns
   the name on it (safe to repeat). Show the name; the person confirms it is theirs.
3. **Quote.** Naira ≈ dollars × `offRampRate.rate` from `GET /pub/v2/rate`, shown as "about":
   the rate is set when the money arrives, not when it is quoted.
4. **Order.** `POST /pub/v2/offramp` (`amount`, USDC, `SOLANA`, a `referenceId`, a
   `narration`). Check the returned `accountName` is the one confirmed and keep the `address`.
5. **Send, straight away.** Desk's any-chain send (AUSD on Monad → USDC on Solana through
   DeskSend and Relay, one Face ID, proven at 11 s on 19 Oct) with the order's address as
   the recipient and the wallet as `refundTo`. If the dollars are already on the Solana
   side, a plain USDC transfer from the account's Solana address instead.
6. **Follow.** `GET /pub/v2/transaction/{id}`: INIT → PROCESSING → COMPLETED, with the same
   "ERROR is not an ending" rule as deposits. Signed webhooks (`X-PAJ-Signature`, secret per
   key) can drive a push; set the URL with `PATCH /pub/v2/webhook`.

Refunds and failures:

- The send fails before delivery: Relay refunds the wallet on Monad, the order lapses unpaid.
  Nothing is lost.
- The partner has the USDC and the order goes to ERROR: the money is with the partner. Its
  docs describe no automatic return. This is the case that needs a support line to the
  partner before any stranger's money goes through it.
- Order addresses come from a shared pool and a newer order on the same address cancels the
  older one, so step 5 must follow step 4 at once and an old address must never be reused.

Limits: the send's own floor is $1; the partner does not publish an offramp maximum, so
start low (the naira of $200 a payout) and raise it on evidence. Deposits worth less than
any fee set on the order go to ERROR.

Who can be paid: with KYC off, a payout goes to any account the person types, under Desk's
business. That is a third-party payout service in the eyes of the CBN's 5 Nov 2026 rules.
Keep it to the person's own name until a lawyer says otherwise.

Keys: the same `PAJ_BUSINESS_API_KEY`; the key's `webhookSecret` (as `PAJ_WEBHOOK_SECRET`)
only if webhooks are used.

**Safe to build before 5 Dec?** Not as something every user can tap. It is irreversible,
has never paid out once from Desk, its failure case ends with money at the partner, and the
maximum is unknown. It is about a day's work on top of what exists, and reasonable as an
owner-only switch once two small real payouts to the owner's own account have landed.
