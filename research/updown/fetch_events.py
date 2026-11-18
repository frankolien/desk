"""Fetch resolved BTC Up/Down events from Polymarket Gamma by deterministic slug.

usage: python3 -I fetch_events.py <outdir> <kind 5m|15m> <days back>
Writes <outdir>/events_<kind>.jsonl (one compact record per event; appends, skips known slugs).
"""
import gzip, json, os, sys, time, urllib.request

outdir, kind, days = sys.argv[1], sys.argv[2], float(sys.argv[3])
step = 300 if kind == "5m" else 900
path = os.path.join(outdir, f"events_{kind}.jsonl")
seen = set()
if os.path.exists(path):
    for line in open(path):
        seen.add(json.loads(line)["slug"])

now = int(time.time())
last = (now // step) * step - 2 * step  # windows that have ended
first = last - int(days * 86400)
starts = [s for s in range(first, last + 1, step) if f"btc-updown-{kind}-{s}" not in seen]


def get(url):
    for attempt in range(5):
        try:
            req = urllib.request.Request(url, headers={"Accept-Encoding": "gzip", "User-Agent": "research-script"})
            with urllib.request.urlopen(req, timeout=60) as r:
                data = r.read()
                if r.headers.get("Content-Encoding") == "gzip":
                    data = gzip.decompress(data)
                return json.loads(data)
        except Exception as e:  # noqa
            print("retry", attempt, e, file=sys.stderr)
            time.sleep(2 + attempt * 3)
    return None


out = open(path, "a")
n = 0
for i in range(0, len(starts), 50):
    chunk = starts[i:i + 50]
    q = "&".join(f"slug=btc-updown-{kind}-{s}" for s in chunk)
    d = get(f"https://gamma-api.polymarket.com/events?limit=100&{q}")
    if not isinstance(d, list):
        print("bad", d, file=sys.stderr)
        continue
    for e in d:
        try:
            m = e["markets"][0]
            meta = e.get("eventMetadata") or {}
            rec = {
                "slug": e["slug"], "kind": kind, "start": int(e["slug"].rsplit("-", 1)[1]),
                "config": m.get("cryptoMarketConfigId"), "closed": m.get("closed"),
                "outcomes": json.loads(m["outcomes"]), "outcomePrices": json.loads(m["outcomePrices"]),
                "tokens": json.loads(m["clobTokenIds"]), "conditionId": m.get("conditionId"),
                "priceToBeat": meta.get("priceToBeat"), "finalPrice": meta.get("finalPrice"),
                "volume": float(m.get("volume") or 0), "umaStatus": m.get("umaResolutionStatus"),
                "fee": m.get("feeSchedule"),
            }
        except Exception as ex:  # noqa
            print("skip", e.get("slug"), ex, file=sys.stderr)
            continue
        out.write(json.dumps(rec) + "\n")
        n += 1
    out.flush()
    time.sleep(0.4)
print("wrote", n, "events to", path)
