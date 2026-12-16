import { candleOptions } from "./app.js";

// Line or candles on the perp pages, as the phone's PriceChart switch: the same bars either way,
// so switching fetches nothing, and the choice is remembered across pages.

const KEY = "desk.web.chartmode";
const UP = "#ececee", DOWN = "#8a8a92";

export function chartMode() {
  try { return localStorage.getItem(KEY) === "line" ? "line" : "candles"; } catch { return "candles"; }
}
export function setChartMode(mode) {
  try { localStorage.setItem(KEY, mode); } catch {}
}

export const modeButtons = (mode) => `<span class="cmode" role="group" aria-label="Chart style">
  <button type="button" data-mode="line" aria-pressed="${mode === "line"}">Line</button><button type="button" data-mode="candles" aria-pressed="${mode === "candles"}">Candles</button></span>`;

/// The price series for `mode`: candles, or an area through the closes coloured by the range's direction.
export function priceSeries(chart, LW, mode, priceFormat, bars = []) {
  const add = (kind, legacy, options) => (chart.addSeries ? chart.addSeries(LW[kind], options) : chart[legacy](options));
  if (mode !== "line") return add("CandlestickSeries", "addCandlestickSeries", candleOptions({ priceFormat }));
  const rising = (bars.at(-1)?.close ?? 0) >= (bars[0]?.open ?? 0);
  const color = rising ? UP : DOWN;
  return add("AreaSeries", "addAreaSeries", {
    priceFormat, lineColor: color, lineWidth: 2, topColor: rising ? "rgba(236,236,238,0.14)" : "rgba(138,138,146,0.14)", bottomColor: "rgba(0,0,0,0)",
    crosshairMarkerRadius: 4, lastPriceAnimation: 1,
  });
}

export const seriesData = (bars, mode) => (mode === "line" ? bars.map((b) => ({ time: b.time, value: b.close })) : bars);
export const seriesPoint = (bar, mode) => (mode === "line" ? { time: bar.time, value: bar.close } : bar);
