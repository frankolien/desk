# Desk

**Trade perps and prediction markets on Solana, from your phone.**

Desk is an iPhone app, with the same account on the web, where Face ID is your key. One dollar
balance lets you trade perps, bet on prediction markets, follow the best traders and copy them.
No seed phrase, no wallet app, no extension.

[trydesk.trade](https://trydesk.trade) · [Web app](https://trydesk.trade/app) · iPhone build on TestFlight

## Features

- **Perps on Solana.** 100+ markets across crypto, US stocks, commodities and FX, on Jupiter and
  Phoenix. Each market is shown once, on the venue that trades it most.
- **Liquidation cover.** Open a perp and, in the same tap, buy the prediction market that pays
  out just before your trade would be liquidated. The ticket shows what it costs and what it
  pays before you sign.
- **Prediction markets.** Sports, crypto, politics and more from Jupiter, plus five and fifteen
  minute Up or Down rounds.
- **Top traders and copy trading.** A global ranking across venues, profiles with every buy and
  sell on the chart, and copy trading with caps and safety checks.
- **Social.** A feed of real trades, reactions and replies, following other Desk users, and
  direct messages.
- **Money in and out.** Deposit crypto from any chain or by bank transfer; your balance is held
  as USDC on Solana and sends anywhere.

## How it stays safe

Your keys are derived from your passkey on the device, used for one action and never stored.
Desk's server builds transactions for you to sign and holds no user keys. Before anything is
signed, both the app and the server check that the transaction only pays your own accounts and
only calls the programs that trade needs.

## Built with

Swift 6 and SwiftUI (iOS 18.4+) for the app, Node on Vercel for the API, and
[Jupiter](https://jup.ag), [Phoenix](https://phoenix.trade) and Solana for trading.

```
App/Desk       the iPhone app
DeskKit/       the Swift package: money, chains, auth, UI
web/           the site, the web app and the API
docs/          design notes
```

## Running it

```sh
xcodegen generate && open Desk.xcodeproj
swift test --package-path DeskKit
cd web && node --test
node web/tools/serve.mjs     # the site locally, with the live API
```

The simulator uses a stub passkey; real key derivation runs on a device. Server secrets live
only in the hosting environment.
