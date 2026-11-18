"""Backtest betting and cash-out rules with a chronological train/test split.

usage: python3 -I strategies.py <datadir> <kind> [train_frac=0.6] [fee=pm05|pm07|obs|flat] [slip=0.01]
  pm05/pm07: Jupiter 2% of trade value + Polymarket taker shares*rate*p*(1-p), on buys and sells.
Selection of parameters happens on the train part only; test numbers are out-of-sample.
"""
import math, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import lib  # noqa
from lib import LOOKBACKS, NOISE_USD, Phi, build_panel, buy_return, sell_value, summarize, fmt  # noqa

d, kind = sys.argv[1], sys.argv[2]
train_frac = float(sys.argv[3]) if len(sys.argv) > 3 else 0.6
FEE_NAME = sys.argv[4] if len(sys.argv) > 4 else "pm05"
lib.FEE = lib.FEES[FEE_NAME]
if len(sys.argv) > 5:
    lib.SLIP = float(sys.argv[5])
FEE, SLIP = lib.FEE, lib.SLIP

wins = build_panel(d, kind)
nmin = wins[0]["dur"] // 60
cut = wins[int(len(wins) * train_frac)]["T"]
train = [w for w in wins if w["T"] < cut]
test = [w for w in wins if w["T"] >= cut]
import datetime as dt  # noqa
print(f"{kind}: {len(wins)} windows; train {len(train)} (to {dt.datetime.fromtimestamp(cut, dt.timezone.utc):%Y-%m-%d %H:%M}), test {len(test)}; fee={FEE_NAME} slip={lib.SLIP}")


def pmodel(w, r, L, k=1.0):
    s = w["sig"][L] * k
    var = s * s * max(r["tau"] - 2 / 3, 0) + (NOISE_USD / r["S"]) ** 2
    return Phi(r["ret"] / math.sqrt(var))


def be(q):
    """Break-even probability for buying at mid q."""
    qq = min(q + SLIP, 0.999)
    return qq * (1 + FEE(qq))


def bet(w, r, side_up):
    q = r["q"] if side_up else 1 - r["q"]
    win = (w["Y"] == 1) == side_up
    return (w["T"], buy_return(q, win, FEE, SLIP), win)


# ---------------------------------------------------------------- strategies
def s_edge(ws, L, k, h, mins):
    """First minute in mins where model edge over break-even exceeds h; bet that side."""
    out = []
    for w in ws:
        for m in mins:
            r = w["rows"][m] if m < len(w["rows"]) else None
            if r is None:
                continue
            P = pmodel(w, r, L, k)
            eu, ed = P - be(r["q"]), (1 - P) - be(1 - r["q"])
            if max(eu, ed) > h:
                out.append(bet(w, r, eu >= ed))
                break
    return out


def s_fav(ws, m, lo, hi):
    """At minute m buy the side whose mid is in [lo, hi)."""
    out = []
    for w in ws:
        r = w["rows"][m] if m < len(w["rows"]) else None
        if r is None:
            continue
        if lo <= r["q"] < hi:
            out.append(bet(w, r, True))
        elif lo <= 1 - r["q"] < hi:
            out.append(bet(w, r, False))
    return out


def s_fav_confirm(ws, m, lo, hi, margin, L=240):
    """Late favorite, but only when the model agrees: model P(side) - break-even > margin."""
    out = []
    for w in ws:
        r = w["rows"][m] if m < len(w["rows"]) else None
        if r is None:
            continue
        P = pmodel(w, r, L)
        for up, q, ps in ((True, r["q"], P), (False, 1 - r["q"], 1 - P)):
            if lo <= q < hi and ps - be(q) > margin:
                out.append(bet(w, r, up))
    return out


def s_mom(ws, m, kz, reverse, L=60):
    """At minute m, if BTC move since start is > kz sigmas, bet with (momentum) or against (reversion)."""
    out = []
    for w in ws:
        r = w["rows"][m] if m < len(w["rows"]) else None
        if r is None:
            continue
        z = r["ret"] / (w["sig"][L] * math.sqrt(max(m, 1)))
        if abs(z) > kz:
            up = (z > 0) != reverse
            out.append(bet(w, r, up))
    return out


def s_open(ws, kz, reverse, L=60):
    """At window open (minute 0) bet in the direction of the previous window's move."""
    out = []
    for w in ws:
        r = w["rows"][0]
        if r is None or w["prev_ret"] is None:
            continue
        z = w["prev_ret"] / (w["sig"][L] * math.sqrt(nmin))
        if abs(z) > kz:
            out.append(bet(w, r, (z > 0) != reverse))
    return out


# ---------------------------------------------------------------- grid search helpers
MIN_N = max(60, len(train) // 40)


def search(name, fn, grid, min_n=None):
    """Rank configs on TRAIN by t-statistic of mean return (less noisy than raw EV), show top 3 with TEST."""
    min_n = min_n or MIN_N
    res = []
    for params in grid:
        b = fn(train, *params)
        n = len(b)
        if n < min_n:
            continue
        rets = [x[1] for x in b]
        mu = sum(rets) / n
        sd = math.sqrt(sum((r - mu) ** 2 for r in rets) / (n - 1)) or 1e-9
        res.append((mu / sd * math.sqrt(n), params))
    res.sort(key=lambda x: -x[0])
    print(f"\n##### {name}: {len(res)} configs with n>={min_n} on train (ranked by train t-stat)")
    for tstat, params in res[:3]:
        t = summarize(fn(test, *params))
        s = summarize(fn(train, *params))
        print(f"  params={params}\n    TRAIN {fmt(s)}\n    TEST  {fmt(t)}")
    return res


def show(name, fn, params):
    s, t = summarize(fn(train, *params)), summarize(fn(test, *params))
    print(f"  {name} {params}\n    TRAIN {fmt(s)}\n    TEST  {fmt(t)}")


late = list(range(max(1, nmin - 5), nmin))
mins_sets = {f"m{m}": [m] for m in range(1, nmin)}
if nmin == 15:
    mins_sets.update({"m1-4": list(range(1, 5)), "m5-9": list(range(5, 10)), "m10-14": list(range(10, 15)), "m1-14": list(range(1, 15))})
else:
    mins_sets.update({"m1-4": list(range(1, 5))})

# 1. model edge
grid = [(L, k, h, tuple(ms)) for L in (30, 60, 240, 1440) for k in (0.9, 1.0, 1.2, 1.4) for h in (0.0, 0.03, 0.06, 0.10, 0.15)
        for ms in mins_sets.values()]
search("EDGE: model minus break-even > h (first trigger)", lambda ws, L, k, h, ms: s_edge(ws, L, k, h, ms), grid)
print("  fixed reference configs:")
for p in [(240, 1.0, 0.0, tuple(range(1, nmin))), (240, 1.0, 0.05, tuple(range(1, nmin))), (240, 1.0, 0.10, tuple(range(1, nmin))),
          (60, 1.0, 0.05, (nmin - 1,)), (240, 1.0, 0.05, (nmin - 2,))]:
    show("edge", lambda ws, L, k, h, ms: s_edge(ws, L, k, h, ms), p)

# 2. late favorite
grid = [(m, lo, hi) for m in late for lo in (0.55, 0.6, 0.7, 0.8, 0.85, 0.9, 0.93, 0.95, 0.97) for hi in (0.9, 0.95, 0.97, 0.99, 1.01) if hi > lo + 0.02]
search("LATE FAVORITE: buy side with mid in [lo,hi) at minute m", s_fav, grid)
print("  bands, all late minutes (train / test):")
for m in late:
    for lo, hi in [(0.5, 0.6), (0.6, 0.7), (0.7, 0.8), (0.8, 0.9), (0.9, 0.95), (0.95, 0.98), (0.98, 1.01)]:
        show(f"fav m={m} tau={nmin - m}", s_fav, (m, lo, hi))

grid = [(m, lo, hi, mg) for m in late for lo in (0.6, 0.7, 0.8, 0.9) for hi in (0.9, 0.97, 1.01) if hi > lo + 0.02 for mg in (0.0, 0.02, 0.05)]
search("LATE FAVORITE + MODEL CONFIRM (model P(side) - break-even > margin)", s_fav_confirm, grid)

# 3. momentum / reversion
grid = [(m, kz, rev) for m in range(1, nmin - 1) for kz in (0.0, 0.5, 1.0, 1.5, 2.0) for rev in (False, True)]
search("MOMENTUM/REVERSION of BTC since window start, at market price", s_mom, grid)
grid = [(kz, rev) for kz in (0.0, 0.25, 0.5, 1.0, 1.5) for rev in (False, True)]
search("OPEN: previous-window direction, bet at window open", s_open, grid)
for p in [(0.0, False), (0.0, True), (1.0, False), (1.0, True)]:
    show("open", s_open, p)


# ---------------------------------------------------------------- 4. cash-out rules
def entries_fav(ws, m, lo, hi):
    out = []
    for w in ws:
        r = w["rows"][m] if m < len(w["rows"]) else None
        if r is None:
            continue
        if lo <= r["q"] < hi:
            out.append((w, m, True))
        elif lo <= 1 - r["q"] < hi:
            out.append((w, m, False))
    return out


def entries_edge(ws, L, h, ms):
    out = []
    for w in ws:
        for m in ms:
            r = w["rows"][m] if m < len(w["rows"]) else None
            if r is None:
                continue
            P = pmodel(w, r, L)
            eu, ed = P - be(r["q"]), (1 - P) - be(1 - r["q"])
            if max(eu, ed) > h:
                out.append((w, m, eu >= ed))
                break
    return out


def run_exit(entries, rule):
    """rule(entry_q, side_mid, side_model_p, tau) -> True to sell now. Returns bets."""
    out = []
    for w, m0, up in entries:
        r0 = w["rows"][m0]
        q0 = r0["q"] if up else 1 - r0["q"]
        qq = min(q0 + SLIP, 0.999)
        shares = 1 / (qq * (1 + FEE(qq)))
        win = (w["Y"] == 1) == up
        payoff = None
        for m in range(m0 + 1, nmin):
            r = w["rows"][m]
            if r is None:
                continue
            q = r["q"] if up else 1 - r["q"]
            P = pmodel(w, r, 240)
            Ps = P if up else 1 - P
            if rule(q0, q, Ps, r["tau"]):
                payoff = shares * sell_value(q, FEE, SLIP) - 1
                break
        if payoff is None:
            payoff = shares * (1 if win else 0) - 1
        out.append((w["T"], payoff, payoff > 0))
    return out


rules = {"hold": lambda q0, q, P, tau: False}
for x in (0.05, 0.10, 0.20):
    rules[f"TP +{x:.2f}"] = (lambda x: lambda q0, q, P, tau: q >= q0 + x)(x)
for y in (0.10, 0.20, 0.30):
    rules[f"SL -{y:.2f}"] = (lambda y: lambda q0, q, P, tau: q <= q0 - y)(y)
for x, y in ((0.10, 0.20), (0.05, 0.30)):
    rules[f"TP+{x}/SL-{y}"] = (lambda x, y: lambda q0, q, P, tau: q >= q0 + x or q <= q0 - y)(x, y)
for mg in (0.0, 0.03, 0.06, 0.10):
    rules[f"sell if bid_net - model > {mg:.2f}"] = (lambda mg: lambda q0, q, P, tau: sell_value(q, FEE, SLIP) - P > mg)(mg)
rules["sell if price >= 0.95"] = lambda q0, q, P, tau: q >= 0.95

entry_sets = {
    "all windows, buy favorite at minute 3": lambda ws: entries_fav(ws, 3, 0.5, 1.01),
    f"all windows, buy favorite at minute {nmin // 2}": lambda ws: entries_fav(ws, nmin // 2, 0.5, 1.01),
    "edge>0.05 entries (vol240, m1-end)": lambda ws: entries_edge(ws, 240, 0.05, range(1, nmin - 1)),
    f"favorite 0.6-0.8 at minute {nmin - 4}": lambda ws: entries_fav(ws, nmin - 4, 0.6, 0.8),
}
print("\n##### CASH-OUT rules vs holding (same entries; one decision per minute after entry)")
for ename, ef in entry_sets.items():
    print(f"  entries: {ename}")
    etr, ete = ef(train), ef(test)
    for rname, rule in rules.items():
        s, t = summarize(run_exit(etr, rule), n_boot=300), summarize(run_exit(ete, rule))
        print(f"    {rname:32s} TRAIN EV={s['ev']:+.4f} win={s['win']:.3f} n={s['n']} | TEST EV={t['ev']:+.4f} CI=[{t['lo']:+.4f},{t['hi']:+.4f}] win={t['win']:.3f} n={t['n']} mdd={t['mdd']:.1f}")
