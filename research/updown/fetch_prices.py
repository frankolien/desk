"""Fetch CLOB minute price history for the Up token of every event.

usage: python3 -I fetch_prices.py <datadir> <kind> [workers]
Reads events_<kind>.jsonl, writes prices_<kind>.jsonl {slug, h:[[t,p],...]} (resumable).
"""
import json, os, sys, threading, time, urllib.request
from concurrent.futures import ThreadPoolExecutor

d, kind = sys.argv[1], sys.argv[2]
workers = int(sys.argv[3]) if len(sys.argv) > 3 else 4
dur = 300 if kind == "5m" else 900
evs = {}
for line in open(os.path.join(d, f"events_{kind}.jsonl")):
    e = json.loads(line)
    if e.get("finalPrice") is not None:
        evs[e["slug"]] = e
path = os.path.join(d, f"prices_{kind}.jsonl")
done = set()
if os.path.exists(path):
    for line in open(path):
        done.add(json.loads(line)["slug"])
todo = [e for s, e in sorted(evs.items()) if s not in done]
print("todo", len(todo), flush=True)
lock = threading.Lock()
out = open(path, "a")
count = [0]


def fetch(e):
    tok = e["tokens"][0]
    url = (f"https://clob.polymarket.com/prices-history?market={tok}"
           f"&startTs={e['start'] - 300}&endTs={e['start'] + dur + 120}&fidelity=1")
    for attempt in range(6):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "research-script"}), timeout=30) as r:
                h = json.loads(r.read()).get("history", [])
            break
        except Exception as ex:  # noqa
            time.sleep(2 + 3 * attempt)
    else:
        return
    rec = {"slug": e["slug"], "h": [[x["t"], x["p"]] for x in h]}
    with lock:
        out.write(json.dumps(rec) + "\n")
        count[0] += 1
        if count[0] % 500 == 0:
            out.flush()
            print(count[0], flush=True)
    time.sleep(0.15)


with ThreadPoolExecutor(workers) as ex:
    list(ex.map(fetch, todo))
out.close()
print("done", count[0])
