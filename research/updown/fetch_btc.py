"""Fetch Bitstamp BTC/USD 1-minute OHLC.

usage: python3 -I fetch_btc.py <outfile> <from unix> <to unix>
Writes json {ts: [o,h,l,c,v]} keyed by candle open time.
"""
import json, os, sys, time, urllib.request

out, t0, t1 = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
data = {}
if os.path.exists(out):
    data = json.load(open(out))
t = t0
while t < t1:
    url = f"https://www.bitstamp.net/api/v2/ohlc/btcusd/?step=60&limit=1000&start={t}"
    for attempt in range(5):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "research-script"}), timeout=60) as r:
                d = json.loads(r.read())
            break
        except Exception as e:  # noqa
            print("retry", e, file=sys.stderr)
            time.sleep(3 + attempt * 3)
    rows = d["data"]["ohlc"]
    if not rows:
        t += 60000
        continue
    for row in rows:
        data[row["timestamp"]] = [float(row["open"]), float(row["high"]), float(row["low"]), float(row["close"]), float(row["volume"])]
    t = int(rows[-1]["timestamp"]) + 60
    time.sleep(0.4)
json.dump(data, open(out, "w"))
print("candles", len(data))
