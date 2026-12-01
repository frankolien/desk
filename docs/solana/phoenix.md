# Phoenix Perps in Desk

Built during the Solana Perps & Prediction Markets hackathon (1–8 Dec 2026). Everything below is new in this window; the rest of Desk (Jupiter Perps, liquidation cover, predictions, the feed, top traders) existed before it.

## What it is

Desk now trades every Phoenix perpetual on Solana from the phone, from the same AUSD balance and the same Face ID as everything else: 115 markets on 1 Dec, 56 crypto, 52 US stocks (Tesla, Nvidia, Anthropic, SpaceX…), 4 commodities (gold, oil…) and 3 FX pairs.

- **Isolated positions.** Each trade has its own collateral and its own liquidation price, shown on the ticket before anything is signed. A trade can only lose what was put into it.
- **One Face ID per trade.** Opening is a short series of Solana transactions the phone signs in one go, each built by Desk's server only after the one before it has landed: SOL for the account the first time, opening the Phoenix account the first time, moving the dollars in, the order. Closing sells the position and moves its dollars back to the wallet.
- **Liquidation cover on Phoenix positions.** For Bitcoin, Ethereum and Solana, Desk's cover (a prediction market that pays if the price touches a level just inside the liquidation price) now uses Phoenix's liquidation price.
- **Desk earns on every trade.** Orders are routed through Desk's Phoenix builder code (Flight, 6 bps). In simulation, a $29.55 SOL fill paid Desk's builder account 17,730 base units, exactly 6 bps.
- **Phoenix traders in Desk's top traders.** Phoenix's leaderboard joins the global ranking as "Perps on Phoenix", and a Solana trader's profile shows their open Phoenix positions.

## Why Solana

Phoenix is an order book on Solana; Desk's prediction markets (Jupiter) are on Solana too. Cover is a perp on one and a prediction market on the other, bought in the same Face ID, which only works because both live on the same chain. Desk now keeps every perp on Solana instead of routing to another chain.

## How it is kept safe

- Desk's server holds no key. It builds each transaction; the phone signs it.
- Every transaction is checked twice before signing, on the server (`phoenixRefusal` in `web/api/_phoenix.mjs`) and on the phone (`SolanaPrograms.phoenixStep` in DeskKit): the user pays the fee; only Phoenix, Ember (Phoenix's USDC converter), Flight (the builder code) and the compute budget run; the token program may only create the user's own accounts or let Ember's authority convert the user's Phoenix dollars on a withdrawal; only Phoenix's onboarder may co-sign a registration.
- Positions are isolated, so one trade's loss never touches another trade or the rest of the balance.

## Proof

Simulated on Solana mainnet against production Phoenix, signatures off, nothing sent:

| Step | Result |
|---|---|
| Register a fresh wallet (no-referral onboarding), with a funded payer | passed; 0.0279 SOL rent |
| Deposit 10 USDC for a registered wallet | passed |
| Isolated SOL long and TSLA short, with Desk's builder code | passed; builder fee collected |
| Reduce-only close of an isolated BTC position | passed |

The ticket's liquidation estimate reproduces Phoenix's own (66.5 long and 80.6078 short for 1 SOL on $10 at a 73.70 mark); a test pins it. Web tests: 691 pass, 0 fail.

Not yet proven with real money: the first real Phoenix trade is the user's to make.

## Commits

| Commit | What |
|---|---|
| `4963ada` | Server: 115 markets, register/deposit/order/close/withdraw built step by step, transaction checks, usage counting |
| `f26f853` | Server: SOL for the account, cover at Phoenix's liquidation price, PNG logos, mark candles |
| `f141655` | App: Phoenix markets in Markets → Perps, the market page, the isolated-trade ticket with cover; DeskKit signing rule |
| `b2de5f3` | Top traders: Phoenix's leaderboard in the global ranking, open Phoenix positions on profiles |

## Open-source and third parties

- `@ellipsis-labs/rise` (MIT), Phoenix's TypeScript SDK, builds the deposit and withdrawal instructions.
- Phoenix's public API builds isolated orders and registration instructions.
- images.weserv.nl turns Phoenix's SVG logos into PNGs for iOS.
