"""How well Hyperliquid stands in for Chainlink once its gap is taken off.

For each resolved window: the gap is Hyperliquid's average over the minute before the window
(from its 1m candle) less Polymarket's price to beat; the call is Hyperliquid's last minute less
that gap, against the price to beat. Prints how often it names the real winner, by how far
the round ended from its line.

    python3 -I fallback_check.py ~/.desk-paper/research-data/events_5m.jsonl 5m 600
"""
import json, sys, urllib.request, statistics
path, kind, n = sys.argv[1], sys.argv[2], int(sys.argv[3])
secs = 300 if kind == "5m" else 900
rows = [json.loads(l) for l in open(path)]
rows = [r for r in rows if r.get("priceToBeat") and r.get("finalPrice")][-n:]
t0, t1 = rows[0]["start"] - 600, rows[-1]["start"] + secs + 120
candles = {}
cur = t0
while cur < t1:
    end = min(t1, cur + 4000 * 60)
    body = json.dumps({"type": "candleSnapshot", "req": {"coin": "BTC", "interval": "1m", "startTime": cur * 1000, "endTime": end * 1000}}).encode()
    req = urllib.request.Request("https://api.hyperliquid.xyz/info", body, {"content-type": "application/json"})
    for c in json.load(urllib.request.urlopen(req, timeout=30)):
        candles[c["t"] // 1000] = (float(c["o"]) + float(c["c"])) / 2
    cur = end
def twap_before(t): return candles.get(t - 60)
ok_raw = ok_fix = total = 0; errs = []; close = []
for r in rows:
    s = r["start"]; e = s + secs
    hb, he = twap_before(s), twap_before(e)
    if hb is None or he is None: continue
    bias = hb - r["priceToBeat"]
    pred = he - bias
    actual_up = r["finalPrice"] >= r["priceToBeat"]
    total += 1
    ok_raw += ((he >= r["priceToBeat"]) == actual_up)
    ok_fix += ((pred >= r["priceToBeat"]) == actual_up)
    errs.append(abs(pred - r["finalPrice"]))
    close.append((abs(r["finalPrice"] - r["priceToBeat"]), (pred >= r["priceToBeat"]) == actual_up))
print(kind, "windows", total)
print(" raw HL calls the result", round(ok_raw / total * 100, 1), "%")
print(" bias-corrected calls it", round(ok_fix / total * 100, 1), "%")
errs.sort(); print(" final price error $ median", round(errs[len(errs)//2], 2), "p90", round(errs[int(len(errs)*0.9)], 2))
for lo, hi in [(0, 10), (10, 25), (25, 50), (50, 1e9)]:
    b = [ok for d, ok in close if lo <= d < hi]
    if b: print(f"  move ${lo}-{hi}: n={len(b)} correct {sum(b)/len(b)*100:.1f}%")
