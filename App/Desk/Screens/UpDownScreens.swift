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
    /// The market a bet names. Missing from an API that can't take bets yet.
    let market: String?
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

    /// The average of the last minute's prices: these markets settle on a 60-second average,
    /// so near the end this, not the last tick, is what decides the window.
    var minuteAverage: Double? {
        guard let last = points.last else { return nil }
        let recent = points.filter { $0.time > last.time.addingTimeInterval(-60) }
        return recent.isEmpty ? nil : recent.map(\.price).reduce(0, +) / Double(recent.count)
    }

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
        // Polymarket publishes the opening price a few seconds into a round, as 0 until then.
        let published = round.priceToBeat.flatMap { $0 > 0 ? $0 : nil }
        return published ?? feed.price(at: round.startDate).flatMap { $0 > 0 ? $0 : nil }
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
    let app: AppModel
    @State private var model = UpDownModel()
    @State private var pick: UpDownRound.Side?
    @State private var showsRules = false
    @State private var showsTopUp = false
    @State private var showsCashOut = false
    /// A win the person just made, celebrated once over the page.
    @State private var celebrating: Double?
    /// A short line at the top once money lands back in the balance.
    @State private var landed: String?
    @State private var collecting: String?
    @State private var collectProblem: String?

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
                    if winnings > 0 { wonCard }
                    if let round = model.round {
                        header(round)
                        position(in: round)
                        priceBoard(round)
                        UpDownChart(points: chartPoints(round), priceToBeat: model.priceToBeat, end: round.endDate)
                            .frame(height: 230)
                        pastResults(round)
                        yourBets
                    } else {
                        waiting
                    }
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 40)
            }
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
        .task { await model.run() }
        .task {
            account.bind(wallet: app.address?.checksummed)
            // Open bets settle and become collectable while the screen is up.
            while !Task.isCancelled {
                await account.refresh()
                // A running bet's value moves with every tick of the round, so it's read often.
                try? await Task.sleep(for: .seconds(account.running > 0 ? 3 : 20))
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
        .onDisappear { model.feed.stop() }
        .sheet(item: $pick) { picked in
            if let round = model.round {
                // Matched by token: the odds refresh every few seconds, and the sheet should
                // follow the side's live price rather than the one it was opened with.
                let isUp = picked.token == round.up.token || (picked.token != round.down.token && picked.label == round.up.label)
                UpDownTicketSheet(app: app, round: round, side: isUp ? round.up : round.down, isUp: isUp, startsHalf: duoPosture == .single)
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
                UpDownChart(points: chartPoints(round), priceToBeat: model.priceToBeat, end: round.endDate)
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
                if winnings > 0 { wonCard }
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
                Text("\(gap >= 0 ? "+" : "−")\(Self.usd(abs(gap), scale: beat))")
                    .font(.system(size: 34, weight: .heavy, design: .rounded).monospacedDigit())
                    .foregroundStyle(gap >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
                    .contentTransition(.numericText(value: gap))
                if let average = model.feed.minuteAverage {
                    let settles = average - beat
                    Text("60-s average: \(settles >= 0 ? "Up" : "Down") by \(Self.usd(abs(settles), scale: beat))")
                        .font(.system(size: 13, weight: .bold, design: .rounded).monospacedDigit())
                        .foregroundStyle((settles >= 0 ? DeskColor.rise.color : DeskColor.fall.color).opacity(0.85))
                }
            }
            .animation(.snappy, value: gap)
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
            factRow("Current price") {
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
                    Text("Now").foregroundStyle(.secondary)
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
            }
        }
    }

    private static func isSample(_ bet: Bet) -> Bool {
        #if DEBUG
        return bet.id == "open" && ProcessInfo.processInfo.arguments.contains("-updown-won")
        #else
        return false
        #endif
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

    /// The person's bet in the round on screen, with what it's worth this second and a way to
    /// take that money now, before the round decides.
    @ViewBuilder private func position(in round: UpDownRound) -> some View {
        let mine = account.bets.filter { bet in
            !bet.claimable && !bet.claimed && (round.market.map { bet.marketId.hasPrefix("POLY-\($0)-") } ?? false || Self.isSample(bet))
        }
        ForEach(mine) { bet in
            let value = bet.value ?? 0
            let pnl = bet.pnl ?? 0
            let isUp = bet.marketId.hasSuffix("-0")
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 12) {
                    Image(systemName: isUp ? "arrow.up.circle.fill" : "arrow.down.circle.fill")
                        .font(.system(size: 24))
                        .foregroundStyle(isUp ? DeskColor.rise.color : DeskColor.fall.color)
                        .frame(width: 30)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(collecting ?? String(format: "%@ · %.2f shares", bet.side, bet.shares))
                            .font(.system(size: 13, weight: .medium, design: .rounded).monospacedDigit())
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(String(format: "%.2f AUSD", value))
                                .font(.system(size: 19, weight: .bold, design: .rounded).monospacedDigit())
                                .contentTransition(.numericText())
                            Text(String(format: "%+.2f", pnl))
                                .font(.system(size: 14, weight: .semibold, design: .rounded).monospacedDigit())
                                .foregroundStyle(pnl >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
                                .contentTransition(.numericText())
                        }
                        .animation(.snappy, value: value)
                    }
                    Spacer(minLength: 8)
                    Button { cashOut(bet) } label: {
                        if collecting != nil { ProgressView().controlSize(.small).tint(.white) } else { Text("Cash out") }
                    }
                    .deskGlassPill(tint: pnl >= 0 ? DeskColor.rise.color : DeskColor.action.color)
                    .disabled(collecting != nil || value < 1)
                }
                if let collectProblem {
                    Label(collectProblem, systemImage: "exclamationmark.circle.fill")
                        .font(.footnote)
                        .foregroundStyle(DeskColor.fall.color)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .deskGlass(in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            .transition(.move(edge: .top).combined(with: .opacity))
        }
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
            // A lost bet is worth nothing and needs nothing from anyone, so it isn't listed.
            let shown = account.bets.filter { $0.claimable || ($0.value ?? 0) >= 0.01 }
            if shown.isEmpty {
                ContentUnavailableView("No bets yet", systemImage: "chart.line.uptrend.xyaxis",
                                       description: Text("Pick Up or Down to place one."))
            } else {
                ForEach(shown) { bet in
                    BetRow(bet: bet, busy: collecting != nil, collect: { collectAll() }, cashOut: { cashOut(bet) })
                }
            }
            if let collectProblem {
                Label(collectProblem, systemImage: "exclamationmark.circle.fill")
                    .font(.footnote)
                    .foregroundStyle(DeskColor.fall.color)
            }
        }
        .padding(.top, 6)
    }

    /// A win, said plainly in one row, with a small button that puts it back in the balance.
    private var wonCard: some View {
        HStack(spacing: 12) {
            Image(systemName: "trophy.fill")
                .font(.system(size: 20))
                .foregroundStyle(.yellow)
                .symbolEffect(.bounce, value: winnings)
                .frame(width: 30)
            VStack(alignment: .leading, spacing: 2) {
                Text(collecting ?? "You won")
                    .font(.system(size: 13, weight: .medium, design: .rounded))
                    .foregroundStyle(.secondary)
                    .contentTransition(.opacity)
                Text(String(format: "%.2f AUSD", winnings))
                    .font(.system(size: 19, weight: .bold, design: .rounded).monospacedDigit())
            }
            Spacer(minLength: 8)
            Button { collectAll() } label: {
                if collecting != nil { ProgressView().controlSize(.small).tint(DeskColor.rise.color) } else { Text("Collect") }
            }
            .deskGlassPill(tint: DeskColor.rise.color)
            .disabled(collecting != nil)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .deskGlass(in: RoundedRectangle(cornerRadius: 20, style: .continuous))
    }

    private func cashOut(_ bet: Bet) {
        guard collecting == nil else { return }
        collecting = "Confirm with Face ID"
        collectProblem = nil
        Task {
            do {
                let arrived = try await account.cashOut(bet, model: app) { collecting = $0 }
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                announce(String(format: "%.2f AUSD added to your balance", arrived ?? bet.value ?? 0))
            } catch {
                collectProblem = PredictionsAccount.sentence(for: error)
            }
            collecting = nil
        }
    }

    private func collectAll() {
        guard collecting == nil else { return }
        collecting = "Confirm with Face ID"
        collectProblem = nil
        Task {
            do {
                let won = winnings
                let arrived = try await account.collectAll(model: app) { collecting = $0 }
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                announce(String(format: "%.2f AUSD added to your balance", arrived ?? won))
            } catch {
                collectProblem = PredictionsAccount.sentence(for: error)
            }
            collecting = nil
        }
    }

    private func chartPoints(_ round: UpDownRound) -> [ChainlinkFeed.Point] {
        let since = round.startDate
        let inWindow = model.feed.points.filter { $0.time >= since }
        return inWindow.count >= 2 ? inWindow : model.feed.points
    }

    /// Dollars at the precision the coin's price needs: five places under $1, four under $10,
    /// two above.
    /// A gap is shown at its coin's precision, not its own, so BTC moves by cents.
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
                Label("\(title)  \(UpDownScreen.cents(side.price))", systemImage: symbol)
                    .font(.headline).monospacedDigit()
                    .frame(maxWidth: .infinity)
            }
        }
        .deskGlassAction(tint: tint, height: tall ? 96 : 52, cornerRadius: tall ? 26 : nil)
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
                    Text(UpDownScreen.usd(now))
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
        .onDisappear { model.feed.stop() }
    }
}

private extension View {
    /// The race on the race page is tinted; the others are plain glass.
    @ViewBuilder
    func raceTileStyle(selected: Bool) -> some View {
        if selected { deskProminentButton(tint: Color.white.opacity(0.2)) } else { deskSecondaryButton() }
    }
}
