import DeskUI
import SwiftUI

/// A page's price block, which becomes the reading under the finger while a chart is scrubbed and
/// snaps back when the finger lifts. Only this redraws as the finger moves.
struct ChartHeadline<Live: View>: View {
    let readout: ChartReadout
    var size: CGFloat = 40
    var format: (Double) -> String = { "$" + PriceAxis.label($0) }
    @ViewBuilder let live: Live

    var body: some View {
        if let reading = readout.reading {
            VStack(alignment: .leading, spacing: 6) {
                AmountText(format(reading.price), size: size)
                    .minimumScaleFactor(0.7)
                HStack(spacing: 6) {
                    if let change = reading.change {
                        Image(systemName: change >= 0 ? "arrowtriangle.up.fill" : "arrowtriangle.down.fill")
                            .font(.system(size: 9, weight: .bold))
                        Text(String(format: "%.2f%%", abs(change)))
                            .font(.system(size: 16, weight: .bold, design: .rounded).monospacedDigit())
                    }
                    if let stamp = reading.stamp {
                        Text(stamp)
                            .font(.system(size: 14, weight: .medium, design: .rounded).monospacedDigit())
                            .foregroundStyle(DeskColor.nightMuted.color)
                    }
                }
                .foregroundStyle(((reading.change ?? 0) >= 0 ? DeskColor.rise : DeskColor.fall).color)
            }
            .accessibilityElement(children: .combine)
        } else {
            live
        }
    }
}

/// The stretches of history Perpl's candles come in. It serves 1m, 5m, 15m, 30m, 1h, 2h, 4h, 8h,
/// 12h and 1d bars and nothing between.
enum PerplChart {
    static let series = [
        ChartSeries(id: "60", range: "1H", bar: "1m", span: 60, load: 240),
        ChartSeries(id: "900", range: "1D", bar: "15m", span: 96, load: 288),
        ChartSeries(id: "3600", range: "1W", bar: "1h", span: 168, load: 336),
        ChartSeries(id: "14400", range: "1M", bar: "4h", span: 180, load: 360),
        ChartSeries(id: "86400", range: "All", bar: "1d", span: 730, load: 730),
    ]
    static let more = [
        ChartSeries(id: "300", range: "8H", bar: "5m", span: 96, load: 288),
        ChartSeries(id: "1800", range: "3D", bar: "30m", span: 144, load: 288),
        ChartSeries(id: "7200", range: "2W", bar: "2h", span: 168, load: 336),
    ]

    static func current(_ seconds: Int) -> ChartSeries? {
        (series + more).first { $0.id == String(seconds) }
    }
}

/// A Perpl market's chart and the row under it. Its own view, so a price tick that redraws the
/// page above it does not redraw the chart, and a new candle redraws only this.
struct PerplChartSection: View {
    let market: MarketModel
    var height: CGFloat = 250
    var guides: [PriceGuide] = []
    var readout: ChartReadout? = nil
    var onScrub: ((Bool) -> Void)? = nil
    var onExpand: (() -> Void)? = nil
    @ChartModeChoice(default: .candles) private var mode

    private var current: ChartSeries? { PerplChart.current(market.candleIntervalSeconds) }

    var body: some View {
        VStack(spacing: 14) {
            PriceChart(candles: candles, mode: mode, span: current?.span, guides: guides,
                       loading: market.candles.isEmpty, readout: readout, onScrub: onScrub,
                       onNearOldest: { Task { await market.loadOlderCandles() } })
                .frame(height: height)
                .overlay(alignment: .bottom) { Divider().overlay(Color.white.opacity(0.12)) }
            HStack(spacing: 6) {
                ChartRail(series: PerplChart.series, more: PerplChart.more, selection: String(market.candleIntervalSeconds),
                          mode: $mode) { item in
                    guard let seconds = Int(item.id) else { return }
                    market.selectCandles(interval: seconds, depth: item.load)
                }
                if let onExpand {
                    Button(action: onExpand) {
                        Image(systemName: "arrow.up.left.and.arrow.down.right")
                            .font(.system(size: 12, weight: .bold))
                            .foregroundStyle(DeskColor.nightMuted.color)
                            .frame(width: 34, height: 34)
                            .background(Color.white.opacity(0.07), in: Circle())
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Expand chart")
                }
            }
        }
        .task(id: market.symbol) {
            #if DEBUG
            if let asked = ChartSeries.rehearsed(in: PerplChart.series + PerplChart.more), let seconds = Int(asked.id) {
                market.selectCandles(interval: seconds, depth: asked.load)
                return
            }
            #endif
            if let current { market.selectCandles(interval: market.candleIntervalSeconds, depth: current.load) }
        }
    }

    private var candles: [ChartCandle] {
        guard let config = market.market?.config else { return [] }
        let scale = pow(10.0, Double(config.priceDecimals))
        // A market's first days can hold a bar at zero, which would drop the whole line to the floor.
        return market.candles.compactMap { $0.c > 0 && $0.l > 0 ? $0.chartCandle(scale: scale) : nil }
    }
}
