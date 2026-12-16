import { CANDLE_DOWN, CANDLE_UP, candleOptions, tint, trackCandles } from "./app.js";

// Line or candles on the perp pages, as the phone's PriceChart switch: the same bars either way,
// so switching fetches nothing, and the choice is remembered across pages.

const KEY = "desk.web.chartmode";

export function chartMode() {
  try { return localStorage.getItem(KEY) === "line" ? "line" : "candles"; } catch { return "candles"; }
}
export function setChartMode(mode) {
  try { localStorage.setItem(KEY, mode); } catch {}
}

export const modeButtons = (mode) => `<span class="cmode" role="group" aria-label="Chart style">
  <button type="button" data-mode="line" aria-pressed="${mode === "line"}">Line</button><button type="button" data-mode="candles" aria-pressed="${mode === "candles"}">Candles</button></span>${colorButton()}`;

/// The button that opens the candle colours, for any chart's toolbar.
export const colorButton = () => `<button type="button" class="ccolors" data-candle-colors aria-label="Candle colours" title="Candle colours"><i style="background:${CANDLE_UP}"></i><i style="background:${CANDLE_DOWN}"></i></button>`;

/// The price series for `mode`: candles, or an area through the closes coloured by the range's direction.
export function priceSeries(chart, LW, mode, priceFormat, bars = []) {
  const add = (kind, legacy, options) => (chart.addSeries ? chart.addSeries(LW[kind], options) : chart[legacy](options));
  if (mode !== "line") return trackCandles(add("CandlestickSeries", "addCandlestickSeries", candleOptions({ priceFormat })));
  const rising = (bars.at(-1)?.close ?? 0) >= (bars[0]?.open ?? 0);
  const color = rising ? CANDLE_UP : CANDLE_DOWN;
  return add("AreaSeries", "addAreaSeries", {
    priceFormat, lineColor: color, lineWidth: 2, topColor: tint(color, 0.22), bottomColor: "rgba(0,0,0,0)",
    crosshairMarkerRadius: 4, lastPriceAnimation: 1,
  });
}

/// The line's colours for `bars`, as priceSeries draws them.
export function lineColors(bars = []) {
  const color = (bars.at(-1)?.close ?? 0) >= (bars[0]?.open ?? 0) ? CANDLE_UP : CANDLE_DOWN;
  return { lineColor: color, topColor: tint(color, 0.22) };
}

export const seriesData = (bars, mode) => (mode === "line" ? bars.map((b) => ({ time: b.time, value: b.close })) : bars);
export const seriesPoint = (bar, mode) => (mode === "line" ? { time: bar.time, value: bar.close } : bar);

/// After a change of interval: the newest candles, not wherever the last interval's view was.
export function showLatest(chart, count, bars = 120) {
  if (!chart || !count) return;
  chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, count - bars), to: count + 4 });
}
