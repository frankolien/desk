# Desk

**Trade perps and prediction markets on Solana, from your phone, with your face.**

Desk is a native iPhone app (and the same account on the web) where Face ID is the only key.
One dollar balance trades perps on Jupiter and Phoenix, bets on Jupiter's prediction markets,
and covers a leveraged trade against liquidation in the same tap. No seed phrase, no wallet
app, no extension.

Site and web app: [trydesk.trade](https://trydesk.trade) · [trydesk.trade/app](https://trydesk.trade/app).
iPhone build on TestFlight. Swift 6, SwiftUI, iOS 18.4+.

## Built during the Solana hackathon (1–8 December 2026)

Desk's entry for the Solana Foundation's Perps & Prediction Markets hackathon. Everything in
this section was built in the official window; the commits are linked so the dates can be
checked.

- **Phoenix Perps: 115 Solana markets in the app.** Crypto, US stocks, commodities and FX
  next to Jupiter's, each trade an isolated position signed with one Face ID and routed
  through Desk's Phoenix builder code. The ticket shows size, liquidation price and every fee
  before signing. Live prices from Phoenix's own stream, and each market page has an order
  book, the week's top traders on it and the market's details.
  ([4963ada](https://github.com/frankolien/desk/commit/4963ada),
  [f26f853](https://github.com/frankolien/desk/commit/f26f853),
  [f141655](https://github.com/frankolien/desk/commit/f141655),
  [2594d8c](https://github.com/frankolien/desk/commit/2594d8c),
  [90fab35](https://github.com/frankolien/desk/commit/90fab35),
  [37c89fa](https://github.com/frankolien/desk/commit/37c89fa))
- **Liquidation cover on Phoenix positions:** BTC, ETH and SOL at Phoenix's own liquidation
  price, bought from Jupiter's price-touch markets in the same Face ID.
  ([f26f853](https://github.com/frankolien/desk/commit/f26f853))
- **One perps list, one market per asset.** Each asset is shown once, on the Solana venue
  that trades it most, with a switch only when another venue has 1.5× the volume two days
  running. Today Jupiter carries SOL, BTC and ETH and Phoenix everything else.
  ([9802df3](https://github.com/frankolien/desk/commit/9802df3),
  [02fdd88](https://github.com/frankolien/desk/commit/02fdd88),
  [f314e22](https://github.com/frankolien/desk/commit/f314e22))
- **Switch markets without leaving the page:** a row of markets above the price and a
  searchable picker, across Jupiter and Phoenix.
  ([f9c4d3d](https://github.com/frankolien/desk/commit/f9c4d3d))
- **One dollar balance held on Solana.** Deposits from any chain land as USDC on the
  account's own Solana address, trades spend it directly, and sends go out from it to Solana
  or other chains. ([0a375dc](https://github.com/frankolien/desk/commit/0a375dc),
  [02961d7](https://github.com/frankolien/desk/commit/02961d7),
  [c8c5ed9](https://github.com/frankolien/desk/commit/c8c5ed9),
  [819a096](https://github.com/frankolien/desk/commit/819a096),
  [8f35e23](https://github.com/frankolien/desk/commit/8f35e23))
- **Social between Desk users:** follow each other (proven by a wallet signature), follower
  and following lists, profiles with a bio, and direct messages once two people follow each
  other, with block, report and push.
  ([ea9f8a5](https://github.com/frankolien/desk/commit/ea9f8a5),
  [4d3405e](https://github.com/frankolien/desk/commit/4d3405e),
  [97cc944](https://github.com/frankolien/desk/commit/97cc944),
  [9d89e1b](https://github.com/frankolien/desk/commit/9d89e1b),
  [00f7bd9](https://github.com/frankolien/desk/commit/00f7bd9))
- **Global top traders, fixed:** Phoenix's best traders join the ranking, Hyperliquid
  sub-accounts and builder-dex positions are counted, and Solana wallet history reads from an
  endpoint that keeps it. ([b2de5f3](https://github.com/frankolien/desk/commit/b2de5f3),
  [eaf549a](https://github.com/frankolien/desk/commit/eaf549a),
  [8b3ec35](https://github.com/frankolien/desk/commit/8b3ec35))
- **A tighter Home and a side menu:** perps as cards, a side menu from the Desk mark, and
  display settings for the Markets tab.
  ([1786b8f](https://github.com/frankolien/desk/commit/1786b8f),
  [8a32c7d](https://github.com/frankolien/desk/commit/8a32c7d),
  [2884d0e](https://github.com/frankolien/desk/commit/2884d0e))

The full Phoenix write-up, with how each step is kept safe and what was simulated on mainnet:
[docs/solana/phoenix.md](docs/solana/phoenix.md).

## Built before the window

Desk already existed when the hackathon opened, and the earlier work is what the new work
stands on. Labelled here so it isn't mistaken for this week's:

- **Solana trading, 18–30 November 2026:** Jupiter Perps up to 50x; **liquidation cover**,
  a perp plus the prediction market that pays if the price touches a level just inside the
  trade's liquidation price, in one Face ID (`web/api/_cover.mjs`); a prediction board read
  from Jupiter; five and fifteen minute Up or Down rounds; a social feed with reactions,
  replies and share cards; global top traders with every buy and sell on the chart; Solana
  copy trading through a capped, firewalled copy wallet; naira bank deposits; rebuilt charts.
- **Monad, September–October 2026:** perps on [Perpl](https://perpl.xyz) with Face ID as the
  trading key, copy trading of on-chain traders, alerts, widgets, a Live Activity and the web
  app. That version won *Best Mobile Trading App* and *Best Use of Perpl's API* at Monad
  Metropolis. Perpl and Monad still work in the app, behind the Solana venues.

## Real usage

Counted on the server as each Solana trade lands, each with its Solscan signature
(`GET /api/market-snapshot?view=usage`). On 2 December 2026: **6 people, 60 trades and
$1,750 of volume** on Solana (40 bets, 18 sold before the round ended, one $481 perp opened
and closed), all from before the window; the counter now also counts Phoenix trades.

## Security, in one paragraph

No server can trade for anyone, including ours. Keys are derived from the passkey on the
device for one action and never stored; the Solana key never leaves the phone or the browser
tab. Desk's server builds a transaction for the user to sign and forwards the signed one; it
holds no user key. Before anything is signed, both the app and the server check that the
transaction pays only the user's own accounts and calls only the programs that kind of trade
uses (Jupiter Perps, Jupiter's prediction markets, Phoenix, Token, ATA, ComputeBudget,
System). The one exception is opt-in copy trading, whose wallet key lives in AWS KMS behind
an owner allowlist, caps, a global halt and the same firewall.

## Layout

```
App/Desk            the iPhone app: screens, models, venues, social, alerts
App/DeskWidgets     widgets and the Live Activity
DeskKit/            the Swift package: money, chain and Solana transactions, auth, Perpl, UI
web/                the Vercel project: the site, the web app and the API
  api/              Jupiter, Phoenix, perps list, cover, bets, deposits, social, traders
  copyd/            the copy engine (Railway), Solana copy wallets, KMS signing
docs/               design notes; docs/solana/ is the hackathon pack
```

## Running it

```sh
xcodegen generate && open Desk.xcodeproj      # project.yml is the source of truth
swift test --package-path DeskKit             # the Swift package's tests
cd web && node --test                         # server tests (717 passing on 2 Dec 2026)
node web/tools/serve.mjs                      # the site on :8790 with the live API
```

The simulator uses a stub passkey; real key derivation happens only on hardware. Debug launch
arguments open any screen directly, so every screen can be captured without walking the flow.
Secrets live only in the server's environment on Vercel and Railway; the app has no server
credential to leak.

## Documents

- [`docs/solana/`](docs/solana/): the hackathon pack: the Phoenix write-up, the description,
  the video scripts and the demo run-through.
- [`docs/usdc-balance.md`](docs/usdc-balance.md): how the one balance is held on Solana.
- [`docs/solana-copy.md`](docs/solana-copy.md): Solana copy trading and its safety rules.
- [`docs/bank-transfer.md`](docs/bank-transfer.md): naira bank deposits.
- [`docs/trader-indexer.md`](docs/trader-indexer.md): the design for Desk's own trader data.
- [`docs/00-prd.md`](docs/00-prd.md), [`docs/01-technical-spec.md`](docs/01-technical-spec.md),
  [`docs/02-system-design.md`](docs/02-system-design.md): the original Monad-era design.
