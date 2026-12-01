# Desk's trader indexer

Status: design, 1 Dec 2026. Nothing is built yet. Written from four research passes (Hyperliquid, Solana, EVM chains, P&L/storage/serving) whose raw measurements are in the session scratchpad `indexer/`.

## Why

Top traders, profiles and position pages read other people's data today (`web/api/_traders-global.mjs`): Hyperliquid's leaderboard and `info` API, Mobula, Solana Tracker, Jupiter. Each has a limit that showed up as a wrong number in the app:

- **Hyperliquid's API keeps only the last ~10,000 fills of an active wallet.** For a whale trading $358M a day that is under three hours, so big accounts have no closed positions.
- **Hyperliquid's leaderboard rolls a master account and its sub-accounts into one row.** The top row showed $61.4M and $1.5B of daily volume; the address alone holds $2.9M and last traded in April, and its 50 sub-accounts did the trading. That is why the board's week disagreed with profiles by millions.
- **Positions on Hyperliquid's builder dexes (`xyz`, where TSLA and the other stock perps trade) are invisible**, because `clearinghouseState` is only asked about the main dex.
- **The token boards are assembled from about 200 Mobula calls** and found 4 wallets on their first run.
- **Desk's Solana wallet reads get almost nothing**: `solana-rpc.publicnode.com` returns 1 signature for a wallet that has hundreds.
- **"7-day P&L" means two things**: profit taken on tokens, mark-to-market on perps.

Not every gap was a vendor error. MetaMask's "OWP +$55,581.87" on `5PWM…uVec` is an Orca Whirlpool liquidity position NFT (opened with 52,398 USDC, closed for 107,871), not a token trade; Mobula was right to leave it out. And `endowment.ensdao.eth`'s "aweth +$4.87M" is a lending/vault position, which no swap indexer produces. The indexer must classify these, not count them.

## What it is

```
 Hyperliquid S3 (hourly fills + misc events) ─┐
 Solana: Triton Fumarole gRPC (filtered)  ────┤   per-venue ingesters
 EVM: HyperSync (ETH, Base, BNB, Arb, Monad) ─┤   normalize → event_id → fold (ledger)
 Jupiter perps / predictions (as today)  ─────┘   ledger state on local disk (LMDB), snapshots to S3
                                                        │ batch insert ~1 s
                                                        ▼
                                          ClickHouse (one node)
                                          trade_events · cycles · realizations
                                          wallet_hour (MV) · position_marks · wallet_labels
                                                        │
                                          board builder: fast path 5 s, full 60 s
                                                        ▼
                                Upstash Redis: board blobs and profile cache only
                                                        ▼
                     Vercel fra1: view=top-traders | trader-record | trader-position (same JSON)
                                                        ▼
                                                 iOS and web, unchanged
```

**Rules that shape it**

- **The app contract does not change.** The three views keep their JSON; `covers.*` comes to mean "this venue's indexer is caught up". The vendor path stays as the fallback per venue until the indexer reconciles.
- **One accounting fold for every venue**, run in code, in order per (chain, wallet, asset). SQL materialized views can't do average cost and flat-to-flat cycles cleanly.
- **Ingest and ledger share a process per chain.** Chains are never ordered against each other, so no queue is needed between them. Redis is never an event bus (100M events a day would cost about $200 a day in commands).
- **Everything can be rebuilt from the chain.** A single database node without a standby is acceptable: losing it costs rebuild time, not data.

## Accounting

**A position is one cycle, flat to flat.** Its profit is money out minus money in, net of fees.

- **Tokens and bets: average cost on the priced part.** Tokens that arrive without a purchase (airdrops, transfers from strangers) are an unpriced quantity; a sale draws on the priced and unpriced parts in proportion, and the unpriced share is "Excluded from P&L". Over a whole cycle average cost and FIFO give the same profit; they differ only in when partial sales book it.
- **Perps: the venue's own numbers**, `closedPnl − fee + funding`. A flip splits the fill's fee between the position it closes and the one it opens. Funding goes to the cycle open at the time. A liquidation closes the cycle with `closed_by = liquidation`.
- **Predictions:** resolution settles every holder at $1 or $0, so losers' cycles close even though they never redeem.
- **Not trades:** wrapping (WETH = ETH, wSOL = SOL), stablecoins (cash), LP deposits and withdrawals, position NFTs (0 decimals, supply 1, minted by an LP program), vault and lending deposits. LP and vault positions are left to Mobula in v1.
- **Own wallets:** a transfer between linked wallets carries cost basis; without a link the receiving wallet's sale is unpriced. Hyperliquid sub-accounts are linked to their master.
- **Amounts** are raw integers plus decimals; USD values are derived.

**Figures**

| Figure | Definition |
|---|---|
| 7D P&L | realized in the last 168 h + unrealized now − unrealized at the window's start. Unrealized counts toward rank only where the pool holds ≥ $50k and the position is under 10% of it. Wallets outside the marked set rank on realized only. |
| Win rate | wins ÷ judged cycles closed in 30 days. Judged: at least half the sale priced, and spot bought ≥ $10 or perp peak notional ≥ $50. Under 3 judged cycles, the last 50 stand in and `window` says so (as today). |
| Average hold | mean of closed − opened over judged cycles; the median is stored too. |

Worked examples and the fold's pseudocode are in the P&L research report; the fold's tests start from those examples.

**Who is ranked**

- Out: CEXs, market makers, bridges, protocol and vault addresses (Hyperliquid's vault list, HLP's children), contracts other than known smart wallets (Safe, 4337, 7702).
- Out: MEV (sandwich legs, atomic arbitrage, first-block snipes), and median hold under 60 s with over 200 cycles a day.
- Out on perps: over 90% maker fills with |P&L| ÷ volume under 0.05%; volume over 100× account value.
- Floor: 5 judged cycles on 3 separate days in 30 days and $1k bought; perps $100k volume.
- Wash trading: buy and sell within about 25 blocks at near-zero P&L, repeatedly; both sides first funded by the same wallet.
- Clusters: a common funder plus same-slot buys of one token is one trader, ranked once.
- Insiders: a deployer, or a wallet it funded, taking over 80% of a token's week profit is flagged.
- Perps, Predictions and Memecoins keep separate rankings, as now.

## Per venue

**Hyperliquid.**
- Backfill from `s3://hl-mainnet-node-data` (requester pays, Tokyo): `node_trades` (Mar–May 2025), `node_fills` (May–Jul 2025), `node_fills_by_block` (27 Jul 2025 on) and `misc_events_by_block` (funding, deposits, withdrawals, transfers, vaults, liquidations). Run it in Tokyo and write Parquet to Stockholm. The free Hydromancer Reservoir Parquet set can stand in for the older formats.
- Live: poll each new hourly file. Merge the last hour with `userFills` and `clearinghouseState` (every dex) when a profile is opened.
- Spot coins (`@N`) map through `spotMeta`; builder dexes come from `perpDexs` and carry their prefix (`xyz:TSLA`).
- About 14M fills a day, about 1–1.5 GB compressed.
- Later, for live copying of every account: Hydromancer all-fills (about $700 a month) or our own non-validating node (16 vCPU, 128 GB, about 100 GB of logs a day).

**Solana.**
- Live: Triton Fumarole (Yellowstone gRPC, at-least-once, resumes from 4 days), commitment `confirmed`, filtered server-side to swap, aggregator and perps programs: Jupiter v6 and order engine, OKX, DFlow, Titan, Raydium v4/CLMM/CPMM/LaunchLab, Pump.fun, PumpSwap, Meteora DLMM/DAMM/DBC, Whirlpool, Phoenix, OpenBook v2, the prop AMMs (HumidiFi, SolFi, Tessera V, GoonFi, ZeroFi, BisonFi), Jupiter Perps, Drift.
- Decode in a Rust worker on Carbon (MIT) and the Yellowstone client (Apache-2.0), in two layers:
  1. **Net flow, the source of truth:** per transaction and token-account owner, post − pre token balances plus lamports, wSOL merged with SOL, minus the fee, Jito tips and refundable rent. It works on every venue, including prop AMMs that emit no events (60–70% of DEX volume) and venues that don't exist yet.
  2. **Program decoders, for detail and classification:** Jupiter `SwapEvent`/`SwapsEvent`, Pump.fun `TradeEvent`, LP instructions on Whirlpool, CLMM and DLMM (not trades), Phoenix and OpenBook fills (tokens only move at settle), Jupiter Perps and Drift (keepers sign, no token delta).
- Attribute to the token-account owner, never the fee payer (relayers, gasless sends). Order by (slot, tx index, ix index), never `blockTime`. Accept version 1 transactions (51% of a sample).
- Prices: Desk's own SOL/USD series from SOL↔USDC/USDT swaps in deep pools (volume-weighted median), since Pyth's history refused us. A trade is valued on its stable leg, or SOL leg × SOL/USD; otherwise unpriced.
- Backfill: Jetstreamer (Apache-2.0) over Old Faithful (about 315–460 GB per epoch); per wallet on demand, Helius `getTransactionsForAddress`.
- About 45M DEX transactions a day; decoded rows about 1 GB a day compressed.
- Token-2022: use the owner's raw delta (transfer fees, permanent delegate, scaled UI amount); confidential amounts can't be indexed.

**EVM (Ethereum, Base, BNB, Arbitrum, Monad).**
- HyperSync, already paid for, one loop per chain with its own token. Select logs by topic0 with no address filter (Uniswap v2/v3/v4, Solidly/Aerodrome, Pancake v3/Infinity, Curve, Balancer v2/v3, LFJ, Kuru, nad.fun, CoW, UniswapX, Kyber, Odos, `UserOperationEvent`) plus factory creation events for a pool registry, with `JoinAll` for the transaction's transfers, the transaction and the block time.
- Only accept swaps from pools created by a known factory: spoofed Swap events are common on BNB and Monad, and the v3 topic is shared by many forks.
- The trader, in order: a field that names them (CoW `owner`, UniswapX `swapper`, Kuru `rootOwner`, nad.fun `buyer`/`seller`, 4337 `sender`); else net token flow in the transaction excluding pools, routers, vaults and fee collectors; else `tx.from`. Never `tx.from` on a sponsored type-4 transaction. Hops inside one aggregator transaction are one trade.
- Uniswap v4 and Infinity pools with delta-returning hooks use net flow, not the Swap event. 1inch and 0x Settler emit no swap event: net flow.
- Decimals once per token via Multicall3. USD from the anchor leg (USDC, USDT, AUSD, WETH, WBNB, WMON) priced by DefiLlama's historical API; long-tail pairs by a time-bucketed VWAP above a liquidity floor, else unpriced.
- Reorgs: compare `rollback_guard.hash` with the next page's `first_parent_hash`; delete from the fork and refetch. Own finality depth per chain (HyperIndex uses 0 on Arbitrum).
- About 14–15M swap logs a day before bot filtering, BNB about 10M of it; backfill 90 days first.
- The token in `web/.env.local` is the old Free one (15 requests a minute); the indexer needs its own Starter or Pro token.

## Storage and serving

ClickHouse, one node. Tables (full definitions in the P&L research report):

- `trade_events`: one row per leg, `event_id = sha256(chain, tx, index, leg)`, ReplacingMergeTree, ordered by (wallet, chain, asset, ts), partitioned by day, cold parts to S3 after 120 days.
- `cycles`: one row per position, latest version wins.
- `realizations`: every booked profit, CollapsingMergeTree so a reorg is undone with `sign = -1`.
- `wallet_hour`: summed per hour by a materialized view, 40 days.
- `position_marks`: unrealized value, for the marked set only (anyone on a board, viewed in 24 h, or top by realized; about 5–50k wallets), every 10–30 s.
- `wallet_labels`, `ingest_cursor`, `recon_results`.

Ledger state per (chain, wallet, asset) is on local disk with a high-water mark, snapshotted hourly to S3, rebuildable from `trade_events`. Backfill and live run the same fold; backfill writes staging tables up to block B and hands its snapshot to live at B+1.

Serving: the board is rebuilt every 60 s (deltas every 5 s) into one Redis blob per board; profiles keep `lastGood` with a 5–10 s fresh time and miss into three primary-key queries. Target p95 under 300 ms (about 25 ms Frankfurt↔Stockholm). The top-traders CDN time drops from 60 to 5 s.

**Checks:** lag per chain, gap detection against block or slot continuity, unknown-discriminator rates per program, orphan sells per hour. Nightly: 500 Hyperliquid wallets against `portfolio` within 1% or $5, 200 spot wallets against Mobula and Codex for direction and scale, sampled open positions against on-chain balances.

**Volume:** about 60–100M rows a day across venues, about 2 GB a day compressed, under 1 TB a year.

## Cost per month

| Part | Estimate |
|---|---|
| Hyperliquid: S3 reads and an hourly worker | $25–70 |
| EVM: HyperSync Starter (already paid) + overage | $70–90 |
| Solana: Triton stream (4–7 TB at $0.08/GB; the per-transaction size is unmeasured) | $320–560 |
| Solana: Helius Developer (wallet backfill and the paid RPC copyd also needs) | $49 |
| Database and workers: AWS Stockholm r7g.2xlarge + 1.5 TB gp3 + S3, on demand / with a 1-year plan | $600 / $450 |
| **All venues** | **about $1,000–1,350** |

Cheaper paths: a Hetzner dedicated box instead of AWS (about €60–300) brings the total to about $500–1,050; ClickHouse Cloud Basic in Frankfurt is about $315 but capped at 1 TB with one replica. The AWS budget is $20 a month today.

## Build order

1. **Without new spend.** The event schema and the fold with its tests (the worked examples, flips, liquidations, airdrops, own wallets, LP classification); the Hyperliquid S3 reader for all three formats and the hourly poller, run on a laptop into Parquet with DuckDB; reconciliation against `portfolio`. Fix now in the current code: every dex in `clearinghouseState`, sub-accounts mapped to their master, and Solana reads off `publicnode`.
2. **Hyperliquid live.** The database node, the hourly worker, the board builder; `top-traders` and `trader-record` read the index for Hyperliquid with the vendor path as fallback; nightly reconciliation green for a week before it is the only source.
3. **EVM.** HyperSync loops, the pool registry, decoders, pricing; Base and Monad first, then Ethereum, Arbitrum, BNB (filter bots before storing).
4. **Solana.** One-hour Triton trial to measure real bytes per transaction, then the Rust worker, net flow first and decoders second, the SOL/USD series, an Old Faithful backfill of 30 days.
5. **Labels and filters** across venues; predictions and Jupiter perps moved onto the same tables.

## Needs the user

- `aws login --profile desk` (expired), so the Hyperliquid bucket's real sizes and upload delay can be checked.
- A monthly budget and where the database lives (AWS Stockholm, Hetzner, or ClickHouse Cloud).
- A new HyperSync token for the indexer, and Triton and Helius accounts when their steps come.
