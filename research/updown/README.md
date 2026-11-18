# Bitcoin Up or Down: what predicts it, after costs

A backtest of Polymarket's BTC 5- and 15-minute windows (the ones Desk bets on through Jupiter),
run 18 Nov 2026 on every resolved window since the 60-second-average settlement rule:
5,748 windows of 15m (19 Sep to 18 Nov) and 6,000 of 5m (19 Oct to 9 Nov). Rules were tuned on
the first 60% of the time range and judged on the last 40%.

## Findings

- No rule wins often and also makes money after Jupiter's 2% (each way), Polymarket's taker fee
  (0.05 x p x (1-p) a share) and 1c of slippage. Late favourites win 89-99% and lose 1-4 cents a
  dollar. Rules that looked profitable in one half lost in the other.
- The market's own price is the best probability: its Brier score beats a volatility model at
  every time left (15m 0.1545 vs 0.1611; 5m 0.1447 vs 0.1662), and the model adds nothing
  significant on top of it in a logistic regression.
- Break-even win rate when buying at mid p: 53% at 50c, 83% at 80c, 93% at 90c, 98% at 95c;
  at 97c and above a buy can't pay.
- Cashing out early (take-profit, stop-loss or model-based) never beat holding after costs; the
  second fee is what makes it lose.
- The opening price is the trailing 60-second Chainlink average; Up wins exactly when
  `finalPrice >= priceToBeat` in each event's metadata, and each window's final price is the
  next one's price to beat.

## Running it

Data is kept outside the repo (about 19 MB), in `~/.desk-paper/research-data`. Every script
says its arguments in its docstring; run them with `python3 -I`:

    python3 -I fetch_events.py ~/.desk-paper/research-data 15m 60
    python3 -I fetch_prices.py ~/.desk-paper/research-data 15m
    python3 -I fetch_btc.py ~/.desk-paper/research-data/btc_bitstamp_1m.json <from> <to>
    python3 -I calib.py ~/.desk-paper/research-data 15m
    python3 -I strategies.py ~/.desk-paper/research-data 15m 0.6 pm05 0.01
    python3 -I summary.py ~/.desk-paper/research-data

`out/` holds the outputs of the 18 Nov run. The live forward test is `tools/updown-paper.mjs`.
