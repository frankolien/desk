import Charts
import DeskUI
import SwiftUI

/// Up or Down: will a coin end a short window (5 or 15 minutes) at or above where it started?
/// Polymarket runs one market per window, back to back, and settles each on Chainlink's price,
/// which this screen draws live from the same feed.

enum UpDownCoin: String, CaseIterable, Identifiable {
    case btc, eth, sol, xrp
    var id: String { rawValue }
    var symbol: String { rawValue.uppercased() }
    /// Polymarket's name for the coin's Chainlink feed.
    var feed: String { "\(rawValue)/usd" }
}

enum UpDownWindow: String, CaseIterable, Identifiable {
    case five = "5m", fifteen = "15m"
    var id: String { rawValue }
    var label: String { self == .five ? "5 min" : "15 min" }
}

struct UpDownRound: Decodable, Equatable {
    struct Side: Decodable, Equatable { let label: String; let price: Double; let token: String }
    let id: String
    let symbol: String
    let window: String
    let start: Double
    let end: Double
    let priceToBeat: Double?
    let volume: Double
    let up: Side
    let down: Side
    let past: [String]
    let rules: String

    var startDate: Date { Date(timeIntervalSince1970: start) }
    var endDate: Date { Date(timeIntervalSince1970: end) }
}

/// Chainlink's price for one coin, second by second, from Polymarket's public live-data socket.
/// The first message carries about the last minute; updates follow once a second.
@MainActor @Observable
final class ChainlinkFeed {
    struct Point: Equatable { let time: Date; let price: Double }

    private(set) var points: [Point] = []
    private var task: URLSessionWebSocketTask?
    private var symbol: String?
    private var generation = 0

    var latest: Point? { points.last }

    func follow(_ feed: String) {
        guard feed != symbol else { return }
        symbol = feed
        points = []
        connect()
    }

    func stop() {
        generation += 1
        task?.cancel(with: .goingAway, reason: nil)
        task = nil
        symbol = nil
    }

    /// The price as close to `date` as the feed has it, for a window whose price to beat
    /// couldn't be read.
    func price(at date: Date) -> Double? {
        points.first { $0.time >= date }?.price
    }

    private func connect() {
        generation += 1
        let mine = generation
        task?.cancel(with: .goingAway, reason: nil)
        guard let symbol, let url = URL(string: "wss://ws-live-data.polymarket.com") else { return }
        let task = URLSession.shared.webSocketTask(with: url)
        self.task = task
        task.resume()
        let filter = "{\"symbol\":\"\(symbol)\"}"
        let subscribe: [String: Any] = ["action": "subscribe", "subscriptions": [["topic": "crypto_prices_chainlink", "type": "*", "filters": filter]]]
        if let data = try? JSONSerialization.data(withJSONObject: subscribe), let text = String(data: data, encoding: .utf8) {
            task.send(.string(text)) { _ in }
        }
        Task { await self.receive(task, generation: mine) }
    }

    private func receive(_ task: URLSessionWebSocketTask, generation mine: Int) async {
        while mine == generation {
            guard let message = try? await task.receive() else {
                try? await Task.sleep(for: .seconds(2))
                if mine == generation { connect() }
                return
            }
            guard case .string(let text) = message, let data = text.data(using: .utf8), !data.isEmpty,
                  let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let payload = object["payload"] as? [String: Any] else { continue }
            if let backfill = payload["data"] as? [[String: Any]] {
                let earlier = backfill.compactMap(Self.point)
                points = (earlier + points).sorted { $0.time < $1.time }.uniqued()
            } else if let point = Self.point(payload) {
                if let last = points.last, point.time <= last.time { continue }
                points.append(point)
            }
            if points.count > 1_500 { points.removeFirst(points.count - 1_500) }
        }
    }

    private static func point(_ raw: [String: Any]) -> Point? {
        guard let stamp = raw["timestamp"] as? Double, let value = raw["value"] as? Double else { return nil }
        return Point(time: Date(timeIntervalSince1970: stamp / 1000), price: value)
    }
}

private extension Array where Element == ChainlinkFeed.Point {
    func uniqued() -> [Element] {
        var seen = Set<Date>()
        return filter { seen.insert($0.time).inserted }
    }
}

@MainActor @Observable
final class UpDownModel {
    var coin: UpDownCoin = .btc { didSet { if coin != oldValue { restart() } } }
    var window: UpDownWindow = .five { didSet { if window != oldValue { restart() } } }
    private(set) var round: UpDownRound?
    private(set) var failed = false
    let feed = ChainlinkFeed()

    /// The price the window has to beat: Polymarket's, or the feed's first price in the window.
    var priceToBeat: Double? {
        guard let round else { return nil }
        return round.priceToBeat ?? feed.price(at: round.startDate)
    }

    func restart() {
        round = nil
        failed = false
        feed.follow(coin.feed)
        Task { await load() }
    }

    func load() async {
        let asked = (coin, window)
        do {
            let next = try await PredictionAPI.upDown(coin: coin, window: window)
            guard asked == (coin, window) else { return }
            round = next
            failed = false
        } catch {
            guard asked == (coin, window) else { return }
            failed = round == nil
        }
    }

    /// Odds every few seconds, and the next window as soon as this one ends.
    func run() async {
        feed.follow(coin.feed)
        if round == nil { await load() }
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(3))
            await load()
        }
    }
}

// MARK: - Screen

struct UpDownScreen: View {
    @State private var model = UpDownModel()
    @State private var pick: UpDownRound.Side?
    @State private var showsRules = false

    var body: some View {
        ScrollView(showsIndicators: false) {
            VStack(alignment: .leading, spacing: 18) {
                pickers
                if let round = model.round {
                    header(round)
                    facts(round)
                    UpDownChart(points: chartPoints(round), priceToBeat: model.priceToBeat, end: round.endDate)
                        .frame(height: 230)
                    prediction(round)
                    yourBets
                } else if model.failed {
                    ContentUnavailableView("This market isn't open right now",
                                           systemImage: "clock.arrow.circlepath",
                                           description: Text("A new window opens every few minutes. Try again shortly."))
                        .padding(.top, 60)
                } else {
                    ProgressView().tint(.white).frame(maxWidth: .infinity).padding(.top, 120)
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 40)
        }
        .background(Color.black.ignoresSafeArea())
        .foregroundStyle(.white)
        .navigationTitle("Up or Down")
        .navigationBarTitleDisplayMode(.inline)
        .preferredColorScheme(.dark)
        .task { await model.run() }
        .onDisappear { model.feed.stop() }
        .sheet(item: $pick) { side in
            if let round = model.round {
                UpDownTicketSheet(round: round, side: side, isUp: side == round.up)
                    .presentationDetents([.medium])
                    .presentationDragIndicator(.visible)
            }
        }
        .sheet(isPresented: $showsRules) {
            NavigationStack {
                ScrollView {
                    Text(model.round?.rules ?? "")
                        .font(.system(size: 15, weight: .medium, design: .rounded))
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(20)
                }
                .navigationTitle("Rules")
                .navigationBarTitleDisplayMode(.inline)
            }
            .presentationDetents([.medium, .large])
            .preferredColorScheme(.dark)
        }
    }

    private var pickers: some View {
        HStack(spacing: 10) {
            Picker("Coin", selection: $model.coin) {
                ForEach(UpDownCoin.allCases) { Text($0.symbol).tag($0) }
            }
            .pickerStyle(.segmented)
            Picker("Window", selection: $model.window) {
                ForEach(UpDownWindow.allCases) { Text($0.rawValue).tag($0) }
            }
            .pickerStyle(.segmented)
            .frame(width: 110)
        }
        .padding(.top, 6)
    }

    private func header(_ round: UpDownRound) -> some View {
        HStack(spacing: 14) {
            MarketTokenLogo(symbol: round.symbol, size: 52)
            VStack(alignment: .leading, spacing: 3) {
                Text("\(round.symbol) Up or Down \(model.window.rawValue)")
                    .font(.system(size: 19, weight: .bold, design: .rounded))
                Text(Self.span(round))
                    .font(.system(size: 14, weight: .medium, design: .rounded))
                    .foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
            TimelineView(.periodic(from: .now, by: 1)) { context in
                let left = max(0, round.endDate.timeIntervalSince(context.date))
                VStack(alignment: .trailing, spacing: 2) {
                    Text(left > 0 ? Self.clock(left) : "Settling")
                        .font(.system(size: 20, weight: .bold, design: .rounded).monospacedDigit())
                    Text("ends in")
                        .font(.system(size: 11, weight: .semibold, design: .rounded))
                        .foregroundStyle(.secondary)
                }
            }
        }
    }

    private func facts(_ round: UpDownRound) -> some View {
        let beat = model.priceToBeat
        let now = model.feed.latest?.price
        let gap = beat.flatMap { b in now.map { $0 - b } }
        return VStack(alignment: .leading, spacing: 9) {
            factRow("Price to beat") {
                Text(beat.map(Self.usd) ?? "—").monospacedDigit()
            }
            factRow("Current price") {
                HStack(spacing: 8) {
                    Text(now.map(Self.usd) ?? "—").monospacedDigit()
                    if let gap, let beat, beat > 0 {
                        Text("\(gap >= 0 ? "▲" : "▼") \(Self.usd(abs(gap))) (\(Int((abs(gap) / beat * 10_000).rounded())) bps)")
                            .monospacedDigit()
                            .foregroundStyle(gap >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
                    }
                }
            }
            factRow("Past results") {
                HStack(spacing: 7) {
                    ForEach(Array(round.past.enumerated()), id: \.offset) { _, result in
                        Image(systemName: result == "up" ? "arrowtriangle.up.fill" : "arrowtriangle.down.fill")
                            .font(.system(size: 12))
                            .foregroundStyle(result == "up" ? DeskColor.rise.color : DeskColor.fall.color)
                    }
                    if round.past.isEmpty { Text("—") }
                }
            }
        }
        .font(.system(size: 15, weight: .semibold, design: .rounded))
    }

    private func factRow<Value: View>(_ title: String, @ViewBuilder value: () -> Value) -> some View {
        HStack(spacing: 0) {
            Text(title).foregroundStyle(.secondary).frame(width: 122, alignment: .leading)
            value()
            Spacer(minLength: 0)
        }
    }

    private func prediction(_ round: UpDownRound) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Make your prediction").font(.system(size: 17, weight: .bold, design: .rounded))
                Spacer()
                Button { showsRules = true } label: {
                    Label("Rules", systemImage: "info.circle").labelStyle(.titleAndIcon)
                }
                .font(.system(size: 14, weight: .semibold, design: .rounded))
                .foregroundStyle(.secondary)
            }
            HStack(spacing: 10) {
                sideButton(round.up, title: "Up", tint: DeskColor.rise.color)
                sideButton(round.down, title: "Down", tint: DeskColor.fall.color)
            }
        }
    }

    private func sideButton(_ side: UpDownRound.Side, title: String, tint: Color) -> some View {
        Button { pick = side } label: {
            Text("\(title)  \(Self.cents(side.price))")
                .font(.system(size: 17, weight: .bold, design: .rounded).monospacedDigit())
                .foregroundStyle(tint)
                .frame(maxWidth: .infinity)
                .frame(height: 52)
                .background(tint.opacity(0.16), in: Capsule())
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
    }

    private var yourBets: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Your bets").font(.system(size: 17, weight: .bold, design: .rounded))
            VStack(spacing: 6) {
                Image(systemName: "chart.line.uptrend.xyaxis")
                    .font(.system(size: 28))
                    .foregroundStyle(.secondary)
                Text("No bets yet").font(.system(size: 15, weight: .semibold, design: .rounded))
                Text("Betting in AUSD opens soon.")
                    .font(.system(size: 13, weight: .medium, design: .rounded))
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 28)
        }
        .padding(.top, 6)
    }

    private func chartPoints(_ round: UpDownRound) -> [ChainlinkFeed.Point] {
        let since = round.startDate
        let inWindow = model.feed.points.filter { $0.time >= since }
        return inWindow.count >= 2 ? inWindow : model.feed.points
    }

    static func usd(_ value: Double) -> String {
        let digits = value < 10 ? 4 : 2
        return "$" + value.formatted(.number.precision(.fractionLength(digits)))
    }

    static func cents(_ price: Double) -> String {
        let cents = price * 100
        return cents < 1 ? String(format: "%.1f¢", cents) : "\(Int(cents.rounded()))¢"
    }

    static func clock(_ seconds: TimeInterval) -> String {
        let total = Int(seconds.rounded(.up))
        return String(format: "%d:%02d", total / 60, total % 60)
    }

    static func span(_ round: UpDownRound) -> String {
        let day = round.startDate.formatted(.dateTime.day().month(.abbreviated))
        let from = round.startDate.formatted(date: .omitted, time: .shortened)
        let to = round.endDate.formatted(date: .omitted, time: .shortened)
        return "\(day) · \(from) – \(to)"
    }
}

extension UpDownRound.Side: Identifiable { var id: String { token } }

/// The live price since the window opened, with the price to beat as a dashed line. The axis
/// always includes that line, so it's clear at a glance which side is winning.
struct UpDownChart: View {
    let points: [ChainlinkFeed.Point]
    let priceToBeat: Double?
    let end: Date

    private var winning: Bool {
        guard let last = points.last?.price, let priceToBeat else { return true }
        return last >= priceToBeat
    }

    private var domain: ClosedRange<Double> {
        let prices = points.map(\.price) + (priceToBeat.map { [$0] } ?? [])
        guard let low = prices.min(), let high = prices.max() else { return 0...1 }
        let pad = max((high - low) * 0.15, high * 0.0002)
        return (low - pad)...(high + pad)
    }

    var body: some View {
        let tint = winning ? DeskColor.rise.color : DeskColor.fall.color
        let floor = domain.lowerBound
        Chart {
            ForEach(points, id: \.time) { point in
                AreaMark(x: .value("Time", point.time), yStart: .value("Floor", floor), yEnd: .value("Price", point.price))
                    .foregroundStyle(LinearGradient(colors: [tint.opacity(0.28), tint.opacity(0.02)], startPoint: .top, endPoint: .bottom))
                LineMark(x: .value("Time", point.time), y: .value("Price", point.price))
                    .foregroundStyle(tint)
                    .lineStyle(StrokeStyle(lineWidth: 2))
            }
            if let priceToBeat {
                RuleMark(y: .value("Price to beat", priceToBeat))
                    .foregroundStyle(.white.opacity(0.45))
                    .lineStyle(StrokeStyle(lineWidth: 1, dash: [4, 4]))
                    .annotation(position: .top, alignment: .leading, spacing: 3) {
                        Text("Price to beat")
                            .font(.system(size: 10, weight: .bold, design: .rounded))
                            .foregroundStyle(.white.opacity(0.6))
                    }
            }
            if let last = points.last {
                PointMark(x: .value("Time", last.time), y: .value("Price", last.price))
                    .foregroundStyle(tint)
                    .symbolSize(70)
            }
        }
        .chartYScale(domain: domain)
        .chartXAxis(.hidden)
        .chartYAxis {
            AxisMarks(position: .trailing, values: .automatic(desiredCount: 4)) { value in
                AxisValueLabel {
                    if let price = value.as(Double.self) {
                        Text(UpDownScreen.usd(price)).font(.system(size: 11, weight: .medium, design: .rounded))
                    }
                }
            }
        }
        .overlay {
            if points.count < 2 {
                ProgressView().tint(.white)
            }
        }
    }
}

/// A stake on one side, priced in AUSD. Placing it waits on trading.
struct UpDownTicketSheet: View {
    let round: UpDownRound
    let side: UpDownRound.Side
    let isUp: Bool
    @State private var stake: Double = 10

    private var tint: Color { isUp ? DeskColor.rise.color : DeskColor.fall.color }
    private var payout: Double { side.price > 0 ? stake / side.price : 0 }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack(spacing: 12) {
                MarketTokenLogo(symbol: round.symbol, size: 42)
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(round.symbol) \(isUp ? "Up" : "Down")")
                        .font(.system(size: 18, weight: .bold, design: .rounded))
                        .foregroundStyle(tint)
                    Text(UpDownScreen.span(round))
                        .font(.system(size: 13, weight: .medium, design: .rounded))
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Text(UpDownScreen.cents(side.price))
                    .font(.system(size: 20, weight: .bold, design: .rounded).monospacedDigit())
            }

            Picker("Stake", selection: $stake) {
                ForEach([5.0, 10, 25, 100], id: \.self) { Text("\(Int($0)) AUSD").tag($0) }
            }
            .pickerStyle(.segmented)

            VStack(spacing: 10) {
                row("Pays if \(isUp ? "Up" : "Down") wins", String(format: "%.2f AUSD", payout))
                row("Profit", String(format: "+%.2f AUSD", max(0, payout - stake)))
            }
            .padding(16)
            .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 18, style: .continuous))

            Text("Settles on Chainlink's \(round.symbol) price when the window ends. Before fees, at the price right now.")
                .font(.system(size: 12, weight: .medium, design: .rounded))
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)

            Text("Betting opens soon")
                .font(.system(size: 16, weight: .bold, design: .rounded))
                .foregroundStyle(.white.opacity(0.45))
                .frame(maxWidth: .infinity)
                .frame(height: 54)
                .background(Color.white.opacity(0.1), in: Capsule())
        }
        .padding(24)
        .foregroundStyle(.white)
        .preferredColorScheme(.dark)
    }

    private func row(_ title: String, _ value: String) -> some View {
        HStack {
            Text(title).foregroundStyle(.secondary)
            Spacer()
            Text(value).monospacedDigit()
        }
        .font(.system(size: 14, weight: .semibold, design: .rounded))
    }
}

/// The way into Up or Down from Markets: a wide card in the predictions strip.
struct UpDownEntryCard: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: -8) {
                ForEach([UpDownCoin.btc, .eth, .sol]) { coin in
                    MarketTokenLogo(symbol: coin.symbol, size: 30)
                }
            }
            VStack(alignment: .leading, spacing: 3) {
                Text("Up or Down")
                    .font(.system(size: 17, weight: .bold, design: .rounded))
                Text("Bitcoin in 5 minutes?")
                    .font(.system(size: 13, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
                    .lineLimit(1)
            }
            HStack(spacing: 6) {
                Image(systemName: "bolt.fill").font(.system(size: 11))
                Text("New window every 5 min").font(.system(size: 12, weight: .bold, design: .rounded))
            }
            .foregroundStyle(DeskColor.action.color)
        }
        .padding(14)
        .frame(width: 230, alignment: .topLeading)
        .background(Color.white.opacity(0.07), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 22, style: .continuous).stroke(DeskColor.action.color.opacity(0.35)))
        .foregroundStyle(.white)
    }
}
