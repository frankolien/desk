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
    struct Side: Decodable, Equatable { let label: String; var price: Double; let token: String; var past: Past? = nil }
    /// Of the sides seen at this price with this much of a window left, how many won.
    struct Past: Decodable, Equatable { let won: Int; let of: Int; let rate: Double }
    let id: String
    /// The market a bet names. Missing from an API that can't take bets yet.
    let market: String?
    let symbol: String
    let window: String
    let start: Double
    let end: Double
    let priceToBeat: Double?
    let volume: Double
    var up: Side
    var down: Side
    let past: [String]
    let rules: String

    var startDate: Date { Date(timeIntervalSince1970: start) }
    var endDate: Date { Date(timeIntervalSince1970: end) }
}

/// One coin's price, second by second, for the race on screen.
///
/// Chainlink first, from Polymarket's public live-data socket: it's the price the round settles
/// on. From 30 Nov 2026 Polymarket may ask for a Chainlink key there, so when Chainlink stays
/// quiet the feed falls back to Hyperliquid's best bid and ask, which runs a steady 7 to 11 basis
/// points above Chainlink. Each round's price to beat (Chainlink's, from Polymarket) measures
/// that gap and the feed takes it off. Backtested on 890 past rounds, the corrected price named
/// the winner 94% (5 min) to 98% (15 min) of the time, missing only when a round ended within
/// about $10 of its line, so it is shown as approximate.
@MainActor @Observable
final class UpDownFeed {
    struct Point: Equatable { let time: Date; let price: Double }
    enum Source: Equatable { case chainlink, approximate }

    private(set) var points: [Point] = []
    /// The part of the round from before the screen was open; see `fill(start:beat:)`.
    private(set) var rough: [Point] = []
    private var filled: String?
    private(set) var source: Source = .chainlink
    private var symbol: String?
    private var generation = 0
    private var task: URLSessionWebSocketTask?
    /// Hyperliquid's mid, before the gap to Chainlink is taken off.
    private var raw: [Point] = []
    /// Hyperliquid's price less Chainlink's, measured at the last round's start.
    private var offset: Double?
    private var calibrated: Date?

    var latest: Point? { points.last }

    /// The average of the prices heard between two moments, or nil when none were.
    func average(from start: Date, to end: Date) -> Double? {
        let within = points.filter { $0.time >= start && $0.time <= end }
        return within.isEmpty ? nil : within.map(\.price).reduce(0, +) / Double(within.count)
    }
    var isApproximate: Bool { source == .approximate }

    /// The average of the last minute's prices: these markets settle on a 60-second average,
    /// so near the end this, not the last tick, is what decides the window.
    var minuteAverage: Double? {
        guard let last = points.last else { return nil }
        let recent = points.filter { $0.time > last.time.addingTimeInterval(-60) }
        return recent.isEmpty ? nil : recent.map(\.price).reduce(0, +) / Double(recent.count)
    }

    /// How near the line the approximate price can't call it: 3 basis points (about $19 on
    /// BTC), past the largest gaps to Chainlink measured live and the backtest's misses.
    func tooClose(_ gap: Double, beat: Double) -> Bool { isApproximate && abs(gap) < beat * 0.000_3 }

    func follow(_ feed: String) {
        guard feed != symbol else { return }
        symbol = feed
        points = []
        rough = []
        filled = nil
        raw = []
        offset = nil
        calibrated = nil
        source = .chainlink
        connect()
    }

    func stop() {
        generation += 1
        task?.cancel(with: .goingAway, reason: nil)
        task = nil
        symbol = nil
    }

    /// The price as close to `date` as the feed has it, for a window whose price to beat
    /// couldn't be read. Only Chainlink's own price will do for that.
    func price(at date: Date) -> Double? {
        isApproximate ? nil : points.first { $0.time >= date }?.price
    }

    /// Lines the approximate price up with Chainlink's using a round's price to beat: the
    /// 60-second average of Chainlink's price up to `start`.
    func calibrate(beat: Double, start: Date) {
        guard isApproximate, beat > 0, calibrated != start else { return }
        calibrated = start
        let before = raw.filter { $0.time >= start.addingTimeInterval(-60) && $0.time < start }
        if before.count >= 20 {
            apply(offset: before.map(\.price).reduce(0, +) / Double(before.count) - beat)
            return
        }
        let mine = generation, coin = hyperliquidCoin
        Task {
            guard let average = await Self.minuteBefore(start, coin: coin), mine == generation else { return }
            apply(offset: average - beat)
        }
    }

    /// Chainlink's price is only heard from now on, and for the last minute. The part of a
    /// round before that is another market's minute prices, moved to pass exactly through the
    /// two prices that are known: the price to beat at `start`, and the first price heard.
    /// The chart draws it fainter than the line it leads into.
    func fill(start: Date, beat: Double) {
        guard source == .chainlink, beat > 0 else { return }
        let lead = start.addingTimeInterval(-90)
        guard let first = points.first(where: { $0.time >= lead }) else { return }
        let key = "\(start.timeIntervalSince1970):\(first.time.timeIntervalSince1970)"
        guard key != filled else { return }
        filled = key
        // Everything since the round opened was heard: nothing to fill.
        guard first.time > start.addingTimeInterval(2) else { rough = []; return }
        let mine = generation, coin = hyperliquidCoin
        Task {
            let prices = await Self.opensAndCloses(coin: coin, since: start.addingTimeInterval(-120))
            guard mine == generation, filled == key, source == .chainlink,
                  let atStart = Self.value(of: prices, at: start), let atFirst = Self.value(of: prices, at: first.time) else { return }
            let offStart = beat - atStart, offFirst = first.price - atFirst
            let span = first.time.timeIntervalSince(start)
            let between = prices.filter { $0.time > start && $0.time < first.time.addingTimeInterval(-1) }
            rough = [Point(time: start, price: beat)] + between.map { point in
                Point(time: point.time, price: point.price + offStart + (offFirst - offStart) * point.time.timeIntervalSince(start) / span)
            }
        }
    }

    /// The price at `date` on the straight line between the two points either side of it.
    nonisolated private static func value(of points: [Point], at date: Date) -> Double? {
        guard let first = points.first, let last = points.last, date >= first.time else { return nil }
        if date >= last.time { return last.price }
        for (before, after) in zip(points, points.dropFirst()) where date >= before.time && date <= after.time {
            let length = after.time.timeIntervalSince(before.time)
            return length > 0 ? before.price + (after.price - before.price) * date.timeIntervalSince(before.time) / length : before.price
        }
        return nil
    }

    private var hyperliquidCoin: String { (symbol ?? "btc/usd").split(separator: "/").first.map { $0.uppercased() } ?? "BTC" }

    private func apply(offset: Double) {
        self.offset = offset
        points = raw.map { Point(time: $0.time, price: $0.price - offset) }
    }

    // MARK: Chainlink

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
        Task { await self.watch(generation: mine) }
    }

    /// Falls back once Chainlink has said nothing for a while: 8 seconds from the start, or
    /// 20 seconds after it was last heard.
    private func watch(generation mine: Int) async {
        let started = Date.now
        while mine == generation, source == .chainlink {
            try? await Task.sleep(for: .seconds(2))
            guard mine == generation, source == .chainlink else { return }
            let quiet = points.last.map { Date.now.timeIntervalSince($0.time) > 20 } ?? (Date.now.timeIntervalSince(started) > 8)
            #if DEBUG
            let forced = ProcessInfo.processInfo.arguments.contains("-updown-approximate")
            #else
            let forced = false
            #endif
            if quiet || forced { fallBack() }
        }
    }

    private func receive(_ task: URLSessionWebSocketTask, generation mine: Int) async {
        while mine == generation, source == .chainlink {
            guard let message = try? await task.receive() else {
                try? await Task.sleep(for: .seconds(2))
                if mine == generation, source == .chainlink { connect() }
                return
            }
            guard source == .chainlink else { return }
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

    // MARK: Hyperliquid

    private func fallBack() {
        generation += 1
        let mine = generation
        task?.cancel(with: .goingAway, reason: nil)
        source = .approximate
        points = []
        rough = []
        filled = nil
        raw = []
        offset = nil
        calibrated = nil
        let coin = hyperliquidCoin
        Task {
            // The last quarter hour in minutes, so the chart has a line before ticks arrive.
            let history = await Self.minutes(coin: coin, since: Date.now.addingTimeInterval(-16 * 60))
            guard mine == generation else { return }
            raw = (history + raw).sorted { $0.time < $1.time }.uniqued()
            if let offset { apply(offset: offset) }
        }
        listen(coin: coin, generation: mine)
    }

    private func listen(coin: String, generation mine: Int) {
        guard let url = URL(string: "wss://api.hyperliquid.xyz/ws") else { return }
        let task = URLSession.shared.webSocketTask(with: url)
        self.task = task
        task.resume()
        task.send(.string("{\"method\":\"subscribe\",\"subscription\":{\"type\":\"bbo\",\"coin\":\"\(coin)\"}}")) { _ in }
        Task {
            while mine == generation {
                try? await Task.sleep(for: .seconds(30))
                task.send(.string("{\"method\":\"ping\"}")) { _ in }
            }
        }
        Task {
            while mine == generation {
                guard let message = try? await task.receive() else {
                    try? await Task.sleep(for: .seconds(2))
                    if mine == generation { listen(coin: coin, generation: mine) }
                    return
                }
                guard case .string(let text) = message, let point = Self.mid(text) else { continue }
                while let last = raw.last, last.time > point.time { raw.removeLast() }
                while let last = points.last, last.time > point.time { points.removeLast() }
                // Several quotes a second; one point a second, like Chainlink's.
                if let last = raw.last, Int(last.time.timeIntervalSince1970) == Int(point.time.timeIntervalSince1970) {
                    raw[raw.count - 1] = point
                    if let offset, !points.isEmpty { points[points.count - 1] = Point(time: point.time, price: point.price - offset) }
                } else {
                    raw.append(point)
                    if let offset { points.append(Point(time: point.time, price: point.price - offset)) }
                }
                if raw.count > 1_500 { raw.removeFirst(raw.count - 1_500) }
                if points.count > 1_500 { points.removeFirst(points.count - 1_500) }
            }
        }
    }

    nonisolated private static func mid(_ text: String) -> Point? {
        guard let data = text.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any], object["channel"] as? String == "bbo",
              let body = object["data"] as? [String: Any], let time = body["time"] as? Double,
              let sides = body["bbo"] as? [[String: Any]], sides.count == 2,
              let bid = (sides[0]["px"] as? String).flatMap(Double.init), let ask = (sides[1]["px"] as? String).flatMap(Double.init) else { return nil }
        return Point(time: Date(timeIntervalSince1970: time / 1000), price: (bid + ask) / 2)
    }

    /// Hyperliquid's one-minute candles since `since`, each as its open and close averaged.
    nonisolated private static func minutes(coin: String, since: Date, until: Date = .now) async -> [Point] {
        guard let url = URL(string: "https://api.hyperliquid.xyz/info") else { return [] }
        var request = URLRequest(url: url, timeoutInterval: 8)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let body: [String: Any] = ["type": "candleSnapshot", "req": ["coin": coin, "interval": "1m",
                                   "startTime": Int(since.timeIntervalSince1970 * 1000), "endTime": Int(until.timeIntervalSince1970 * 1000)]]
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        guard let (data, _) = try? await URLSession.shared.data(for: request),
              let candles = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else { return [] }
        // A minute still running would sit ahead of the live ticks; only finished ones.
        let finished = Date.now.timeIntervalSince1970 - 60
        return candles.compactMap { candle in
            guard let start = candle["t"] as? Double, start / 1000 <= finished, let open = (candle["o"] as? String).flatMap(Double.init),
                  let close = (candle["c"] as? String).flatMap(Double.init) else { return nil }
            return Point(time: Date(timeIntervalSince1970: start / 1000 + 30), price: (open + close) / 2)
        }
    }

    /// Hyperliquid's one-minute candles since `since` as a price at each minute's open and
    /// close, the minute still running included.
    nonisolated private static func opensAndCloses(coin: String, since: Date) async -> [Point] {
        guard let url = URL(string: "https://api.hyperliquid.xyz/info") else { return [] }
        var request = URLRequest(url: url, timeoutInterval: 8)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let body: [String: Any] = ["type": "candleSnapshot", "req": ["coin": coin, "interval": "1m",
                                   "startTime": Int(since.timeIntervalSince1970 * 1000), "endTime": Int(Date.now.timeIntervalSince1970 * 1000)]]
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        guard let (data, _) = try? await URLSession.shared.data(for: request),
              let candles = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else { return [] }
        var prices: [Date: Double] = [:]
        for candle in candles {
            guard let opened = candle["t"] as? Double, let open = (candle["o"] as? String).flatMap(Double.init),
                  let close = (candle["c"] as? String).flatMap(Double.init) else { continue }
            prices[Date(timeIntervalSince1970: opened / 1000)] = open
            prices[Date(timeIntervalSince1970: opened / 1000 + 60)] = close
        }
        return prices.map { Point(time: $0.key, price: $0.value) }.sorted { $0.time < $1.time }
    }

    /// Hyperliquid's average over the minute before `start`, from its one-minute candle.
    nonisolated private static func minuteBefore(_ start: Date, coin: String) async -> Double? {
        let candles = await minutes(coin: coin, since: start.addingTimeInterval(-60), until: start.addingTimeInterval(-1))
        return candles.last?.price
    }
}

private extension Array where Element == UpDownFeed.Point {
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
    let feed = UpDownFeed()
    /// Up and Down's prices from the market's book as it changes.
    let odds = UpDownOdds()

    /// The price the window has to beat: Polymarket's, or the feed's first price in the window.
    var priceToBeat: Double? {
        guard let round else { return nil }
        // Polymarket publishes the opening price a few seconds into a round, as 0 until then.
        let published = round.priceToBeat.flatMap { $0 > 0 ? $0 : nil }
        return published ?? feed.price(at: round.startDate).flatMap { $0 > 0 ? $0 : nil }
    }

    func restart() {
        round = nil
        odds.stop()
        failed = false
        feed.follow(coin.feed)
        Task { await load() }
    }

    func load() async {
        let asked = (coin, window)
        do {
            var next = try await PredictionAPI.upDown(coin: coin, window: window)
            guard asked == (coin, window) else { return }
            // While the book is being heard, its prices are newer than this read's.
            if let shown = round, shown.id == next.id, let heard = odds.heard, Date.now.timeIntervalSince(heard) < 6 {
                next.up.price = shown.up.price
                next.down.price = shown.down.price
            }
            round = next
            odds.onPrices = { [weak self] up, down in
                guard let self, self.round != nil else { return }
                if let up { self.round?.up.price = up }
                if let down { self.round?.down.price = down }
            }
            odds.follow(up: next.up.token, down: next.down.token)
            failed = false
            if let beat = next.priceToBeat, beat > 0 { feed.calibrate(beat: beat, start: next.startDate) }
            if let beat = priceToBeat, beat > 0 { feed.fill(start: next.startDate, beat: beat) }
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
    let app: AppModel
    /// The coin it opens on; the page's own picker changes it after.
    var coin: UpDownCoin = .btc
    @State private var model = UpDownModel()
    @State private var pick: UpDownRound.Side?
    @State private var showsRules = false
    @State private var showsTopUp = false
    @State private var showsCashOut = false
    /// A win the person just made, celebrated once over the page.
    @State private var celebrating: Double?
    /// A short line at the top once money lands back in the balance.
    @State private var landed: String?

    private var account: PredictionsAccount { .shared }

    @Environment(\.duoPosture) private var duoPosture

    var body: some View {
        DuoPages {
            racePage
        } second: {
            consolePage
        } compact: {
            ScrollView(showsIndicators: false) {
                VStack(alignment: .leading, spacing: 18) {
                    pickers
                    if let round = model.round {
                        header(round)
                        VStack(alignment: .leading, spacing: 8) {
                            priceBoard(round)
                            approximateNote
                        }
                        UpDownChart(points: model.feed.points, rough: model.feed.rough, priceToBeat: model.priceToBeat,
                                    start: round.startDate, end: round.endDate)
                            .frame(height: 260)
                        pastResults(round)
                        yourBets
                    } else {
                        waiting
                    }
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 40)
            }
            #if DEBUG
            .defaultScrollAnchor(ProcessInfo.processInfo.arguments.contains("-updown-bets") ? .bottom : .top)
            #endif
            // Up and Down stay in reach however far the page scrolls, as the round runs.
            .safeAreaInset(edge: .bottom) {
                if let round = model.round {
                    HStack(spacing: 10) {
                        UpDownSideButton(side: round.up, isUp: true) { pick = $0 }
                        UpDownSideButton(side: round.down, isUp: false) { pick = $0 }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                }
            }
        }
        .background(Color.black.ignoresSafeArea())
        .foregroundStyle(.white)
        .navigationTitle("Up or Down")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .overlay { if let celebrating { winMoment(celebrating) } }
        .overlay(alignment: .top) {
            if let landed {
                Label(landed, systemImage: "checkmark.circle.fill")
                    .font(.subheadline.weight(.semibold).monospacedDigit())
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    .deskGlass(in: Capsule())
                    .padding(.top, 8)
                    .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .onChange(of: account.winnings) { old, new in
            guard new > old + 0.009 else { return }
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            withAnimation(.spring(duration: 0.5, bounce: 0.4)) { celebrating = new }
            Task {
                try? await Task.sleep(for: .seconds(2.6))
                withAnimation(.easeOut) { celebrating = nil }
            }
        }
        .preferredColorScheme(.dark)
        .task {
            if model.round == nil, model.coin != coin { model.coin = coin }
            await model.run()
        }
        .task {
            account.bind(wallet: app.address?.checksummed)
            // Open bets settle and become collectable while the screen is up.
            while !Task.isCancelled {
                await account.refresh()
                // A running bet's value moves with every tick of the round, so it's read often,
                // including one worth next to nothing: it can still come back.
                try? await Task.sleep(for: .seconds(account.bets.contains { !$0.claimed } ? 3 : 20))
            }
        }
        .sheet(isPresented: $showsTopUp) {
            PredictionsTopUpSheet(app: app)
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showsCashOut) {
            PredictionsCashOutSheet(app: app)
                .presentationDetents([.medium])
                .presentationDragIndicator(.visible)
        }
        #if DEBUG
        .task {
            if ProcessInfo.processInfo.arguments.contains("-updown-cashout") { showsCashOut = true }
            if ProcessInfo.processInfo.arguments.contains("-updown-topup") { showsTopUp = true }
            if ProcessInfo.processInfo.arguments.contains("-updown-celebrate") {
                try? await Task.sleep(for: .seconds(1))
                withAnimation(.spring(duration: 0.5, bounce: 0.4)) { celebrating = 10.34 }
            }
        }
        #endif
        #if DEBUG
        .task {
            guard ProcessInfo.processInfo.arguments.contains("-updown-ticket") else { return }
            while model.round == nil { try? await Task.sleep(for: .milliseconds(300)) }
            try? await Task.sleep(for: .seconds(2))
            pick = model.round?.up
        }
        #endif
        .onDisappear { model.feed.stop(); model.odds.stop() }
        .sheet(item: $pick) { picked in
            if let round = model.round {
                // Matched by token: the odds refresh every few seconds, and the sheet should
                // follow the side's live price rather than the one it was opened with.
                let isUp = picked.token == round.up.token || (picked.token != round.down.token && picked.label == round.up.label)
                BetTicketSheet(app: app, ticket: BetTicket(round: round), first: isUp)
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

    @ViewBuilder private var waiting: some View {
        if model.failed {
            ContentUnavailableView("This market isn't open right now",
                                   systemImage: "clock.arrow.circlepath",
                                   description: Text("A new window opens every few minutes. Try again shortly."))
                .padding(.top, 60)
        } else {
            ProgressView().tint(.white).frame(maxWidth: .infinity).padding(.top, 120)
        }
    }

    // MARK: iPhone Duo

    /// The race: the window's chart as large as the page allows, with the clock on it.
    private var racePage: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let round = model.round {
                header(round)
                liveGap
                approximateNote
                UpDownChart(points: model.feed.points, rough: model.feed.rough, priceToBeat: model.priceToBeat,
                            start: round.startDate, end: round.endDate)
                    .frame(maxHeight: .infinity)
                if duoPosture != .seated { facts(round) }
            } else {
                waiting
                Spacer()
            }
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 12)
    }

    /// The console: the bet itself, then every coin's race at once.
    private var consolePage: some View {
        ScrollView(showsIndicators: false) {
            VStack(alignment: .leading, spacing: 20) {
                pickers
                if let round = model.round {
                    if duoPosture == .seated { facts(round) }
                    HStack(spacing: 12) {
                        UpDownSideButton(side: round.up, isUp: true, tall: true) { pick = $0 }
                        UpDownSideButton(side: round.down, isUp: false, tall: true) { pick = $0 }
                    }
                    Button("How this settles", systemImage: "info.circle") { showsRules = true }
                        .deskSecondaryButton()
                        .controlSize(.small)
                }
                VStack(alignment: .leading, spacing: 10) {
                    Text("All races · \(model.window.label)")
                        .font(.headline)
                    LazyVGrid(columns: [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)], spacing: 10) {
                        ForEach(UpDownCoin.allCases) { coin in
                            UpDownRaceTile(coin: coin, window: model.window, selected: coin == model.coin) {
                                withAnimation(.snappy) { model.coin = coin }
                            }
                        }
                    }
                }
                yourBets
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 12)
        }
    }

    /// The gap to the price to beat, large: the number that decides it. Underneath, the
    /// minute's average, which is what the market actually settles on.
    @ViewBuilder private var liveGap: some View {
        if let beat = model.priceToBeat, let now = model.feed.latest?.price {
            let gap = now - beat
            HStack(alignment: .firstTextBaseline, spacing: 14) {
                Text("\(model.feed.isApproximate ? "≈ " : "")\(gap >= 0 ? "+" : "−")\(Self.usd(abs(gap), scale: beat))")
                    .font(.system(size: 34, weight: .heavy, design: .rounded).monospacedDigit())
                    .foregroundStyle(gap >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
                    .contentTransition(.numericText(value: gap))
                if let average = model.feed.minuteAverage, !model.feed.tooClose(average - beat, beat: beat) {
                    let settles = average - beat
                    Text("60-s average: \(settles >= 0 ? "Up" : "Down") by \(Self.usd(abs(settles), scale: beat))")
                        .font(.system(size: 13, weight: .bold, design: .rounded).monospacedDigit())
                        .foregroundStyle((settles >= 0 ? DeskColor.rise.color : DeskColor.fall.color).opacity(0.85))
                }
            }
            .animation(.snappy, value: gap)
        }
    }

    /// Said only while the live price is Hyperliquid's, lined up with Chainlink's: what it is,
    /// and when it's too near the line to tell.
    @ViewBuilder private var approximateNote: some View {
        if model.feed.isApproximate {
            let close = model.priceToBeat.flatMap { beat in model.feed.latest.map { model.feed.tooClose($0.price - beat, beat: beat) } } ?? false
            Label(close ? "Too close to call from here. The round settles on Chainlink's price, which this follows closely but not exactly."
                        : "Live price is approximate right now. The round settles on Chainlink's price.",
                  systemImage: close ? "equal.circle" : "info.circle")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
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
            UpDownClock(round: round, size: duoPosture == .single ? 58 : 70)
        }
    }

    private func facts(_ round: UpDownRound) -> some View {
        let beat = model.priceToBeat
        let now = model.feed.latest?.price
        let gap = beat.flatMap { b in now.map { $0 - b } }
        return VStack(alignment: .leading, spacing: 9) {
            factRow("Price to beat") {
                Text(beat.map { Self.usd($0) } ?? "—").monospacedDigit()
            }
            factRow(model.feed.isApproximate ? "Current price ≈" : "Current price") {
                HStack(spacing: 8) {
                    Text(now.map { Self.usd($0) } ?? "—").monospacedDigit()
                    if let gap, let beat, beat > 0 {
                        Text("\(gap >= 0 ? "▲" : "▼") \(Self.usd(abs(gap), scale: beat)) (\(Int((abs(gap) / beat * 10_000).rounded())) bps)")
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

    /// The two numbers that decide the round, side by side and large: where it started and where
    /// it is now, with the gap between them.
    private func priceBoard(_ round: UpDownRound) -> some View {
        let beat = model.priceToBeat
        let now = model.feed.latest?.price
        let gap = beat.flatMap { b in now.map { $0 - b } }
        let ahead = (gap ?? 0) >= 0
        return HStack(alignment: .top) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Price to beat").font(.subheadline).foregroundStyle(.secondary)
                AmountText(beat.map { Self.usd($0) } ?? "—", size: 28, colour: DeskColor.nightMuted)
            }
            Spacer(minLength: 12)
            VStack(alignment: .trailing, spacing: 4) {
                HStack(spacing: 6) {
                    Text(model.feed.isApproximate ? "Now ≈" : "Now").foregroundStyle(.secondary)
                    if let gap, let beat, beat > 0 {
                        Text("\(ahead ? "+" : "−")\(Self.usd(abs(gap), scale: beat))")
                            .foregroundStyle(ahead ? DeskColor.rise.color : DeskColor.fall.color)
                            .contentTransition(.numericText())
                    }
                }
                .font(.subheadline.weight(.semibold).monospacedDigit())
                AmountText(now.map { Self.usd($0) } ?? "—", size: 28, colour: ahead ? DeskColor.rise : DeskColor.fall)
                    .contentTransition(.numericText())
                    .animation(.snappy, value: now)
                // In the final minute, the number the round settles on: the average so far.
                if let beat, beat > 0, let average = model.feed.average(from: round.endDate.addingTimeInterval(-60), to: round.endDate),
                   !model.feed.tooClose(average - beat, beat: beat) {
                    Text("Final-minute avg \(average >= beat ? "+" : "−")\(Self.usd(abs(average - beat), scale: beat))")
                        .font(.caption.weight(.bold).monospacedDigit())
                        .foregroundStyle(average >= beat ? DeskColor.rise.color : DeskColor.fall.color)
                }
            }
        }
    }

    private func pastResults(_ round: UpDownRound) -> some View {
        LabeledContent {
            HStack(spacing: 7) {
                ForEach(Array(round.past.enumerated()), id: \.offset) { _, result in
                    Image(systemName: result == "up" ? "arrowtriangle.up.fill" : "arrowtriangle.down.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(result == "up" ? DeskColor.rise.color : DeskColor.fall.color)
                }
                if round.past.isEmpty { Text("—") }
            }
        } label: {
            Text("Last rounds")
        }
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(.secondary)
    }

    private func factRow<Value: View>(_ title: String, @ViewBuilder value: () -> Value) -> some View {
        LabeledContent { value() } label: { Text(title) }
    }

    private func prediction(_ round: UpDownRound) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Make your prediction").font(.headline)
                Spacer()
                Button("Rules", systemImage: "info.circle") { showsRules = true }
                    .deskSecondaryButton()
                    .controlSize(.small)
            }
            HStack(spacing: 10) {
                UpDownSideButton(side: round.up, isUp: true) { pick = $0 }
                UpDownSideButton(side: round.down, isUp: false) { pick = $0 }
            }
        }
    }

    private func winMoment(_ amount: Double) -> some View {
        ZStack {
            Rectangle().fill(.ultraThickMaterial).overlay(Color.black.opacity(0.45)).ignoresSafeArea()
                .onTapGesture { withAnimation { celebrating = nil } }
            VStack(spacing: 16) {
                ZStack {
                    ForEach(0..<10, id: \.self) { index in
                        Image(systemName: ["sparkle", "star.fill", "circle.fill"][index % 3])
                            .font(.system(size: index % 3 == 2 ? 8 : 16))
                            .foregroundStyle([Color.yellow, DeskColor.rise.color, .orange][index % 3])
                            .offset(x: cos(Double(index) * .pi / 5) * 90, y: sin(Double(index) * .pi / 5) * 90)
                            .symbolEffect(.bounce, options: .repeat(2), value: amount)
                    }
                    Image(systemName: "trophy.fill")
                        .font(.system(size: 76))
                        .foregroundStyle(.yellow.gradient)
                        .symbolEffect(.bounce, value: amount)
                }
                .frame(height: 200)
                Text("You won").font(.title2.weight(.semibold)).foregroundStyle(.secondary)
                AmountText(String(format: "%.2f", amount), size: 56)
                Text("It's in your balance. Bet again, or collect it to your wallet.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            .padding(32)
            .transition(.scale(scale: 0.6).combined(with: .opacity))
        }
    }

    private func announce(_ text: String) {
        withAnimation(.snappy) { landed = text }
        Task {
            try? await Task.sleep(for: .seconds(3))
            withAnimation(.easeOut) { landed = nil }
        }
    }

    private var winnings: Double {
        account.bets.filter { $0.claimable && !$0.claimed }.reduce(0) { $0 + ($1.payout ?? $1.value ?? 0) }
    }

    private var yourBets: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("Your bets").font(.headline)
                Spacer()
                // Leftover from a top-up waits here for the next bet; it can go back any time.
                if winnings == 0, account.dollars >= 1 {
                    Button(String(format: "%.2f AUSD to wallet", account.dollars), systemImage: "arrow.down.to.line") { showsCashOut = true }
                        .deskSecondaryButton()
                        .controlSize(.small)
                        .monospacedDigit()
                }
            }
            YourBets(app: app, including: \.isUpDown, empty: "Pick Up or Down to place one.", landed: announce)
            RecentBetResults(including: \.isUpDown)
        }
        .padding(.top, 6)
    }

    /// Dollars at the precision the coin's price needs: five places under $1, four under $10,
    /// two above.
    /// A gap is shown at its coin's precision, not its own, so BTC moves by cents.
    /// "1.48", "12.5", "100": a payout multiple with no more digits than it needs.
    static func multiple(_ value: Double) -> String {
        value >= 100 ? String(format: "%.0f", value) : value >= 10 ? String(format: "%.1f", value) : String(format: "%.2f", value)
    }

    static func usd(_ value: Double, scale: Double? = nil) -> String {
        let reference = scale ?? value
        let digits = reference < 1 ? 5 : reference < 10 ? 4 : 2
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

extension UpDownRound.Side: Identifiable { var id: String { label } }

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

/// The window's time left as a ring that empties, with the clock inside. The last 30 seconds
/// turn it amber.
struct UpDownClock: View {
    let round: UpDownRound
    var size: CGFloat = 58

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let total = max(1, round.end - round.start)
            let left = max(0, round.endDate.timeIntervalSince(context.date))
            Gauge(value: left, in: 0...total) {
                Text("Time left")
            } currentValueLabel: {
                Text(left > 0 ? UpDownScreen.clock(left) : "…").monospacedDigit()
            }
            .gaugeStyle(.accessoryCircularCapacity)
            .tint(left <= 30 ? Color.orange : DeskColor.action.color)
            .scaleEffect(size / 58)
            .frame(width: size, height: size)
            .animation(.linear(duration: 1), value: left)
        }
        .accessibilityLabel("Time left in this window")
    }
}

/// Up or Down as a native Liquid Glass button tinted green or red: a capsule on the phone, a
/// tall pad on iPhone Duo's console page.
struct UpDownSideButton: View {
    let side: UpDownRound.Side
    let isUp: Bool
    var tall = false
    let onPick: (UpDownRound.Side) -> Void

    private var tint: Color { isUp ? DeskColor.rise.color : DeskColor.fall.color }
    private var title: String { isUp ? "Up" : "Down" }
    private var symbol: String { isUp ? "arrow.up" : "arrow.down" }

    var body: some View {
        Button { Haptics.selection(); onPick(side) } label: {
            if tall {
                VStack(spacing: 6) {
                    Image(systemName: symbol).font(.title2.weight(.heavy))
                    Text(title).font(.title2.weight(.heavy))
                    Text("\(UpDownScreen.cents(side.price)) · pays \(String(format: "%.2f", side.price > 0 ? 1 / side.price : 0))×")
                        .font(.footnote.weight(.semibold)).monospacedDigit()
                }
                .frame(maxWidth: .infinity, minHeight: 96)
            } else {
                // What a dollar becomes if it's right, under the price: the number people decide on.
                VStack(spacing: 1) {
                    Label("\(title)  \(UpDownScreen.cents(side.price))", systemImage: symbol)
                        .font(.headline).monospacedDigit()
                    if side.price > 0, side.price < 1 {
                        Text("Pays \(UpDownScreen.multiple(1 / side.price))×")
                            .font(.caption.weight(.semibold)).monospacedDigit()
                            .opacity(0.75)
                    }
                }
                .frame(maxWidth: .infinity)
            }
        }
        .deskGlassAction(tint: tint, height: tall ? 96 : 58, cornerRadius: tall ? 26 : nil)
        .controlSize(.large)
    }
}

/// One coin's current race, small: who's winning and by how much, and the clock. Each tile
/// follows its own coin's price.
struct UpDownRaceTile: View {
    let coin: UpDownCoin
    let window: UpDownWindow
    let selected: Bool
    let onSelect: () -> Void

    @State private var model = UpDownModel()

    var body: some View {
        Button(action: onSelect) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    MarketTokenLogo(symbol: coin.symbol, size: 24)
                    Text(coin.symbol).font(.system(size: 15, weight: .bold, design: .rounded))
                    Spacer(minLength: 0)
                    if let round = model.round {
                        TimelineView(.periodic(from: .now, by: 1)) { context in
                            Text(UpDownScreen.clock(max(0, round.endDate.timeIntervalSince(context.date))))
                                .font(.system(size: 12, weight: .semibold, design: .rounded).monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                if let beat = model.priceToBeat, let now = model.feed.latest?.price {
                    let gap = now - beat
                    let tint = gap >= 0 ? DeskColor.rise.color : DeskColor.fall.color
                    Text((model.feed.isApproximate ? "≈ " : "") + UpDownScreen.usd(now))
                        .font(.system(size: 15, weight: .semibold, design: .rounded).monospacedDigit())
                    HStack(spacing: 4) {
                        Image(systemName: gap >= 0 ? "arrowtriangle.up.fill" : "arrowtriangle.down.fill")
                            .font(.system(size: 9))
                        Text("\(gap >= 0 ? "Up" : "Down") by \(UpDownScreen.usd(abs(gap), scale: beat))")
                            .font(.system(size: 12, weight: .bold, design: .rounded).monospacedDigit())
                            .lineLimit(1).minimumScaleFactor(0.7)
                    }
                    .foregroundStyle(tint)
                } else {
                    Text("Reading…").font(.system(size: 13, weight: .medium, design: .rounded)).foregroundStyle(.secondary)
                }
            }
            .padding(.vertical, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
            .foregroundStyle(.white)
        }
        .raceTileStyle(selected: selected)
        .buttonBorderShape(.roundedRectangle(radius: 18))
        .task(id: window) {
            model.window = window
            model.coin = coin
            await model.run()
        }
        .onDisappear { model.feed.stop(); model.odds.stop() }
    }
}

private extension View {
    /// The race on the race page is tinted; the others are plain glass.
    @ViewBuilder
    func raceTileStyle(selected: Bool) -> some View {
        if selected { deskProminentButton(tint: Color.white.opacity(0.2)) } else { deskSecondaryButton() }
    }
}

extension BetTicket {
    /// Polymarket's taker fee rate on the 5- and 15-minute crypto windows; it drops on 20 Nov 2026.
    static func cryptoFeeRate(now: Date = .now) -> Double {
        now >= Date(timeIntervalSince1970: 1_795_219_140) ? 0.05 : 0.07
    }

    init(round: UpDownRound) {
        self.init(event: round.id, market: round.market, title: "\(round.symbol) Up or Down \(round.window)",
                  subtitle: UpDownScreen.span(round), logo: .coin(round.symbol),
                  first: .init(label: "Up", price: round.up.price, past: round.up.past),
                  second: .init(label: "Down", price: round.down.price, past: round.down.past),
                  closes: round.endDate, feeRate: Self.cryptoFeeRate(),
                  after: "You can cash it out from the round page any time before it ends.")
    }
}
