"""Shared loading, model and cost helpers for the Up/Down research."""
import json, math, os, random

LOOKBACKS = [15, 30, 60, 240, 1440]  # minutes of 1m returns for realized vol
BASIS = -1.4          # mean Bitstamp OHLC4 minus Chainlink TWAP-60 at boundaries ($)
NOISE_USD = 11.0      # std of proxy basis at start+end combined ($)
SLIP = 0.01           # price slippage per trade (per share)


def Phi(x):
    return 0.5 * math.erfc(-x / math.sqrt(2))


# ---- costs ---------------------------------------------------------------
_FEE_PTS = [(0.0, 0.07), (0.09, 0.07), (0.27, 0.065), (0.5, 0.022), (0.97, 0.020), (1.0, 0.020)]


def fee_frac_obs(p):
    """Observed Jupiter fee as a fraction of notional, interpolated."""
    p = min(max(p, 0.0), 1.0)
    for (x0, y0), (x1, y1) in zip(_FEE_PTS, _FEE_PTS[1:]):
        if p <= x1:
            return y0 + (y1 - y0) * (p - x0) / (x1 - x0)
    return 0.02


def fee_frac_flat(p):
    """Alternative: flat 1.5c per share."""
    return 0.015 / max(p, 0.01)


def fee_frac_pm(rate):
    """Jupiter builder 2% of trade value + Polymarket taker fee shares*rate*p*(1-p), as a fraction of notional."""
    return lambda p: 0.02 + rate * (1 - min(max(p, 0.0), 1.0))


FEES = {"pm05": fee_frac_pm(0.05), "pm07": fee_frac_pm(0.07), "obs": fee_frac_obs, "flat": fee_frac_flat, "none": lambda p: 0.0}
FEE = FEES["pm05"]


def buy_return(q_mid, win, fee=None, slip=SLIP):
    """Return per $1 staked buying a side at mid q_mid and holding to resolution."""
    fee = fee or FEE
    q = min(q_mid + slip, 0.999)
    cost = q * (1 + fee(q))
    return (1.0 if win else 0.0) / cost - 1.0


def sell_value(q_mid, fee=None, slip=SLIP):
    """Cash per share when selling at mid q_mid (bid ~ mid - slip, fee on proceeds)."""
    fee = fee or FEE
    b = max(q_mid - slip, 0.0)
    return b * (1 - fee(b)) if b > 0 else 0.0


# ---- data ----------------------------------------------------------------
def load(datadir, kind):
    dur = 300 if kind == "5m" else 900
    btc = {int(k): v for k, v in json.load(open(os.path.join(datadir, "btc_bitstamp_1m.json"))).items()}
    evs = {}
    for line in open(os.path.join(datadir, f"events_{kind}.jsonl")):
        e = json.loads(line)
        if e.get("finalPrice") is not None and e.get("priceToBeat") is not None:
            evs[e["slug"]] = e
    px = {}
    for line in open(os.path.join(datadir, f"prices_{kind}.jsonl")):
        r = json.loads(line)
        px[r["slug"]] = r["h"]
    return dur, btc, evs, px


class Vol:
    """Rolling realized vol of 1m log returns (zero mean), using closes."""

    def __init__(self, btc):
        self.t0 = min(btc)
        n = (max(btc) - self.t0) // 60 + 1
        closes = [None] * n
        for t, v in btc.items():
            closes[(t - self.t0) // 60] = v[3]
        last = closes[0]
        for i in range(n):  # forward fill gaps
            if closes[i] is None:
                closes[i] = last
            last = closes[i]
        self.closes = closes
        self.cum = [0.0] * (n + 1)
        for i in range(1, n):
            r = math.log(closes[i] / closes[i - 1])
            self.cum[i + 1] = self.cum[i] + r * r

    def close_at(self, ts):
        """Close of the 1m candle that ends at ts (opened at ts-60)."""
        i = (ts - 60 - self.t0) // 60
        return self.closes[i] if 0 <= i < len(self.closes) else None

    def sigma(self, ts, lookback):
        """Per-minute vol using returns of candles ending at or before ts."""
        j = (ts - 60 - self.t0) // 60 + 1  # cum index after candle ending at ts
        i = j - lookback
        if i < 1:
            return None
        return math.sqrt((self.cum[j] - self.cum[i]) / lookback)


def model_p(S, K, sigma, tau_min):
    """P(final TWAP-60 >= K) given spot S, tau minutes left, per-minute vol sigma."""
    var = sigma * sigma * max(tau_min - 2.0 / 3.0, 0.0) + (NOISE_USD / S) ** 2
    return Phi(math.log(S / (K + BASIS)) / math.sqrt(var))


def mkt_at(hist, ts, window=60):
    """First market point at or after ts and before ts+window: (t, p) or None."""
    for t, p in hist:
        if ts <= t < ts + window:
            return t, p
        if t >= ts + window:
            return None
    return None


def build_panel(datadir, kind):
    """One row per (window, decision minute e). Decision at D = start + 60e uses BTC info up to D;
    execution uses the first market point in [D, D+60)."""
    dur, btc, evs, px = load(datadir, kind)
    vol = Vol(btc)
    rows = []
    for slug, e in sorted(evs.items(), key=lambda kv: kv[1]["start"]):
        h = px.get(slug)
        if not h:
            continue
        T = e["start"]
        K = e["priceToBeat"]
        Y = 1 if e["outcomePrices"][0] in ("1", 1) else 0
        hist = [(t, p) for t, p in h if T - 300 <= t < T + dur]
        sig = {L: vol.sigma(T, L) for L in LOOKBACKS}  # vol known at window start
        if any(v is None or v == 0 for v in sig.values()):
            continue
        S0b = vol.close_at(T)
        prev = vol.close_at(T - dur)
        win = {"slug": slug, "T": T, "K": K, "Y": Y, "sig": sig, "hist": hist,
               "prev_ret": (math.log(S0b / prev) if S0b and prev else None), "dur": dur, "rows": []}
        for m in range(0, dur // 60):
            D = T + 60 * m
            S = vol.close_at(D)
            mk = mkt_at(hist, D)
            if S is None or mk is None:
                win["rows"].append(None)
                continue
            tau = (T + dur - D) / 60.0
            ps = {L: model_p(S, K, sig[L], tau) for L in LOOKBACKS}
            win["rows"].append({"m": m, "tau": tau, "S": S, "q": mk[1], "qt": mk[0] - T, "P": ps,
                                "ret": math.log(S / (K + BASIS))})
        rows.append(win)
    return rows


# ---- stats ---------------------------------------------------------------
def summarize(bets, n_boot=2000, seed=7):
    """bets: list of (ts, return_per_$1, win). Returns dict with n, win rate, EV, CI (day-block bootstrap),
    total PnL ($1/bet), max drawdown."""
    if not bets:
        return {"n": 0}
    bets = sorted(bets)
    rets = [b[1] for b in bets]
    n = len(rets)
    ev = sum(rets) / n
    wr = sum(1 for b in bets if b[2]) / n
    cum = peak = mdd = 0.0
    for r in rets:
        cum += r
        peak = max(peak, cum)
        mdd = max(mdd, peak - cum)
    days = {}
    for b in bets:
        days.setdefault(b[0] // 86400, []).append(b[1])
    blocks = list(days.values())
    rnd = random.Random(seed)
    boots = []
    for _ in range(n_boot):
        s = c = 0
        for _ in range(len(blocks)):
            blk = blocks[rnd.randrange(len(blocks))]
            s += sum(blk)
            c += len(blk)
        boots.append(s / c)
    boots.sort()
    return {"n": n, "win": wr, "ev": ev, "lo": boots[int(0.025 * n_boot)], "hi": boots[int(0.975 * n_boot)],
            "pnl": cum, "mdd": mdd, "p_le0": sum(1 for x in boots if x <= 0) / n_boot}


def fmt(s):
    if s["n"] == 0:
        return "n=0"
    return (f"n={s['n']:5d} win={s['win']:.3f} EV/$={s['ev']:+.4f} CI95=[{s['lo']:+.4f},{s['hi']:+.4f}] "
            f"PnL=${s['pnl']:+8.1f} maxDD=${s['mdd']:6.1f} P(EV<=0)={s['p_le0']:.3f}")
