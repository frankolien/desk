# Solana hackathon · Technical video outline

Five minutes, screen recording with your voice. Editor on the left, the phone or the web app on
the right. Each part names the file to have open. Figures are the ones measured on mainnet, with
the date beside each.

## 0:00–0:35 · The shape

**Open:** `web/api/market-snapshot.mjs`.

- Desk has no exchange and no pool of its own. Perps trade on Jupiter Perps
  (`PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu`) and Phoenix
  (`EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih`). Bets go through Jupiter's prediction
  markets.
- Desk's API is a set of views on one function. Every trading view does two things: it hands
  back an unsigned transaction, and it passes a signed one on. The server never holds a user's
  key.
- The phone is SwiftUI. The web app is plain JavaScript modules, no framework. Both derive the
  same Solana key from the same passkey, so one account trades in either.

## 0:35–1:20 · One Face ID, no stored key, every transaction checked twice

**Open:** `DeskKit/Sources/DeskChain/SolanaTransaction.swift` at `phoenixStep`, then
`web/api/_phoenix.mjs` at `phoenixRefusal`, then `web/public/app/bets.js` at `PHOENIX`.

- The passkey's PRF output derives an Ed25519 key for one action, and it is wiped after. In the
  browser the same derivation runs in the tab (`deriveSolanaKey` in `keys.js`).
- The server checks a transaction before offering it for signing. The device checks it again
  before signing. Both apply the same rule for each kind of trade:
  - Phoenix: only Phoenix, Ember, Flight (the builder code) and the compute budget run.
  - The token program may only create the user's own accounts, or approve Ember's authority on
    a withdrawal.
  - Only Phoenix's onboarder may co-sign a registration.
  - Jupiter Perps and the prediction markets each have their own rule (`perpTrade`,
    `prediction`; `PERPS` and `PREDICTION` on the web).
- Checked 5 Dec 2026: the server built a real Phoenix order and a real withdrawal for a funded
  account. Nothing was signed or sent. Both passed the browser's `PHOENIX` rule, and the Jupiter
  rule refused both.

## 1:20–2:10 · A Phoenix trade, step by step

**Open:** `web/api/_phoenix.mjs` at `open`, then `App/Desk/PhoenixPerps.swift` at
`open(market:…)`.

- Each call to `phx-open` returns the next step only. The client signs it, waits for it to land,
  and asks again:
  1. **fuel:** a little USDC swapped into SOL, in a swap a market maker pays the fee for.
  2. **register:** the Phoenix account, the first time (about 0.028 SOL in rent).
  3. **deposit:** USDC into the account.
  4. **order:** the isolated position, carrying Desk's builder code (6 bps through Flight).
- Steps go one at a time because Phoenix reads the account when it builds an order.
- Positions are isolated, so one trade's loss never touches another trade or the rest of the
  balance.
- Phoenix rate-limits by IP. `call()` waits out a 429 (it honours `retry-after`, up to 3 s, twice)
  before saying "Phoenix is busy" instead of failing the trade.
- Show the ticket: its liquidation estimate reproduces Phoenix's own, and a test pins it.
- Close is the same loop backwards: a reduce-only order, then the dollars withdrawn to the wallet.
- The first real Phoenix trade from the phone was a ZEC long, closed for +$0.44.

## 2:10–2:40 · One perps list, on the venue that trades it most

**Open:** `web/api/_perps-all.mjs`.

- Jupiter and Phoenix list some of the same assets, and the person only wants "BTC". Each asset
  goes to the venue with the most 24-hour volume.
- It stays there until another venue has at least 1.5× the volume on two daily checks in a row
  (`SWITCH_RATIO`, `SWITCH_DAYS`), so a quiet day doesn't move a market back and forth.
- The phone and the web read the same list, so a market opens on the same venue in both.

## 2:40–3:30 · Liquidation cover

**Open:** `web/api/_cover.mjs`. Keep a ticket on screen with Cover on.

- The markets: "What price will Bitcoin hit by <day | week | month>?", one Yes/No market per
  level. A level pays once any one-minute candle touches it. A liquidation also happens on a
  touch.
- `liquidationAt` works out the trade's liquidation price at the end of the span.
- `pickLevel` picks the level the price reaches just before that, at least 0.3% inside it,
  because the market and the perp settle on different prices.
- `cover` returns one offer per span. Cover that costs more than half of what it pays is marked
  not worth buying, and the ticket won't sell it.
- On Phoenix, `phx-cover` does the same at Phoenix's own liquidation price.
- Show `web/test/cover.test.mjs`: the fixture is the real week of 23 November.
- Measured 24 Nov 2026, Bitcoin near $60,200: 5× was covered at 50,000 for 5 cents a share, and
  10× at 56,000 for 29 cents.

## 3:30–3:55 · A bet that only signs and sends

**Open:** `App/Desk/Predictions.swift` at `keepBuilt`.

- The bet is built while the ticket is open, and the hold only signs and sends.
- A bet that was sent and refused is never sent again without the person asking.
- Up or Down rounds are priced from the Chainlink stream they settle on.

## 3:55–4:25 · One dollar balance, held as USDC on Solana

**Open:** `web/api/_deposit.mjs`.

- Each account gets one reusable deposit address per address family. The person sends from any
  chain and it lands as USDC on the account's own Solana address. Nothing is signed to deposit.
- Every trade spends that USDC directly, so a trade is one Face ID.
- Network fees are paid in SOL. The account's first are covered. After that, $1.50 of its own
  balance is swapped into SOL when it runs low.

## 4:25–4:50 · What the server watches

**Open:** `web/api/_perp-alerts.mjs`, then `web/api/_follows.mjs`.

- Position alerts are read from the person's Solana address on Jupiter and Phoenix:
  - a push each time the price moves another 2% from entry, at most 6 a day per position;
  - one warning a fifth of the way from liquidation;
  - a note when the position is closed or liquidated.
- If a venue can't be read, that is never treated as a close.
- Social is proven by the wallet. Following, followers and messages need a token signed by the
  account's key, and the Following list is kept on the server, so it survives a reinstall.

## 4:50–5:00 · Close

- Run `npm test` in `web/`: 736 tests pass.
- Show the same Phoenix market in the browser: the same list and ticket, signed in the tab with
  the same passkey.

## Not in the video

- Copying a trader on Solana runs in shadow only: it shows what it would have done, and no money
  moves. Present it only as shadow unless live copying has been switched on and a real copy has
  landed by the day you record.
- Don't claim a cover has paid out unless one has.
- Don't show a Phoenix trade made from the browser unless you've made one by then.
