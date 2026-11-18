/// Fair odds for an Up or Down window, and what a bet really costs through Jupiter.
///
/// A window settles Up when Chainlink's 60-second average price at the close is at or above
/// the price to beat. Bitcoin is treated as a random walk with the volatility it has shown
/// lately: in the last minute part of that average is already fixed, so the odds firm up
/// faster than the spot gap alone suggests.

export const TWAP_SECONDS = 60;

/// Standard normal CDF (Abramowitz and Stegun 7.1.26, error under 1.5e-7).
export function normalCdf(x) {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

/// Volatility per second, from one-second prices (oldest first): the spread of log returns
/// between neighbouring points, scaled by the time between them.
export function volatility(points) {
  const returns = [];
  for (let i = 1; i < points.length; i++) {
    const [t0, p0] = points[i - 1];
    const [t1, p1] = points[i];
    const dt = t1 - t0;
    if (dt > 0 && dt <= 10 && p0 > 0 && p1 > 0) returns.push(Math.log(p1 / p0) / Math.sqrt(dt));
  }
  if (returns.length < 30) return null;
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((a, r) => a + (r - mean) ** 2, 0) / (returns.length - 1);
  return Math.sqrt(variance);
}

/// The chance the window settles Up.
/// - `price`: the latest oracle price; `beat`: the price to beat
/// - `left`: seconds until the close
/// - `fixed`: the mean of the oracle's prices already inside the closing average (needed once
///   `left` is under a minute), and `sigma` the volatility per second.
export function fairUp({ price, beat, left, sigma, fixed = null }) {
  if (!(price > 0) || !(beat > 0) || !(sigma > 0)) return null;
  const L = TWAP_SECONDS;
  if (left <= 0) return fixed == null ? null : fixed >= beat ? 1 : 0;
  let mean, sd;
  if (left >= L) {
    // A random walk's average over the last minute spreads by (time before it) + L/3.
    mean = price;
    sd = price * sigma * Math.sqrt(left - L + L / 3);
  } else {
    const known = L - left;
    const sofar = fixed ?? price;
    mean = (known * sofar + left * price) / L;
    sd = (left / L) * price * sigma * Math.sqrt(left / 3);
  }
  if (!(sd > 0)) return mean >= beat ? 1 : 0;
  return normalCdf((mean - beat) / sd);
}

/// Polymarket's taker fee rate on BTC 5m/15m windows: 0.07, then 0.05 from 20 Nov 2026 23:59 UTC.
export const polymarketRate = (atMs) => (atMs >= Date.parse("2026-11-20T23:59:00Z") ? 0.05 : 0.07);
/// Jupiter's builder fee, on every buy and sell.
export const JUPITER_FEE = 0.02;

/// Shares a stake buys at `ask`, after Jupiter's 2% and Polymarket's p(1-p) taker fee.
export function sharesFor(stake, ask, rate) {
  const perShare = ask * (1 + JUPITER_FEE) + rate * ask * (1 - ask);
  return perShare > 0 ? stake / perShare : 0;
}

/// What selling `shares` at `bid` brings in after both fees.
export function proceeds(shares, bid, rate) {
  return Math.max(0, shares * (bid * (1 - JUPITER_FEE) - rate * bid * (1 - bid)));
}

/// Expected profit per dollar of buying a side at `ask` that wins with chance `p`.
export function edge(p, ask, rate) {
  if (!(ask > 0 && ask < 1) || p == null) return null;
  return p * sharesFor(1, ask, rate) - 1;
}
