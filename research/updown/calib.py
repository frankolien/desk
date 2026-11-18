"""Calibration of the Phi model and of the market price; information test (logit regression).

usage: python3 -I calib.py <datadir> <kind>
"""
import math, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lib import LOOKBACKS, build_panel  # noqa

d, kind = sys.argv[1], sys.argv[2]
wins = build_panel(d, kind)
print(f"{kind}: windows with market data = {len(wins)}")
if wins:
    import datetime as dt
    print("range", dt.datetime.utcfromtimestamp(wins[0]["T"]), "->", dt.datetime.utcfromtimestamp(wins[-1]["T"]))
    print("Up rate", sum(w["Y"] for w in wins) / len(wins))


def clip(p):
    return min(max(p, 1e-4), 1 - 1e-4)


def scores(pairs):
    n = len(pairs)
    brier = sum((p - y) ** 2 for p, y in pairs) / n
    ll = -sum(y * math.log(clip(p)) + (1 - y) * math.log(1 - clip(p)) for p, y in pairs) / n
    return brier, ll


def reliability(pairs, edges=(0, .05, .15, .25, .35, .45, .55, .65, .75, .85, .95, 1.0001)):
    out = []
    for a, b in zip(edges, edges[1:]):
        sel = [(p, y) for p, y in pairs if a <= p < b]
        if sel:
            out.append((a, b, len(sel), sum(p for p, _ in sel) / len(sel), sum(y for _, y in sel) / len(sel)))
    return out


nmin = wins[0]["dur"] // 60
groups = {"all": range(0, nmin)}
if nmin == 15:
    groups.update({"m0-4 (tau 15-11)": range(0, 5), "m5-9 (tau 10-6)": range(5, 10), "m10-12 (tau 5-3)": range(10, 13), "m13-14 (tau 2-1)": range(13, 15)})
else:
    groups.update({f"m{m} (tau {nmin - m})": [m] for m in range(nmin)})

for gname, ms in groups.items():
    print(f"\n=== {gname} ===")
    mk, md = [], {L: [] for L in LOOKBACKS}
    for w in wins:
        for m in ms:
            r = w["rows"][m] if m < len(w["rows"]) else None
            if r is None:
                continue
            mk.append((r["q"], w["Y"]))
            for L in LOOKBACKS:
                md[L].append((r["P"][L], w["Y"]))
    b, l = scores(mk)
    print(f"market          n={len(mk)} brier={b:.4f} logloss={l:.4f}")
    for L in LOOKBACKS:
        b, l = scores(md[L])
        print(f"model vol{L:5d}m n={len(md[L])} brier={b:.4f} logloss={l:.4f}")

# reliability tables over all decision minutes >= 1
for name, getp in [("market", lambda r: r["q"]), ("model vol60", lambda r: r["P"][60]), ("model vol240", lambda r: r["P"][240])]:
    pairs = [(getp(r), w["Y"]) for w in wins for r in w["rows"][1:] if r]
    print(f"\nreliability {name} (decision minutes >=1, n={len(pairs)})")
    print("  bin          n     mean_pred  observed")
    for a, b, n, mp, ob in reliability(pairs):
        print(f"  [{a:.2f},{min(b,1):.2f})  {n:6d}  {mp:.3f}     {ob:.3f}")


# logistic regression: Y ~ a + b*logit(q) + c*logit(P)   (Newton-Raphson, stdlib)
def logit(p):
    p = clip(p)
    return math.log(p / (1 - p))


def fit(X, Y, iters=30):
    k = len(X[0])
    w = [0.0] * k
    for _ in range(iters):
        g = [0.0] * k
        H = [[0.0] * k for _ in range(k)]
        for x, y in zip(X, Y):
            z = sum(wi * xi for wi, xi in zip(w, x))
            p = 1 / (1 + math.exp(-max(min(z, 30), -30)))
            for i in range(k):
                g[i] += (y - p) * x[i]
                for j in range(k):
                    H[i][j] += p * (1 - p) * x[i] * x[j]
        # solve H dw = g (gaussian elimination)
        A = [row[:] + [gi] for row, gi in zip(H, g)]
        for i in range(k):
            piv = max(range(i, k), key=lambda r: abs(A[r][i]))
            A[i], A[piv] = A[piv], A[i]
            for r in range(k):
                if r != i:
                    f = A[r][i] / A[i][i]
                    for c in range(i, k + 1):
                        A[r][c] -= f * A[i][c]
        dw = [A[i][k] / A[i][i] for i in range(k)]
        w = [wi + di for wi, di in zip(w, dw)]
    # standard errors from inverse Hessian diagonal
    inv = [[float(i == j) for j in range(k)] for i in range(k)]
    A = [row[:] for row in H]
    for i in range(k):
        piv = A[i][i]
        for c in range(k):
            A[i][c] /= piv
            inv[i][c] /= piv
        for r in range(k):
            if r != i:
                f = A[r][i]
                for c in range(k):
                    A[r][c] -= f * A[i][c]
                    inv[r][c] -= f * inv[i][c]
    se = [math.sqrt(max(inv[i][i], 0)) for i in range(k)]
    return w, se


print("\nLogit regression Y ~ 1 + logit(market) + logit(model vol60), per decision-minute group, one row per window")
for gname, ms in groups.items():
    if gname == "all":
        continue
    m = list(ms)[len(list(ms)) // 2]
    X, Y = [], []
    for w in wins:
        r = w["rows"][m] if m < len(w["rows"]) else None
        if r is None:
            continue
        X.append([1.0, logit(r["q"]), logit(r["P"][60])])
        Y.append(w["Y"])
    if len(X) < 100:
        continue
    coef, se = fit(X, Y)
    print(f"  minute {m:2d} n={len(X)}  const={coef[0]:+.3f}({se[0]:.3f})  market={coef[1]:+.3f}({se[1]:.3f})  model={coef[2]:+.3f}({se[2]:.3f})")
