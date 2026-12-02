# Desk

**Trade perps and prediction markets on Solana, from your phone, with your face.** Desk is an
iPhone app where Face ID is the only key. One dollar balance trades 100+ perps markets on Jupiter
and Phoenix, bets on prediction markets, and covers a leveraged trade against liquidation in the
same tap. No seed phrase, no wallet app, no extension.

**[Get it on TestFlight](https://testflight.apple.com/join/zjQdZzMX)** · [Web app](https://trydesk.trade/app) · [trydesk.trade](https://trydesk.trade)

![Desk: Home, a perp on Jupiter with the market switcher, every market in one list, and TSLA on Phoenix](docs/images/desk.jpg)

*Home, a Bitcoin perp on Jupiter, every market in one list, and Tesla on Phoenix. Real screens, live prices.*

## Try it

| What | Where |
| --- | --- |
| The iPhone app | [Join the TestFlight](https://testflight.apple.com/join/zjQdZzMX) |
| The web app, same account as the phone | [trydesk.trade/app](https://trydesk.trade/app) |
| The site | [trydesk.trade](https://trydesk.trade) |
| Every market Desk lists, and the venue it routes each to | [`/api/market-snapshot?view=perps-all`](https://web-lovat-nine-49.vercel.app/api/market-snapshot?view=perps-all) |
| Every trade that has gone through Desk on Solana, with its signature | [`/api/market-snapshot?view=usage`](https://web-lovat-nine-49.vercel.app/api/market-snapshot?view=usage) |

## What is new here

1. **Cover against liquidation, in the same tap.** A leveraged trade is lost the moment the price
   touches its liquidation level. Jupiter lists prediction markets that pay the moment a price is
   touched. Turn on Cover and Desk buys the one that sits just inside your liquidation price,
   sized to pay your stake back. The ticket says it in one sentence before you sign: *"Costs
   $5.92. Pays $20.02 if BTC touches $56,000 by Monday, just before this trade is liquidated."*
2. **Every Solana perp in one list, routed for you.** Jupiter and Phoenix together: crypto, US
   stocks, commodities and FX. Each market appears once, on the venue that trades it most, and
   you switch markets without leaving the page.
3. **One dollar balance.** Deposit from any chain or by bank transfer; it's held as USDC on Solana
   and spent directly by every trade. Network fees are handled for you.
4. **Trading is social.** A feed of real trades, top traders ranked across venues with every buy
   and sell on the chart, copy trading, and following and messaging other Desk users.

## The problem

Perps and prediction markets already trade on Solana, but using them from a phone means a wallet
app, a seed phrase, a bridge and a different site for each venue. Leverage is all or nothing:
one wick and the stake is gone. Desk puts every market behind one balance and one Face ID, and
gives a new trader a way to see, and pay for, the risk they're taking.

## How it works

```mermaid
flowchart LR
  Phone["Desk on iPhone<br/>Face ID derives the key"] -- "the trade, unsigned" --> API["Desk API<br/>builds the transaction, holds no key"]
  API -- "checked, then signed on the phone" --> Phone
  Phone -- "signed transaction" --> Solana{{"Solana"}}
  Solana --> Jupiter["Jupiter Perps<br/>SOL, BTC, ETH"]
  Solana --> Phoenix["Phoenix Perps<br/>100+ markets"]
  Solana --> Predict["Jupiter prediction markets<br/>bets and cover"]
```

1. **The key never leaves the phone.** A passkey's output derives the Solana key on the device
   for one action; it's never stored. The same passkey signs in on the web.
2. **The server can't trade for you.** Desk's API builds each transaction and forwards the signed
   one; it holds no user key. Before anything is signed, the app and the server both check that
   the transaction pays only your own accounts and calls only the programs that trade needs.
3. **Desk runs no market of its own.** Perps are Jupiter Perps and Phoenix; bets and cover are
   Jupiter's prediction markets. Desk routes each perp to the venue with the most volume, and
   earns a small builder fee on Phoenix trades, shown on the ticket.

## On your iPhone

- **Native, not a web view.** SwiftUI with Liquid Glass, Face ID on every trade, live prices,
  candles or a line on every chart, and widgets.
- **Leverage you can see.** The liquidation price, every fee and the cover's cost are on the
  ticket before you sign.
- **Money in your way.** Crypto from any chain, or a bank transfer in naira that lands as dollars.
- **Copy the traders who win.** Follow a trader into a capped copy wallet; every copy passes the
  same checks before it is signed, and a global stop halts everything.

## Built with

Swift 6 and SwiftUI (iOS 18.4+) for the app, Node on Vercel for the API, and
[Jupiter](https://jup.ag), [Phoenix](https://phoenix.trade) and [Relay](https://relay.link)
on Solana. 717 server tests and the Swift package's tests run on every change.

```
App/Desk       the iPhone app
DeskKit/       the Swift package: money, chains, Solana transactions, auth, UI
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
