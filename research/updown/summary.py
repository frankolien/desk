"""Curated results table: fixed, pre-declared rules under several cost models, train and test.

usage: python3 -I summary.py <datadir>
"""
import math, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import lib  # noqa
from lib import NOISE_USD, Phi, build_panel, buy_return, summarize  # noqa

d = sys.argv[1]
COSTS = [("gross(mid,no fee)", "none", 0.0), ("pm05+2%+1c", "pm05", 0.01), ("pm07+2%+1c", "pm07", 0.01)]


def pmodel(w, r, L=60, k=1.0):
    s = w["sig"][L] * k
    var = s * s * max(r["tau"] - 2 / 3, 0) + (NOISE_USD / r["S"]) ** 2
    return Phi(r["ret"] / math.sqrt(var))


def rules(nmin):
    def fav(m, lo, hi):
        def f(w, fee, slip):
            r = w["rows"][m]
            if r is None:
                return None
            for up, q in ((True, r["q"]), (False, 1 - r["q"])):
                if lo <= q < hi:
                    return (w["T"], buy_return(q, (w["Y"] == 1) == up, fee, slip), (w["Y"] == 1) == up)
        return f

    def edge(ms, h, L=60):
        def f(w, fee, slip):
            for m in ms:
                r = w["rows"][m]
                if r is None:
                    continue
                P = pmodel(w, r, L)
                be = lambda q: min(q + slip, .999) * (1 + fee(min(q + slip, .999)))  # noqa
                eu, ed = P - be(r["q"]), (1 - P) - be(1 - r["q"])
                if max(eu, ed) > h:
                    up = eu >= ed
                    q = r["q"] if up else 1 - r["q"]
                    return (w["T"], buy_return(q, (w["Y"] == 1) == up, fee, slip), (w["Y"] == 1) == up)
        return f

    def mom(m, kz, rev):
        def f(w, fee, slip):
            r = w["rows"][m]
            if r is None:
                return None
            z = r["ret"] / (w["sig"][60] * math.sqrt(max(m, 1)))
            if abs(z) <= kz:
                return None
            up = (z > 0) != rev
            q = r["q"] if up else 1 - r["q"]
            return (w["T"], buy_return(q, (w["Y"] == 1) == up, fee, slip), (w["Y"] == 1) == up)
        return f

    def opn(kz, rev):
        def f(w, fee, slip):
            r = w["rows"][0]
            if r is None or w["prev_ret"] is None:
                return None
            z = w["prev_ret"] / (w["sig"][60] * math.sqrt(nmin))
            if abs(z) <= kz:
                return None
            up = (z > 0) != rev
            q = r["q"] if up else 1 - r["q"]
            return (w["T"], buy_return(q, (w["Y"] == 1) == up, fee, slip), (w["Y"] == 1) == up)
        return f

    L1 = nmin - 1
    return [
        (f"late fav >=0.90, 1 min left", fav(L1, 0.90, 1.01)),
        (f"late fav 0.90-0.97, 1 min left", fav(L1, 0.90, 0.97)),
        (f"late fav 0.80-0.95, 2 min left", fav(nmin - 2, 0.80, 0.95)),
        (f"late fav 0.95-0.98, 4 min left" if nmin == 15 else "late fav 0.95-0.98, 3 min left", fav(nmin - 4 if nmin == 15 else 2, 0.95, 0.98)),
        (f"late fav 0.60-0.80, 3 min left", fav(nmin - 3, 0.60, 0.80)),
        (f"model edge >0.05 any minute (vol60)", edge(range(1, nmin), 0.05)),
        (f"model edge >0.10 any minute (vol60)", edge(range(1, nmin), 0.10)),
        (f"model edge >0.05 at mid-window", edge([nmin // 2], 0.05)),
        (f"momentum z>1 at mid-window", mom(nmin // 2, 1.0, False)),
        (f"reversion z>1 at mid-window", mom(nmin // 2, 1.0, True)),
        (f"open: follow prev window (z>1)", opn(1.0, False)),
        (f"open: fade prev window (z>1)", opn(1.0, True)),
    ]


for kind in ("15m", "5m"):
    wins = build_panel(d, kind)
    nmin = wins[0]["dur"] // 60
    cut = wins[int(len(wins) * 0.6)]["T"]
    print(f"\n==== {kind}: {len(wins)} windows, train = first 60% by time, test = last 40% ====")
    for name, f in rules(nmin):
        line = f"{name:38s}"
        for cname, fee, slip in COSTS:
            fe = lib.FEES[fee]
            tr = summarize([b for w in wins if w["T"] < cut for b in [f(w, fe, slip)] if b], n_boot=500)
            te = summarize([b for w in wins if w["T"] >= cut for b in [f(w, fe, slip)] if b], n_boot=1000)
            if cname.startswith("gross"):
                line += f" | n {tr['n']}/{te['n']} win {te['win']:.3f} gross EV tr {tr['ev']:+.3f} te {te['ev']:+.3f}"
            else:
                line += f" | {cname}: tr {tr['ev']:+.3f} te {te['ev']:+.3f} [{te['lo']:+.3f},{te['hi']:+.3f}] pnl {te['pnl']:+.0f} dd {te['mdd']:.0f}"
        print(line)

print("\nBreak-even win probability when buying at mid p (1c slippage):")
for p in (0.3, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95, 0.97):
    q = p + 0.01
    print(f"  p={p:.2f}: pm05 {q * (1 + lib.FEES['pm05'](q)):.3f}  pm07 {q * (1 + lib.FEES['pm07'](q)):.3f}  obs {q * (1 + lib.FEES['obs'](q)):.3f}")
