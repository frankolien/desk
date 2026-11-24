import DeskAuth
import DeskChain
import DeskMoney
import Foundation

/// A Jupiter Perps market as Desk's server reads it (web/api/_jupiter-perps.mjs).
struct SolanaPerpMarket: Decodable, Identifiable, Equatable {
    let symbol: String
    let name: String
    let price: Double?
    let change: Double?
    let high: Double?
    let low: Double?
    let volume: Double?
    var id: String { symbol }
}

/// An open position on Jupiter Perps, in dollars.
struct SolanaPerpPosition: Decodable, Identifiable, Equatable {
    let id: String
    let market: String
    let side: String
    let size: Double
    let collateral: Double
    let leverage: Double
    let entry: Double?
    let mark: Double?
    let liquidation: Double?
    let pnl: Double
    let pnlPercent: Double
    let value: Double
    var isLong: Bool { side == "long" }
}

struct SolanaPerpsOverview: Decodable, Equatable {
    let markets: [SolanaPerpMarket]
    let maxLeverage: Double
    let minimum: Double
    var usdc: Double?
    var sol: Double?
    var positions: [SolanaPerpPosition]?
}

/// The pool behind a Jupiter market, where a book would be on an exchange, and this week's
/// top traders on it.
struct SolanaPerpMarketDetail: Decodable, Equatable {
    struct Pool: Decodable, Equatable {
        let long: Double?
        let short: Double
        let liquidity: Double?
        let utilization: Double?
        let borrowLong: Double?
        let borrowShort: Double?
        let openFee: Double?
        let maxImpact: Double?
        let fillSeconds: Double?
    }
    struct Trader: Decodable, Equatable, Identifiable {
        let owner: String
        let pnl: Double
        let volume: Double
        var id: String { owner }
    }
    let pool: Pool
    let traders: [Trader]
}

/// What Jupiter built: the trade to sign, and the terms it quoted.
struct SolanaPerpTrade: Decodable {
    struct Quote: Decodable { let entry: Double?; let liquidation: Double?; let size: Double?; let fee: Double?; let receive: Double?; let pnl: Double? }
    let transaction: String
    let action: String
    let quote: Quote
}

/// What covering a trade would buy: the prediction market that pays if the coin touches a
/// price just inside the trade's liquidation price before `end`, and what each dollar spent on
/// it pays (fees in). `spans` holds the same for each span it is listed for (day, week, month).
struct SolanaPerpProtection: Decodable, Equatable {
    let event: String
    let market: String
    let side: Int
    let label: String
    let start: Double
    let end: Double
    let priceToBeat: Double?
    let price: Double
    let pays: Double
    let minimum: Double
    let worth: Bool
    let span: String?
    let level: Double?
    let spans: [SolanaPerpProtection]?

    var startDate: Date { Date(timeIntervalSince1970: start) }
    var endDate: Date { Date(timeIntervalSince1970: end) }
    var hasStarted: Bool { startDate <= .now }
    var spanTitle: String { span == "day" ? "Today" : span == "month" ? "This month" : "This week" }
    /// "Mon 30 Nov": the day the cover stops, in the phone's own time; today's says the hour.
    var endText: String {
        Calendar.current.isDateInToday(endDate) || Calendar.current.isDateInTomorrow(endDate)
            ? endDate.formatted(.dateTime.weekday(.abbreviated).hour().minute())
            : endDate.formatted(.dateTime.weekday(.abbreviated).day().month(.abbreviated))
    }

    /// What covering `stake` dollars costs: enough to pay the stake back, and at least the
    /// smallest order the market takes.
    func cost(covering stake: Double) -> Double {
        guard pays > 0 else { return minimum }
        return max(minimum, (stake / pays * 100).rounded(.up) / 100)
    }
}

/// Protection bought with a trade, kept on the phone to show it beside the position and to
/// sell it when the position closes.
struct SolanaPerpCover: Codable, Equatable {
    let market: String
    let long: Bool
    let stake: Double
    let payout: Double
    let end: Date
    /// The bet's position, once Jupiter named it.
    let bet: String?
    /// The price the coin must touch for the cover to pay.
    var level: Double? = nil
}

enum SolanaPerpsAPI {
    private struct Sent: Decodable { let signature: String }
    private struct Refusal: Decodable { let error: String?; let reason: String? }

    static var base: URL {
        #if DEBUG
        let arguments = ProcessInfo.processInfo.arguments
        if let index = arguments.firstIndex(of: "-api-base"), index + 1 < arguments.count, let url = URL(string: arguments[index + 1] + "/api/market-snapshot") { return url }
        #endif
        return URL(string: "https://web-lovat-nine-49.vercel.app/api/market-snapshot")!
    }

    private static func call<Body: Decodable>(_ view: String, query: [URLQueryItem] = [], post: [String: Any]? = nil) async throws -> Body {
        var components = URLComponents(url: base, resolvingAgainstBaseURL: false)!
        components.queryItems = [.init(name: "view", value: view)] + query
        var request = URLRequest(url: components.url!, timeoutInterval: 40)
        if let post {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: post)
        }
        guard let (data, response) = try? await URLSession.shared.data(for: request), let status = (response as? HTTPURLResponse)?.statusCode else {
            throw BetsAPI.Failure(sentence: "Desk couldn't be reached. Check the connection and try again.", reason: nil)
        }
        guard status == 200 else {
            let refusal = try? JSONDecoder().decode(Refusal.self, from: data)
            throw BetsAPI.Failure(sentence: refusal?.error ?? "Perps couldn't be reached right now.", reason: refusal?.reason)
        }
        return try JSONDecoder().decode(Body.self, from: data)
    }

    static func overview(owner: String?) async throws -> SolanaPerpsOverview {
        try await call("perps", query: owner.map { [.init(name: "owner", value: $0)] } ?? [])
    }

    static func open(owner: String, market: String, long: Bool, usd: Double, leverage: Double) async throws -> SolanaPerpTrade {
        try await call("perp-open", post: ["owner": owner, "market": market, "side": long ? "long" : "short", "usd": usd, "leverage": leverage])
    }

    static func detail(market: String) async throws -> SolanaPerpMarketDetail {
        try await call("perp-market", query: [.init(name: "market", value: market)])
    }

    static func protection(market: String, long: Bool, leverage: Double) async throws -> SolanaPerpProtection {
        try await call("perp-protect", query: [.init(name: "market", value: market), .init(name: "side", value: long ? "long" : "short"),
                                               .init(name: "leverage", value: String(leverage))])
    }

    static func close(owner: String, position: String) async throws -> SolanaPerpTrade {
        try await call("perp-close", post: ["owner": owner, "position": position])
    }

    static func send(_ signed: Data, action: String) async throws {
        let _: Sent = try await call("perp-send", post: ["transaction": signed.base64EncodedString(), "action": action])
    }
}

/// Live prices for Jupiter's markets. Jupiter publishes no stream, only a price read every few
/// seconds, so this follows Hyperliquid's best bid and ask for the same coin (several a second)
/// scaled by the ratio between the two, re-measured on every Jupiter read. What's shown moves
/// live; trades still fill at Jupiter's own price.
@MainActor @Observable
final class SolanaPerpLive {
    static let shared = SolanaPerpLive()
    static let coins = ["BTC", "ETH", "SOL"]

    /// Jupiter-scaled live prices, by symbol.
    private(set) var prices: [String: Double] = [:]
    @ObservationIgnored private var mids: [String: Double] = [:]
    @ObservationIgnored private var ratios: [String: Double] = [:]
    @ObservationIgnored private var published: [String: Date] = [:]
    @ObservationIgnored private var socket: URLSessionWebSocketTask?
    @ObservationIgnored private var watchers = 0
    @ObservationIgnored private var generation = 0

    /// Jupiter's latest price for each market against Hyperliquid's mid right now. The ratio is
    /// smoothed, so a re-measure nudges the price instead of jumping it.
    func anchor(_ markets: [SolanaPerpMarket]) {
        for market in markets {
            guard let price = market.price, price > 0, let mid = mids[market.symbol], mid > 0 else { continue }
            let ratio = price / mid
            // Further apart than 1% means the two aren't the same thing right now: show Jupiter's.
            guard abs(ratio - 1) < 0.01 else { ratios[market.symbol] = nil; prices[market.symbol] = nil; continue }
            ratios[market.symbol] = ratios[market.symbol].map { $0 * 0.6 + ratio * 0.4 } ?? ratio
        }
    }

    /// Streams while at least one caller is watching; returns when the caller's task is cancelled.
    func watch() async {
        watchers += 1
        if watchers == 1 { connect() }
        while !Task.isCancelled { try? await Task.sleep(for: .seconds(60)) }
        watchers -= 1
        if watchers == 0 {
            generation += 1
            socket?.cancel(with: .goingAway, reason: nil)
            socket = nil
            prices = [:]
        }
    }

    private func connect() {
        generation += 1
        let mine = generation
        guard let url = URL(string: "wss://api.hyperliquid.xyz/ws") else { return }
        let task = URLSession.shared.webSocketTask(with: url)
        socket = task
        task.resume()
        for coin in Self.coins {
            task.send(.string("{\"method\":\"subscribe\",\"subscription\":{\"type\":\"bbo\",\"coin\":\"\(coin)\"}}")) { _ in }
        }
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
                    if mine == generation, watchers > 0 { connect() }
                    return
                }
                guard case .string(let text) = message, let (coin, mid) = Self.mid(text) else { continue }
                mids[coin] = mid
                if ratios[coin] == nil, let read = SolanaPerpsAccount.shared.overview?.markets.first(where: { $0.symbol == coin }) { anchor([read]) }
                guard let ratio = ratios[coin] else { continue }
                // Several quotes a second; the screen moves at most four times a second.
                if let last = published[coin], Date.now.timeIntervalSince(last) < 0.25 { continue }
                published[coin] = .now
                prices[coin] = mid * ratio
            }
        }
    }

    nonisolated private static func mid(_ text: String) -> (String, Double)? {
        guard let data = text.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any], object["channel"] as? String == "bbo",
              let body = object["data"] as? [String: Any], let coin = body["coin"] as? String,
              let sides = body["bbo"] as? [[String: Any]], sides.count == 2,
              let bid = (sides[0]["px"] as? String).flatMap(Double.init), let ask = (sides[1]["px"] as? String).flatMap(Double.init) else { return nil }
        return (coin, (bid + ask) / 2)
    }
}

extension SolanaPerpPosition {
    /// The position marked at `price` instead of Jupiter's last read: profit, its share of the
    /// margin and what closing would pay all move by the same dollars.
    func marked(at price: Double?) -> SolanaPerpPosition {
        guard let price, let mark, mark > 0 else { return self }
        let moved = size * (price - mark) / mark * (isLong ? 1 : -1)
        return SolanaPerpPosition(id: id, market: market, side: side, size: size, collateral: collateral, leverage: leverage,
                                  entry: entry, mark: price, liquidation: liquidation, pnl: pnl + moved,
                                  pnlPercent: collateral > 0 ? pnlPercent + moved / collateral * 100 : pnlPercent, value: value + moved)
    }
}

/// Perps on Solana, paid from the same balance as bets: the USDC on the Solana side, topped up
/// from the wallet's AUSD inside the same Face ID when it's short. A close pays back there.
@MainActor @Observable
final class SolanaPerpsAccount {
    static let shared = SolanaPerpsAccount()

    /// How a trade went: whether Jupiter's keeper opened it in time, and whether the
    /// protection asked for was bought (nil when none was asked for).
    struct Opened: Equatable { let filled: Bool; let protected: Bool? }

    private(set) var overview: SolanaPerpsOverview?
    /// Protection bought with trades, by market and side ("SOL-long").
    private(set) var covers: [String: SolanaPerpCover] = [:]

    /// Markets and positions at the live price where there is one (see `SolanaPerpLive`).
    var markets: [SolanaPerpMarket] {
        let live = SolanaPerpLive.shared.prices
        return (overview?.markets ?? []).map { market in
            guard let price = live[market.symbol] else { return market }
            return SolanaPerpMarket(symbol: market.symbol, name: market.name, price: price, change: market.change,
                                    high: market.high, low: market.low, volume: market.volume)
        }
    }
    var positions: [SolanaPerpPosition] {
        let live = SolanaPerpLive.shared.prices
        return (overview?.positions ?? []).map { $0.marked(at: live[$0.market]) }
    }
    var usdc: Double { overview?.usdc ?? 0 }
    var maxLeverage: Double { overview?.maxLeverage ?? 50 }
    var minimum: Double { overview?.minimum ?? 10 }
    /// Open positions at what closing them would pay, for the one balance.
    var value: Double { positions.reduce(0) { $0 + max(0, $1.value) } }

    func market(_ symbol: String) -> SolanaPerpMarket? { markets.first { $0.symbol == symbol } }

    private static func coverKey(_ market: String, _ long: Bool) -> String { "\(market)-\(long ? "long" : "short")" }
    private static func coversKey(_ owner: String) -> String { "desk.perps.covers." + owner }

    /// The protection still running on a position, if it was opened with some.
    func cover(for position: SolanaPerpPosition) -> SolanaPerpCover? {
        covers[Self.coverKey(position.market, position.isLong)].flatMap { $0.end > .now ? $0 : nil }
    }

    private func loadCovers(_ owner: String?) {
        guard let owner, let data = UserDefaults.standard.data(forKey: Self.coversKey(owner)),
              let saved = try? JSONDecoder().decode([String: SolanaPerpCover].self, from: data) else { covers = [:]; return }
        covers = saved.filter { $0.value.end > .now.addingTimeInterval(-3_600) }
    }

    private func saveCovers(_ owner: String) {
        if let data = try? JSONEncoder().encode(covers) { UserDefaults.standard.set(data, forKey: Self.coversKey(owner)) }
    }

    func refresh() async {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-solana-perps-demo") {
            let markets = (try? await SolanaPerpsAPI.overview(owner: nil))?.markets ?? []
            let sol = markets.first { $0.symbol == "SOL" }?.price ?? 72.8
            overview = SolanaPerpsOverview(markets: markets, maxLeverage: 50, minimum: 10, usdc: 24.5, sol: 0.02, positions: [
                SolanaPerpPosition(id: "demo", market: "SOL", side: "long", size: 50, collateral: 10, leverage: 5, entry: sol * 0.985, mark: sol,
                                   liquidation: sol * 0.985 * 0.805, pnl: 0.71, pnlPercent: 7.1, value: 10.71),
            ])
            covers = ["SOL-long": SolanaPerpCover(market: "SOL", long: true, stake: 5, payout: 10.4, end: .now.addingTimeInterval(4 * 86_400), bet: nil,
                                                  level: (sol * 0.985 * 0.82 / 5).rounded(.up) * 5)]
            return
        }
        #endif
        let owner = PredictionsAccount.shared.owner
        if covers.isEmpty { loadCovers(owner) }
        if let fresh = try? await SolanaPerpsAPI.overview(owner: owner), owner == PredictionsAccount.shared.owner {
            overview = fresh
            SolanaPerpLive.shared.anchor(fresh.markets)
        }
    }

    /// Keeps prices and positions fresh while a screen that shows them is open.
    func keepFresh(wallet: String?, every seconds: Double = 10) async {
        PredictionsAccount.shared.bind(wallet: wallet)
        loadCovers(PredictionsAccount.shared.owner)
        while !Task.isCancelled {
            await refresh()
            try? await Task.sleep(for: .seconds(seconds))
        }
    }

    /// Opens a position under one Face ID: tops the Solana side up from the wallet if it's
    /// short of USDC, sets it up for fees the first time, then signs the trade Jupiter built.
    /// With `protection`, `cover` dollars also buy the market that pays if the coin touches the
    /// trade's liquidation price, in the same Face ID, after the trade itself is sent.
    /// Returns once Jupiter's keeper has opened it (or after about 45 seconds, still pending).
    func open(market: String, long: Bool, usd: Double, leverage: Double, protection: SolanaPerpProtection? = nil, cover: Double = 0,
              model: AppModel, progress: @escaping @MainActor @Sendable (String) -> Void) async throws -> Opened {
        guard let wallet = model.address else { throw BetsAPI.Failure(sentence: "Sign in to trade.", reason: "off") }
        let predictions = PredictionsAccount.shared
        let protecting = protection != nil && cover > 0
        let total = usd + (protecting ? cover : 0)
        let short = max(0, total + predictions.setUp - usdc)
        if short > 0 { try await model.coverFromTrading(short * 1.012 + 0.05, progress: progress) }
        let inWallet = model.walletAUSD.value ?? .zero
        // Jupiter keeps one position per market and side, so a second trade grows the first.
        let before = Dictionary(positions.map { ($0.id, $0.size) }, uniquingKeysWith: { a, _ in a })
        let protected: Bool? = try await model.withWalletAndSolana { [self] walletKey, solana in
            let owner = solana.address
            await predictions.adopt(owner)
            await self.refresh()
            let needed = { @Sendable @MainActor in total + predictions.setUp - self.usdc }
            try await predictions.fund(short: max(0, await needed()), inWallet: inWallet, wallet: wallet, owner: owner,
                                       walletKey: walletKey, solana: solana, progress: progress) {
                await self.refresh()
                return await needed() <= 0.005
            }
            await progress("Opening your trade…")
            let trade = try await SolanaPerpsAPI.open(owner: owner, market: market, long: long, usd: usd, leverage: leverage)
            let signed = try PredictionsAccount.read(trade.transaction).signed(by: solana, following: SolanaPrograms.perpTrade)
            try await SolanaPerpsAPI.send(signed, action: trade.action)
            guard protecting, let protection else { return nil }
            // The trade is out; protection failing now must not read as the trade failing.
            await progress("Covering it…")
            do {
                let order = try await BetsAPI.order(owner: owner, event: protection.event, market: protection.market, side: protection.side, usd: cover,
                                                    price: protection.price, purpose: "protect")
                let bet = try PredictionsAccount.read(order.transaction).signed(by: solana, allowing: SolanaPrograms.prediction)
                try await BetsAPI.send(bet)
                // A share pays a dollar, so what was bought is what it pays.
                await self.remember(SolanaPerpCover(market: market, long: long, stake: cover, payout: order.order.shares ?? cover * protection.pays,
                                                    end: protection.endDate, bet: order.order.position, level: protection.level), owner: owner)
                return true
            } catch {
                return false
            }
        }
        progress("Waiting for Jupiter…")
        for _ in 0..<30 {
            try? await Task.sleep(for: .milliseconds(1_500))
            await refresh()
            if positions.contains(where: { $0.market == market && $0.isLong == long && $0.size > (before[$0.id] ?? 0) + 0.01 }) {
                await model.refreshBalances()
                await predictions.refresh()
                return Opened(filled: true, protected: protected)
            }
        }
        return Opened(filled: false, protected: protected)
    }

    private func remember(_ cover: SolanaPerpCover, owner: String) {
        covers[Self.coverKey(cover.market, cover.long)] = cover
        saveCovers(owner)
    }

    /// Closes a position whole under one Face ID; the money lands back on the Solana side as
    /// USDC, part of the one balance. Protection still running on it is sold in the same Face
    /// ID, since it no longer protects anything. Returns what Jupiter quoted to pay out.
    func close(_ position: SolanaPerpPosition, model: AppModel, progress: @escaping @MainActor @Sendable (String) -> Void) async throws -> Double? {
        let key = Self.coverKey(position.market, position.isLong)
        let running = cover(for: position).flatMap { cover in
            PredictionsAccount.shared.bets.first { $0.id == cover.bet && !$0.claimable && !$0.claimed }
        }
        let quoted = try await model.withSolana { [self] solana in
            let trade = try await SolanaPerpsAPI.close(owner: solana.address, position: position.id)
            let signed = try PredictionsAccount.read(trade.transaction).signed(by: solana, following: SolanaPrograms.perpTrade)
            await progress("Closing…")
            try await SolanaPerpsAPI.send(signed, action: trade.action)
            if let running {
                await progress("Selling its cover…")
                if let sale = try? await BetsAPI.sell(owner: solana.address, position: running.id),
                   let sold = try? PredictionsAccount.read(sale.transaction).signed(by: solana, allowing: SolanaPrograms.prediction) {
                    try? await BetsAPI.send(sold)
                }
            }
            await self.forget(key, owner: solana.address)
            return trade.quote.receive
        }
        for _ in 0..<30 {
            try? await Task.sleep(for: .milliseconds(1_500))
            await refresh()
            if !positions.contains(where: { $0.id == position.id }) { break }
        }
        await PredictionsAccount.shared.refresh()
        return quoted
    }

    private func forget(_ key: String, owner: String) {
        guard covers.removeValue(forKey: key) != nil else { return }
        saveCovers(owner)
    }
}
