import DeskUI
import SwiftUI
import UIKit

/// Candles for a Jupiter Perps market. Jupiter publishes none, so they come from Hyperliquid's
/// public candles for the same coin, moved by the gap between Hyperliquid's last close and
/// Jupiter's price (a steady few basis points) so the chart, the price above it and the entry
/// and liquidation lines all agree. The newest candle closes at Jupiter's price.
@MainActor @Observable
final class SolanaPerpChart {
    /// Hyperliquid's bar sizes, each named as the time it covers on a line and as its bar on candles.
    static let series = [
        ChartSeries(id: "1m", range: "1H", bar: "1m", span: 60, load: 240),
        ChartSeries(id: "15m", range: "1D", bar: "15m", span: 96, load: 288),
        ChartSeries(id: "1h", range: "1W", bar: "1h", span: 168, load: 336),
        ChartSeries(id: "4h", range: "1M", bar: "4h", span: 180, load: 360),
        ChartSeries(id: "1d", range: "All", bar: "1d", span: 1_000, load: 1_000),
    ]
    static let more = [
        ChartSeries(id: "5m", range: "8H", bar: "5m", span: 96, load: 288),
        ChartSeries(id: "30m", range: "3D", bar: "30m", span: 144, load: 288),
    ]
    private static let seconds: [String: Double] = ["1m": 60, "5m": 300, "15m": 900, "30m": 1_800, "1h": 3_600, "4h": 14_400, "1d": 86_400]

    private(set) var candles: [ChartCandle] = []
    private(set) var failed = false
    /// The chart keeps the last range on screen while this one loads, so the old candles go at once.
    var series = SolanaPerpChart.series[1] { didSet { if series != oldValue { candles = [] } } }

    /// Fresh candles every ten seconds while the page is open.
    func run(symbol: String, price: @escaping () -> Double?) async {
        while !Task.isCancelled {
            await load(symbol: symbol, price: price())
            try? await Task.sleep(for: .seconds(10))
        }
    }

    func load(symbol: String, price: Double?) async {
        let asked = series
        guard let url = URL(string: "https://api.hyperliquid.xyz/info"), let bar = Self.seconds[asked.id] else { return }
        var request = URLRequest(url: url, timeoutInterval: 10)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let now = Date.now.timeIntervalSince1970
        let body: [String: Any] = ["type": "candleSnapshot", "req": ["coin": symbol, "interval": asked.id,
                                   "startTime": Int((now - bar * Double(asked.load)) * 1000), "endTime": Int(now * 1000)]]
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        guard let (data, _) = try? await URLSession.shared.data(for: request),
              let rows = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]], !rows.isEmpty else {
            if candles.isEmpty { failed = true }
            return
        }
        guard asked == series else { return }
        let raw: [ChartCandle] = rows.compactMap { row in
            let value = { (key: String) in (row[key] as? String).flatMap(Double.init) }
            guard let open = value("o"), let high = value("h"), let low = value("l"), let close = value("c"), let start = row["t"] as? Double else { return nil }
            return ChartCandle(open: open, high: high, low: low, close: close, volume: value("v"), time: start / 1000)
        }
        let next = Self.aligned(raw, to: price)
        if next != candles { candles = next }
        failed = false
    }

    /// The newest candle follows the live price between loads.
    func follow(_ price: Double?) {
        guard let price, let newest = candles.last, newest.close != price else { return }
        candles[candles.count - 1] = ChartCandle(open: newest.open, high: max(newest.high, price), low: min(newest.low, price), close: price,
                                                 volume: newest.volume, time: newest.time)
    }

    /// Hyperliquid's candles moved onto Jupiter's price, the last one closing at it.
    nonisolated static func aligned(_ raw: [ChartCandle], to price: Double?) -> [ChartCandle] {
        guard let price, let last = raw.last, last.close > 0 else { return raw }
        let gap = last.close - price
        var moved = raw.map { ChartCandle(open: $0.open - gap, high: $0.high - gap, low: $0.low - gap, close: $0.close - gap, volume: $0.volume, time: $0.time) }
        if let newest = moved.last {
            moved[moved.count - 1] = ChartCandle(open: newest.open, high: max(newest.high, price), low: min(newest.low, price), close: price,
                                                 volume: newest.volume, time: newest.time)
        }
        return moved
    }
}

/// One Jupiter Perps market: price, chart, the person's positions on it, and Long or Short.
/// Opened from the "On Solana" rows in Explore; the trade itself is the same sheet as before.
struct SolanaPerpDetailScreen: View {
    let app: AppModel
    let symbol: String

    @Environment(\.dismiss) private var dismiss
    @Environment(\.perpSwitch) private var perpSwitch
    @State private var chart = SolanaPerpChart()
    @State private var ticket: Bool?
    @State private var working: String?
    @State private var acting: String?
    @State private var problem: String?
    @State private var said: String?
    @State private var tickTint: DeskRGB?
    @State private var tickFade: Task<Void, Never>?
    @State private var scrubbing = false
    @State private var readout = ChartReadout()
    @State private var tab: Tab = .pool
    @State private var openTrader: String?
    @State private var detail: SolanaPerpMarketDetail?

    /// Where Perpl's page has its book and holders: Jupiter has no book, so the pool it trades
    /// against, and the week's best traders here.
    private enum Tab: String, CaseIterable { case pool = "Pool", traders = "Top traders", about = "About" }

    private var account: SolanaPerpsAccount { .shared }
    private var market: SolanaPerpMarket? { account.market(symbol) }
    private var held: [SolanaPerpPosition] { account.positions.filter { $0.market == symbol } }

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            ScrollView(showsIndicators: false) {
                VStack(alignment: .leading, spacing: 0) {
                    header
                    if let perpSwitch {
                        PerpSwitcherBar(venue: .jupiter, venueSymbol: symbol, action: perpSwitch).padding(.top, 14)
                    }
                    priceRow.padding(.top, 24)
                    SolanaPerpChartSection(chart: chart, guides: guides, readout: readout) { active in
                        withAnimation(.easeOut(duration: 0.2)) { scrubbing = active }
                    }
                    .padding(.top, 18)
                    if !held.isEmpty {
                        VStack(spacing: 10) {
                            ForEach(held) { position in positionCard(position) }
                        }
                        .padding(.top, 22)
                    }
                    if let said {
                        Label(said, systemImage: "checkmark.circle.fill")
                            .font(.footnote.weight(.semibold).monospacedDigit())
                            .foregroundStyle(DeskColor.rise.color)
                            .padding(.top, 10)
                    }
                    if let problem {
                        Label(problem, systemImage: "exclamationmark.circle.fill")
                            .font(.footnote)
                            .foregroundStyle(DeskColor.fall.color)
                            .padding(.top, 10)
                    }
                    tabs.padding(.top, 26)
                    tabContent.padding(.top, 16)
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)
                .padding(.bottom, 24)
            }
            .refreshable { await account.refresh(); await chart.load(symbol: symbol, price: market?.price) }
            .safeAreaInset(edge: .bottom, spacing: 0) { tradeBar }
        }
        .foregroundStyle(DeskColor.nightText.color)
        .toolbar(.hidden, for: .navigationBar)
        .toolbar(.hidden, for: .tabBar)
        .statusBarHidden(scrubbing)
        .perpsIntro()
        .task(id: chart.series) { await chart.run(symbol: symbol) { [account, symbol] in account.market(symbol)?.price } }
        .task { await account.keepFresh(wallet: app.address?.checksummed, every: 5) }
        .task { await SolanaPerpLive.shared.watch() }
        .onChange(of: market?.price) { _, price in chart.follow(price) }
        .navigationDestination(item: $openTrader) { address in
            TrackedWalletProfile(address: address, model: app)
                .toolbar(.hidden, for: .navigationBar)
        }
        .task {
            while !Task.isCancelled {
                if let fresh = try? await SolanaPerpsAPI.detail(market: symbol) { withAnimation(.snappy) { detail = fresh } }
                try? await Task.sleep(for: .seconds(30))
            }
        }
        .sheet(item: Binding(get: { ticket.map(SideChoice.init) }, set: { ticket = $0?.long })) { choice in
            SolanaPerpTicketSheet(app: app, symbol: symbol, long: choice.long)
        }
        #if DEBUG
        .task {
            let arguments = ProcessInfo.processInfo.arguments
            if arguments.contains("-solana-perp-traders") { tab = .traders }
            if arguments.contains("-solana-perp-detail-ticket") {
                try? await Task.sleep(for: .seconds(1.5))
                ticket = true
            }
        }
        #endif
    }

    private struct SideChoice: Identifiable { let long: Bool; var id: Bool { long } }

    // MARK: Parts

    private var header: some View {
        HStack(spacing: 12) {
            Button { dismiss() } label: {
                Image(systemName: "chevron.left")
                    .font(.system(size: 17, weight: .bold))
                    .frame(width: 32, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(DeskPressStyle())
            .foregroundStyle(DeskColor.nightMuted.color)
            .accessibilityLabel("Back")

            MarketTokenLogo(symbol: symbol, size: 46, jupiter: true)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 8) {
                    Text(symbol)
                        .font(.system(size: 22, weight: .bold, design: .rounded))
                    Text("\(Int(account.maxLeverage))x")
                        .font(.system(size: 12, weight: .bold, design: .rounded))
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(Color.white.opacity(0.1), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                Text("\(market?.name ?? symbol) · Jupiter Perps")
                    .font(.system(size: 15, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
            Spacer(minLength: 0)
        }
    }

    private var priceRow: some View {
        let change = market?.change
        let up = (change ?? 0) >= 0
        return ChartHeadline(readout: readout, format: SolanaPerpFormat.price) {
        VStack(alignment: .leading, spacing: 6) {
            AmountText(market?.price.map(SolanaPerpFormat.price) ?? "—", size: 40, colour: tickTint ?? DeskColor.nightText)
                .contentTransition(.numericText())
                .animation(.snappy(duration: 0.25), value: market?.price)
                .onChange(of: market?.price) { old, new in
                    guard let old, let new, old != new else { return }
                    tickFade?.cancel()
                    withAnimation(.easeOut(duration: 0.12)) { tickTint = new > old ? DeskColor.rise : DeskColor.fall }
                    tickFade = Task {
                        try? await Task.sleep(for: .milliseconds(450))
                        guard !Task.isCancelled else { return }
                        withAnimation(.easeInOut(duration: 0.5)) { tickTint = nil }
                    }
                }
            HStack(spacing: 6) {
                if let change {
                    Image(systemName: up ? "arrowtriangle.up.fill" : "arrowtriangle.down.fill")
                        .font(.system(size: 9, weight: .bold))
                    Text(String(format: "%.2f%%", abs(change)))
                        .font(.system(size: 16, weight: .bold, design: .rounded).monospacedDigit())
                } else {
                    Text("—").font(.system(size: 16, weight: .bold, design: .rounded))
                }
                Text("24h")
                    .font(.system(size: 14, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
            }
            .foregroundStyle(change == nil ? DeskColor.nightMuted.color : up ? DeskColor.rise.color : DeskColor.fall.color)
        }
        }
    }

    /// Entry and liquidation for each position held here.
    private var guides: [PriceGuide] {
        held.flatMap { position -> [PriceGuide] in
            let side = position.isLong ? "Long" : "Short"
            var lines: [PriceGuide] = []
            if let entry = position.entry {
                lines.append(PriceGuide(label: "\(side) entry", value: entry, text: SolanaPerpFormat.price(entry), tint: DeskColor.nightText.color))
            }
            if let liquidation = position.liquidation {
                lines.append(PriceGuide(label: "\(side) liq.", value: liquidation, text: SolanaPerpFormat.price(liquidation), tint: DeskColor.fall.color))
            }
            return lines
        }
    }

    private func positionCard(_ position: SolanaPerpPosition) -> some View {
        let tint = position.pnl >= 0 ? DeskColor.rise.color : DeskColor.fall.color
        let cover = account.cover(for: position)
        return VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .firstTextBaseline) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("Your position")
                        .font(.system(size: 11, weight: .bold, design: .rounded))
                        .foregroundStyle(DeskColor.nightMuted.color)
                        .textCase(.uppercase)
                    Text("\(position.isLong ? "Long" : "Short") \(symbol) · \(Int(position.leverage.rounded()))x")
                        .font(.system(size: 17, weight: .semibold, design: .rounded))
                }
                Spacer()
                VStack(alignment: .trailing, spacing: 3) {
                    Text(signedDollarText(position.pnl))
                        .font(.system(size: 17, weight: .bold, design: .rounded).monospacedDigit())
                        .foregroundStyle(tint)
                        .contentTransition(.numericText())
                    Text(String(format: "%+.1f%% on margin", position.pnlPercent))
                        .font(.system(size: 12, weight: .medium, design: .rounded).monospacedDigit())
                        .foregroundStyle(DeskColor.nightMuted.color)
                }
            }
            VStack(spacing: 8) {
                figure("Size", String(format: "$%.2f", position.size))
                figure("Entry", position.entry.map(SolanaPerpFormat.price) ?? "—")
                figure("Liquidation", position.liquidation.map(SolanaPerpFormat.price) ?? "—", tint: DeskColor.fall.color)
                if let cover {
                    if let level = cover.level {
                        figure("Covered at", SolanaPerpFormat.price(level), tint: DeskColor.rise.color)
                        figure("Cover pays", String(format: "$%.2f · until %@", cover.payout, cover.end.formatted(.dateTime.weekday(.abbreviated).day().month(.abbreviated))),
                               tint: DeskColor.rise.color)
                    } else {
                        figure("Protected until", cover.end.formatted(date: .omitted, time: .shortened), tint: DeskColor.rise.color)
                    }
                }
            }
            Button { close(position) } label: {
                if acting == position.id, let working {
                    HStack(spacing: 8) { ProgressView().controlSize(.small); Text(working) }
                } else {
                    Text(String(format: "Close · $%.2f back", max(0, position.value)))
                }
            }
            .deskSecondaryButton()
            .frame(maxWidth: .infinity)
            .disabled(working != nil)
        }
        .padding(16)
        .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    }

    private func figure(_ title: String, _ value: String, tint: Color = DeskColor.nightText.color) -> some View {
        HStack {
            Text(title).foregroundStyle(DeskColor.nightMuted.color)
            Spacer()
            Text(value).foregroundStyle(tint).monospacedDigit()
        }
        .font(.system(size: 14, weight: .medium, design: .rounded))
    }

    private var tabs: some View {
        HStack(spacing: 0) {
            ForEach(Tab.allCases, id: \.self) { item in
                Button { withAnimation(.snappy(duration: 0.22)) { tab = item } } label: {
                    VStack(spacing: 10) {
                        Text(item.rawValue)
                            .font(.system(size: 15, weight: tab == item ? .bold : .medium, design: .rounded))
                            .foregroundStyle(tab == item ? .white : Color.white.opacity(0.45))
                        Rectangle().fill(tab == item ? Color.white : .clear).frame(height: 2)
                    }
                    .frame(maxWidth: .infinity)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .overlay(alignment: .bottom) { Rectangle().fill(Color.white.opacity(0.08)).frame(height: 0.5) }
    }

    @ViewBuilder private var tabContent: some View {
        switch tab {
        case .pool: pool
        case .traders: traders
        case .about: stats
        }
    }

    /// Who's long and who's short on this coin, and what the pool charges.
    @ViewBuilder private var pool: some View {
        if let pool = detail?.pool {
            VStack(alignment: .leading, spacing: 12) {
                if let long = pool.long, long + pool.short > 0 {
                    let share = long / (long + pool.short)
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Open on Jupiter now")
                            .font(.system(size: 13, weight: .semibold, design: .rounded))
                            .foregroundStyle(DeskColor.nightMuted.color)
                        GeometryReader { proxy in
                            HStack(spacing: 3) {
                                Capsule().fill(DeskColor.rise.color).frame(width: max(0, proxy.size.width - 3) * share)
                                Capsule().fill(DeskColor.fall.color)
                            }
                        }
                        .frame(height: 8)
                        HStack {
                            Text("\(Int((share * 100).rounded()))% long · \(TraderFormat.compact(long))")
                                .foregroundStyle(DeskColor.rise.color)
                            Spacer()
                            Text("\(Int(((1 - share) * 100).rounded()))% short · \(TraderFormat.compact(pool.short))")
                                .foregroundStyle(DeskColor.fall.color)
                        }
                        .font(.system(size: 13, weight: .semibold, design: .rounded).monospacedDigit())
                    }
                    .padding(.bottom, 4)
                }
                if let liquidity = pool.liquidity { ValueRow(label: "\(symbol) in the pool", value: TraderFormat.compact(liquidity)) }
                if let utilization = pool.utilization { ValueRow(label: "Pool in use", value: String(format: "%.1f%%", utilization)) }
                if let borrowLong = pool.borrowLong { ValueRow(label: "Borrow fee, long", value: String(format: "%.4f%% an hour", borrowLong)) }
                if let borrowShort = pool.borrowShort { ValueRow(label: "Borrow fee, short", value: String(format: "%.4f%% an hour", borrowShort)) }
                if let fill = pool.fillSeconds { ValueRow(label: "Orders fill within", value: "\(Int(fill)) seconds") }
                Text("Jupiter has no order book: every trade fills against its JLP pool at the oracle's price, so this is where the market's weight sits.")
                    .font(.footnote)
                    .foregroundStyle(DeskColor.nightMuted.color)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 2)
            }
            .padding(16)
            .deskGlass(in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        } else {
            loadingRows
        }
    }

    @ViewBuilder private var traders: some View {
        if let traders = detail?.traders, !traders.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                Text("This week on Jupiter, by profit")
                    .font(.system(size: 13, weight: .semibold, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
                    .padding(.bottom, 6)
                ForEach(Array(traders.enumerated()), id: \.element.id) { rank, trader in
                    Button { openTrader = trader.owner } label: { HStack(spacing: 12) {
                        Text("\(rank + 1)")
                            .font(.system(size: 14, weight: .bold, design: .rounded).monospacedDigit())
                            .foregroundStyle(DeskColor.nightMuted.color)
                            .frame(width: 22, alignment: .leading)
                        TraderAvatar(address: trader.owner, size: 34)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(trader.owner.prefix(4) + "…" + trader.owner.suffix(4))
                                .font(.system(size: 15, weight: .semibold, design: .monospaced))
                            Text("\(TraderFormat.compact(trader.volume)) traded")
                                .font(.system(size: 12, weight: .medium, design: .rounded).monospacedDigit())
                                .foregroundStyle(DeskColor.nightMuted.color)
                        }
                        Spacer(minLength: 8)
                        Text((trader.pnl >= 0 ? "+" : "−") + TraderFormat.compact(abs(trader.pnl)))
                            .font(.system(size: 15, weight: .bold, design: .rounded).monospacedDigit())
                            .foregroundStyle(trader.pnl >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
                        Image(systemName: "chevron.right")
                            .font(.system(size: 11, weight: .bold))
                            .foregroundStyle(DeskColor.nightMuted.color)
                    }
                    .frame(height: 56)
                    .contentShape(Rectangle()) }
                    .buttonStyle(.plain)
                }
            }
        } else if detail != nil {
            ContentUnavailableView("No trades yet this week", systemImage: "person.3", description: Text("Jupiter's weekly board starts fresh on Monday."))
        } else {
            loadingRows
        }
    }

    private var loadingRows: some View {
        VStack(spacing: 18) {
            SkeletonRow(widthFraction: 0.88)
            SkeletonRow(widthFraction: 0.64)
            SkeletonRow(widthFraction: 0.76)
        }
        .padding(.vertical, 12)
    }

    private var stats: some View {
        VStack(alignment: .leading, spacing: 12) {
            ValueRow(label: "24h high", value: market?.high.map(SolanaPerpFormat.price) ?? "—")
            ValueRow(label: "24h low", value: market?.low.map(SolanaPerpFormat.price) ?? "—")
            ValueRow(label: "24h volume", value: market?.volume.map { TraderFormat.compact($0) } ?? "—")
            ValueRow(label: "Leverage", value: "Up to \(Int(account.maxLeverage))x")
            ValueRow(label: "Opening fee", value: "0.06% of size")
            ValueRow(label: "Smallest trade", value: "$\(Int(account.minimum))")
            ValueRow(label: "Venue", value: "Jupiter Perps, Solana")
        }
        .padding(16)
        .deskGlass(in: RoundedRectangle(cornerRadius: 22, style: .continuous))
    }

    private var tradeBar: some View {
        HStack(spacing: 10) {
            tradeButton(long: false)
            tradeButton(long: true)
        }
        .padding(.horizontal, 20)
        .padding(.top, 12)
        .padding(.bottom, 10)
        .background {
            Color.black
                .overlay(alignment: .top) {
                    LinearGradient(colors: [.black.opacity(0), .black], startPoint: .top, endPoint: .bottom)
                        .frame(height: 30)
                        .offset(y: -30)
                }
                .ignoresSafeArea()
        }
    }

    private func tradeButton(long: Bool) -> some View {
        Button { ticket = long } label: {
            Text(long ? "Long" : "Short")
                .font(.system(size: 17, weight: .bold, design: .rounded))
                .foregroundStyle(long ? DeskColor.rise.color : DeskColor.fall.color)
                .frame(maxWidth: .infinity)
                .frame(height: 52)
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .deskGlass(interactive: true, in: Capsule())
    }

    private func close(_ position: SolanaPerpPosition) {
        guard working == nil else { return }
        acting = position.id
        working = app.isTradingSessionOpen ? "Working…" : "Confirm with Face ID"
        problem = nil
        Task {
            do {
                let received = try await account.close(position, model: app) { working = $0 }
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                withAnimation(.snappy) { said = String(format: "$%.2f back in your balance", received ?? position.value) }
                Task { try? await Task.sleep(for: .seconds(4)); withAnimation(.easeOut) { said = nil } }
            } catch {
                problem = PredictionsAccount.sentence(for: error)
            }
            working = nil
            acting = nil
        }
    }
}

/// The chart and the row under it, as their own view: a price tick moves the newest candle and
/// redraws this, not the page around it.
private struct SolanaPerpChartSection: View {
    let chart: SolanaPerpChart
    let guides: [PriceGuide]
    let readout: ChartReadout
    let onScrub: (Bool) -> Void
    @ChartModeChoice(default: .candles) private var mode

    var body: some View {
        VStack(spacing: 14) {
            PriceChart(candles: chart.candles, mode: mode, span: chart.series.span, guides: guides,
                       loading: chart.candles.isEmpty && !chart.failed, emptyText: "The price above is live; the chart will be back shortly.",
                       readout: readout, onScrub: onScrub)
                .frame(height: 260)
                .overlay(alignment: .bottom) { Divider().overlay(Color.white.opacity(0.12)) }
            ChartRail(series: SolanaPerpChart.series, more: SolanaPerpChart.more, selection: chart.series.id, mode: $mode) { item in
                chart.series = item
            }
        }
        #if DEBUG
        .task { if let asked = ChartSeries.rehearsed(in: SolanaPerpChart.series + SolanaPerpChart.more) { chart.series = asked } }
        #endif
    }
}
