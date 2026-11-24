# Solana hackathon · Description

Plain text for the form's description field (Solana Foundation, Perps & Prediction Markets,
deadline 5 Dec 2026, 21:00 UTC). Paste what is under the line. Keep it in step with
`technical-video.md`; every figure here was measured on mainnet and is dated there.

---

Desk is an iPhone app, with the same account in a browser, where one Face ID trades perps and prediction markets on Solana from a single dollar balance. Perps run on Jupiter Perps. Bets run on Jupiter's prediction markets. Everything is on mainnet with real money.

THE IDEA: LIQUIDATION COVER

A leveraged trade is lost the moment the price touches its liquidation level. A prediction market that pays the moment the price touches a level is the other side of that. Jupiter lists exactly these: "What price will Bitcoin hit this week?", one Yes/No market per price, settled the instant a one-minute candle reaches it.

Desk puts the two together. Turn on Cover when you open a perp and Desk finds the listed price that sits just inside your liquidation price, works out how many shares pay your stake back, and buys them right after the trade, in the same Face ID. The ticket says it in one sentence: "Costs $5.92. Pays $20.02 if BTC touches $56,000 by Monday, just before this trade is liquidated. If it never gets there, the $5.92 is spent."

It is cover you pay for, not a guarantee, and Desk says what it costs before you sign. Two details keep it honest. The level is chosen 0.3% inside the liquidation price, because the market settles on one exchange's price and Jupiter liquidates on its own oracle. And the liquidation price used is the one the trade will have when the cover ends, because borrow fees move it toward the entry every hour. Cover that costs more than half of what it pays is not sold at all; the ticket says the price is too close and suggests lower leverage. It works for Bitcoin, Ethereum and Solana, long or short, for a day, a week or a month.

It also shows a new trader something no warning label does: the price of the risk they are taking. Covering a 5x long costs a few percent of the stake. Covering a 10x long costs a quarter of it.

WHAT ELSE IS IN THE APP

- Perps on Jupiter: Bitcoin, Ethereum and Solana, up to 50x, with the pool's long and short sides, borrow rates and the week's top traders on each market.
- A prediction board read from Jupiter, so nothing listed is unbuyable: sports with live scores, spreads and totals you drag along a ruler, crypto, politics and more.
- Up or Down: five and fifteen minute rounds on Bitcoin, Ethereum, Solana and XRP, drawn against the exact price the round settles on. The bet is built while the ticket is open, so the hold only signs and sends.
- Top traders by what they trade: perps, predictions (narrowed to Up or Down, sports, crypto or politics) and memecoins. A prediction trader is listed only with a profit and at least ten bets, because the raw ranking is led by one-bet wonders.
- Wallet profiles with a trader's perp record, their betting record and latest bets, and alerts when they trade.
- The same account at trydesk.trade/app: one window with markets, chart, ticket and positions, signed in with the same passkey.

ONE BALANCE, NO SEED PHRASE, NO GAS TO BUY

The person holds one balance in AUSD, Agora's dollar. When a trade on Solana needs money, Desk moves exactly what it needs across as USDC under the same Face ID, and brings it back the same way. Network fees are handled for them: the first are covered, and after that a dollar and a half of their own balance is swapped into SOL when it runs low.

A passkey is the only credential. Its output derives the Solana key on the device, for one action at a time; it is never stored and never leaves the phone or the tab. No server can trade for anyone: Desk's API hands back a transaction to sign and sends the signed one on, and holds no key. Before anything is signed, the app and the server each check that the transaction is addressed to the person's own account and calls only the programs that kind of trade uses.

WHERE IT STANDS

Live on mainnet: perps, bets, Up or Down, cover, the board, top traders, and money in and out. An iPhone build is on TestFlight and the web app is at trydesk.trade/app. The server has 612 automated tests. Jupiter Perps and Jupiter's prediction API do the trading; Desk adds no market of its own.

LINKS

- Web app: https://trydesk.trade/app
- Repository: [link]
- Pitch video: [link]
- Technical video: [link]
