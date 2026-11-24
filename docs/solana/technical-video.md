# Solana hackathon · Technical video outline

Five minutes, screen recording with your voice. Editor on the left, the phone or the web app on
the right. Each part names the file to have open. The figures are the ones measured on mainnet;
the date beside each says when.

## 0:00–0:40 · The shape

**Open:** `web/api/market-snapshot.mjs`.

- Desk has no market and no pool of its own. Perps are Jupiter Perps
  (`PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu`); bets are Jupiter's prediction API over
  Polymarket's events.
- Desk's API is a set of views on one function. Every trading view does the same two things:
  hands back an unsigned transaction, and passes a signed one on. It never holds a key.
- The phone is SwiftUI; the web app is plain JavaScript modules with no framework. Both derive
  the same Solana key from the same passkey.

## 0:40–1:30 · One Face ID, no stored key

**Open:** `App/Desk/SolanaPerps.swift` at `open(market:long:usd:leverage:protection:cover:)`,
then `web/public/app/trading.js` at `openPerp`.

- The passkey's PRF output derives an Ed25519 key for the one action and is wiped after. On the
  web the same derivation runs in the tab (`deriveSolanaKey`).
- Before signing, each transaction is checked on the device: addressed to the owner's account,
  and calling only the programs that kind of trade may call (`SolanaPrograms.perpTrade`,
  `SolanaPrograms.prediction`; on the web `PERPS` and `PREDICTION` in `bets.js`).
- The server checks the same transaction first: `tradeRefusal` in `web/api/_jupiter-perps.mjs`
  holds each instruction to what it may do, down to which token accounts may be made or closed.
  A trade that fails either check is never offered for signing.

## 1:30–2:50 · Liquidation cover

**Open:** `web/api/_cover.mjs`. Keep the ticket visible on the right with Cover on.

- The markets: "What price will Bitcoin hit <day | week | month>?", one Yes/No market per
  level. A level pays once any one-minute Binance candle reaches it. A liquidation happens the
  same way, on a touch.
- `liquidationAt`: the trade's liquidation price at the end of the span, with Jupiter's current
  borrow rate applied for the hours left.
- `pickLevel`: the level the price reaches just before that, at least 0.3% inside it because the
  market and the perp settle on different price sources. Closed levels, levels already passed
  and levels at 2.5 cents or less are skipped.
- `cover`: one offer per span, what a dollar pays with both fees in, and the week first. Cover
  that costs more than half of what it pays is marked not worth buying, and the ticket won't
  sell it.
- Show `web/test/cover.test.mjs`: the fixture is the real week of 23 November, and the tests
  pin which level each leverage gets.
- On the ticket: change the leverage from 5x to 10x and read the cost change. Measured
  24 Nov 2026 with Bitcoin near $60,200: 5x was covered at 50,000 for 5 cents a share, 10x at
  56,000 for 29 cents.

## 2:50–3:40 · A bet that only signs and sends

**Open:** `web/api/_bets.mjs` at `order`, then `App/Desk/Predictions.swift` at `keepBuilt`.

- The bet is built while the ticket is open and rebuilt when the side, the amount or the price
  changes. The hold only signs and sends.
- A bet that was sent and refused, or whose outcome isn't known, is never sent again without
  the person asking. Only a refusal to build carries on to the long way.
- The round's price is the one it settles on: Chainlink's stream, with a calibrated fallback
  that says "approximate" and won't call a round within three basis points of the line
  (`web/public/app/spot.js`).
- Measured 17 Nov 2026, before the bet was built ahead: a $5 bet landed on Solana 2.6 seconds
  after it was sent and Jupiter's keeper filled it 8.8 seconds after.

## 3:40–4:30 · One dollar balance

**Open:** `web/api/_send.mjs` at `prepare`.

- The person holds AUSD. A trade that needs money on Solana moves exactly that much across as
  USDC through Relay, signed as a permit, with no gas for the person to buy on either chain.
- The route is checked before it is signed: only the calls that send may make, and a loss limit
  of the network fee plus 1%.
- Money comes back the same way. Measured 18 Nov 2026: 13.70 USDC became 13.67 AUSD in
  15.7 seconds. A phone send to a Solana address took 11 seconds on 19 Oct 2026.
- Network fees: the account's first are covered; after that $1.50 of its own balance is swapped
  into SOL through Jupiter when it runs low.

## 4:30–5:00 · What reads the chain

**Open:** `web/api/_board.mjs` and `web/api/_bet-leaders.mjs`.

- The prediction board is one request per page to Jupiter, kept fresh for seconds, never an hour.
- Top prediction traders: Jupiter's monthly ranking, cut to wallets with a profit and ten bets
  or more, each tagged with what they mostly bet on from their own history.
- Close on the test run: `npm test` in `web/`, 612 tests.

## Not in the video

- Server-side copying on Solana exists only as a shadow run on the owner's own account. Don't
  present it as a feature.
- Don't claim a cover has paid out unless it has by the day you record.
