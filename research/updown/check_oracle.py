"""Compare Chainlink TWAP-60 boundary prices (priceToBeat/finalPrice) with Bitstamp 1m proxies.

usage: python3 -I check_oracle.py <datadir>
"""
import json, os, sys, statistics as st

d = sys.argv[1]
btc = {int(k): v for k, v in json.load(open(os.path.join(d, "btc_bitstamp_1m.json"))).items()}
evs = [json.loads(l) for l in open(os.path.join(d, "events_15m.jsonl"))]
evs = [e for e in evs if e.get("finalPrice") and e.get("priceToBeat")]
print("events with both prices", len(evs), "configs", {e["config"] for e in evs})

# outcome consistency
bad = 0
for e in evs:
    up = e["finalPrice"] >= e["priceToBeat"]
    won = e["outcomePrices"][0] in ("1", 1)
    bad += up != won
print("outcome vs finalPrice>=priceToBeat mismatches", bad)
print("Up rate", sum(e["outcomePrices"][0] == "1" for e in evs) / len(evs))

proxies = {
    "close of candle ending at T": lambda T: btc[T - 60][3],
    "mean(o,c) of candle ending at T": lambda T: (btc[T - 60][0] + btc[T - 60][3]) / 2,
    "mean(o,h,l,c) candle ending at T": lambda T: sum(btc[T - 60][:4]) / 4,
    "open of candle starting at T": lambda T: btc[T][0],
    "close of candle starting at T": lambda T: btc[T][3],
}
for name, f in proxies.items():
    diffs = []
    for e in evs:
        try:
            diffs.append(f(e["start"]) - e["priceToBeat"])
        except KeyError:
            pass
    ad = [abs(x) for x in diffs]
    print(f"{name:36s} n={len(diffs)} mean={st.mean(diffs):+.2f} median|d|={st.median(ad):.2f} p90|d|={sorted(ad)[int(.9*len(ad))]:.2f}")

# outcome agreement using best proxy at start and end
for name, f in proxies.items():
    agree = n = 0
    for e in evs:
        try:
            a, b = f(e["start"]), f(e["start"] + 900)
        except KeyError:
            continue
        n += 1
        agree += (b >= a) == (e["outcomePrices"][0] == "1")
    print(f"outcome agreement {name:36s} {agree}/{n} = {agree / n:.4f}")
