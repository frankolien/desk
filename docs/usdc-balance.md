# One dollar balance, held as USDC on Solana

Decided 1 Dec 2026, for about 30 days: Desk runs on USDC. The app shows dollars ("$124.50", "your balance", "Add money"), never "AUSD" or "Agora". The AUSD code stays, switched off or bypassed, so it can come back. Six real users hold AUSD on Monad; nothing of theirs moves without them, and it all stays in view.

## Where money sits today (audit, 1 Dec)

| Flow | Path | Lands as |
|---|---|---|
| Deposit, EVM chains | Relay deposit address (`_deposit.mjs`, family `evm`) | AUSD on Monad, plus ~$0.10 of MON |
| Deposit, Solana USDC | the account's own Solana address (AddFundsSheet "USDC") | USDC on Solana |
| Deposit, Solana SOL/USDT | Relay deposit address (family `solana`) | AUSD on Monad |
| Deposit, Monad | the wallet address | AUSD (or USDC, converted in a tap) on Monad |
| Bank transfer (naira) | PAJ (`_bank.mjs`) | USDC on Solana |
| Card / Apple Pay | not live | — |
| Bets, Jupiter Perps, cover, Solana tokens, Phoenix | spend Solana USDC first; the shortfall comes from Monad AUSD via Relay (`PredictionsAccount.fund`, `AppModel.coverFromTrading`) | proceeds and closes stay as USDC on Solana (since 20 Nov) |
| Perpl perps, Monad tokens, spot copy | Monad AUSD and Perpl collateral | AUSD on Monad |
| Solana copy wallet | USDC from the Solana side (`sol-funding`) | USDC in the copy wallet |
| Send / withdraw | DeskSend + Relay from Monad AUSD (`_send.mjs`, `SendSheet`) | anywhere |
| Gas | Monad: MON top-ups and sponsorship; Solana: Desk sponsors account set-up, the user's balance swaps $1.50 to SOL when low (`bet-fuel`) | — |

The balance on Home (`PositionContext.worth`) already adds Monad AUSD, Perpl collateral, open positions, Solana USDC and winnings, Jupiter perp positions and Solana tokens. Phoenix money (its idle deposit and positions) was not counted.

"AUSD" appears in about 60 Swift files (most of them user-facing strings) and 15 web files; "Agora" in three user-facing places (the testnet faucet and an activity row).

## Design

1. **Words.** Every user-facing amount is dollars: `$12.40`, "your balance", "dollars" as a noun. "USDC" only where someone picks what to send on a deposit or withdraw screen. Testnet faucet rows say "test dollars". Internal names (`walletAUSD`, `AUSDSwap`, API fields) stay.
2. **New money lands on Solana as USDC.**
   - EVM deposit addresses are made with destination USDC on Solana, to the account's own Solana address (`?to=`). Verified with Relay on 1 Dec: $10 of USDC on Base arrives as 9.974 USDC on Solana; 0.01 ETH on Ethereum as 16.60 USDC.
   - Solana: USDC goes to the account's own address as before. SOL goes through a Relay address that swaps to USDC on Solana; Relay only makes same-chain deposit addresses with its API key, so where that fails the old Monad-landing address is used and the money still counts.
   - The app needs the Solana address first (one Face ID, nothing signed), as the bank flow already does.
   - Monad deposits stay as they are (they are on Monad).
3. **Spending** was already Solana-first for every Solana venue (Phoenix included); only a shortfall comes from Monad. Unchanged.
4. **Sending** gains a source: the Solana balance. To a Solana address it is a plain USDC transfer; to an EVM chain, Relay from USDC on Solana. The wallet (Monad) and trading (Perpl) sources stay for the money that is there. The phone checks every transaction before it signs (programs, and that only the chosen recipient is paid).
5. **The balance** adds Phoenix's idle deposit and open positions.
6. **Existing AUSD**: no forced move. It shows in the balance, spends as the shortfall for Solana trades, and can be sent as before.

Monad stays for Perpl, Monad tokens and spot copy, which are built on it.
