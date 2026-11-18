"""Structural checks: does the market lag BTC? Is the open mispriced? Up/Down base rates.

usage: python3 -I lag.py <datadir> <kind>
"""
import math, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lib import NOISE_USD, Phi, Vol, load  # noqa

d, kind = sys.argv[1], sys.argv[2]
dur, btc, evs, px = load(d, kind)
vol = Vol(btc)


def ols(xs, ys):
    n = len(xs)
    mx, my = sum(xs) / n, sum(ys) / n
    sxx = sum((x - mx) ** 2 for x in xs)
    sxy = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
    b = sxy / sxx
    a = my - b * mx
    res = [y - a - b * x for x, y in zip(xs, ys)]
    s2 = sum(r * r for r in res) / (n - 2)
    return a, b, math.sqrt(s2 / sxx)


def pm(S, K, sig, tau):
    var = sig * sig * max(tau - 2 / 3, 0) + (NOISE_USD / S) ** 2
    return Phi(math.log(S / (K - 1.4)) / math.sqrt(var))


# (1) next-minute drift of the market toward the model.
# At minute boundary D: q0 = first market point in [D, D+60) (tradable after signal), q1 = next point (~60s later).
# x = P(D) - q0 ; y = q1 - q0. Slope > 0 means market keeps drifting toward model after we could trade.
xs, ys, xs2, ys2 = [], [], [], []
open_dev = []
for slug, e in evs.items():
    h = px.get(slug)
    if not h:
        continue
    T, K = e["start"], e["priceToBeat"]
    Y = 1 if e["outcomePrices"][0] == "1" else 0
    sig = vol.sigma(T, 240)
    if not sig:
        continue
    inwin = [(t, p) for t, p in h if T <= t < T + dur]
    for m in range(1, dur // 60 - 1):
        D = T + 60 * m
        S = vol.close_at(D)
        after = [(t, p) for t, p in inwin if t >= D]
        before = [(t, p) for t, p in inwin if D - 60 <= t < D]
        if S is None or len(after) < 2 or after[0][0] >= D + 60:
            continue
        P = pm(S, K, sig, (T + dur - D) / 60)
        q0, q1 = after[0][1], after[1][1]
        if 0.05 < q0 < 0.95:
            xs.append(P - q0)
            ys.append(q1 - q0)
        if before and 0.05 < before[-1][1] < 0.95:
            xs2.append(P - before[-1][1])
            ys2.append(q0 - before[-1][1])
    first = [p for t, p in inwin if t < T + 60]
    if first:
        open_dev.append((first[0], Y, e["start"]))

a, b, se = ols(xs, ys)
print(f"[lag] next-point drift (q1-q0) on (model_D - q0), mid-range prices: n={len(xs)} slope={b:+.4f} (se {se:.4f}) const={a:+.4f}")
a, b, se = ols(xs2, ys2)
print(f"[lag] catch-up (q0 - q_before_D) on (model_D - q_before_D): n={len(xs2)} slope={b:+.4f} (se {se:.4f})  <- market moving toward a BTC move it had not yet priced")
# bucketed
buck = {}
for x, y in zip(xs, ys):
    k = max(-3, min(3, int(round(x / 0.05))))
    buck.setdefault(k, []).append(y)
print("  model-q0 bucket (x0.05) -> mean next drift, n")
for k in sorted(buck):
    v = buck[k]
    print(f"    {k * 0.05:+.2f}: {sum(v) / len(v):+.4f}  n={len(v)}")

# (2) the open
import statistics as st  # noqa
print(f"\n[open] first market point within 60s of start: n={len(open_dev)} mean={st.mean(p for p, _, _ in open_dev):.4f} sd={st.pstdev(p for p, _, _ in open_dev):.4f}")
for lo, hi in [(0, .45), (.45, .49), (.49, .51), (.51, .55), (.55, 1.01)]:
    sel = [y for p, y, _ in open_dev if lo <= p < hi]
    if sel:
        print(f"  open price in [{lo:.2f},{hi:.2f}): n={len(sel)} Up rate={sum(sel) / len(sel):.3f}")
ups = [y for _, y, _ in open_dev]
print(f"  base Up rate {sum(ups) / len(ups):.4f} (n={len(ups)}); a ties-go-Up rule would show up here")

# (3) streaks: P(Up | previous window Up)
seq = sorted((e["start"], 1 if e["outcomePrices"][0] == "1" else 0) for e in evs.values())
pairs = [(a[1], b[1]) for a, b in zip(seq, seq[1:]) if b[0] - a[0] == dur]
for prev in (0, 1):
    sel = [b for a, b in pairs if a == prev]
    print(f"[streak] P(Up | prev {'Up' if prev else 'Down'}) = {sum(sel) / len(sel):.4f}  n={len(sel)}")
