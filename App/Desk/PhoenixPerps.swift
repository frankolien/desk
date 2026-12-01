import DeskAuth
import DeskChain
import DeskMoney
import DeskUI
import Foundation

/// A Phoenix perps market as Desk's server reads it (web/api/_phoenix.mjs).
struct PhoenixMarket: Decodable, Identifiable, Equatable, Hashable {
    enum Kind: String, Decodable, CaseIterable { case crypto, stock, commodity, fx }

    let symbol: String
    let name: String
    let kind: Kind
    let logo: String?
    let price: Double?
    let change: Double?
    let volume: Double?
    let openInterest: Double?
    /// Funding over eight hours, in percent.
    let funding: Double?
    let maxLeverage: Double
    /// The share of a position's value its collateral must stay above.
    let maintenance: Double
    let baseDecimals: Int
    let takerFee: Double
    let builderFee: Double
    let afterHours: Bool
    var id: String { symbol }

    /// What a trade buys and where Phoenix would liquidate it, worked out the way Phoenix
    /// estimates it (web/api/_phoenix.mjs, `quote`): filled at the worst price the order allows.
    func quote(long: Bool, usd: Double, leverage: Double) -> PhoenixQuote? {
        guard let price, price > 0, usd > 0, leverage > 0 else { return nil }
        let lots = pow(10, Double(baseDecimals))
        let quantity = (usd * leverage / price * lots).rounded(.down) / lots
        guard quantity > 0 else { return nil }
        let worst = price * (long ? 1.02 : 0.98)
        let liquidation = long
            ? (quantity * worst - usd) / (quantity * (1 - maintenance))
            : (usd + quantity * worst) / (quantity * (1 + maintenance))
        let size = quantity * price
        return PhoenixQuote(quantity: quantity, size: size, liquidation: liquidation > 0 ? liquidation : nil,
                            phoenixFee: size * takerFee, deskFee: size * builderFee)
    }
}

extension PhoenixMarket {
    /// The same market at a newer price, change and volume.
    func live(price: Double?, change: Double?, volume: Double?) -> PhoenixMarket {
        PhoenixMarket(symbol: symbol, name: name, kind: kind, logo: logo, price: price ?? self.price, change: change ?? self.change,
                      volume: volume ?? self.volume, openInterest: openInterest, funding: funding, maxLeverage: maxLeverage,
                      maintenance: maintenance, baseDecimals: baseDecimals, takerFee: takerFee, builderFee: builderFee, afterHours: afterHours)
    }
}

/// Phoenix's own market stream (wss://perp-api.phoenix.trade/v1/ws, `marketStatsV2`): every
/// market's mark price, the day's change and volume, about once a second.
@MainActor
final class PhoenixLive {
    static let shared = PhoenixLive()

    struct Stat { let price: Double; let change: Double?; let volume: Double? }

    private var socket: URLSessionWebSocketTask?
    private var watchers = 0
    private var generation = 0
    private var lastPublished = Date.distantPast
    /// The newest figures heard, laid back over each fresh read of the list from the server.
    private(set) var latest: [String: Stat] = [:]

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
        }
    }

    private func connect() {
        generation += 1
        let mine = generation
        guard let url = URL(string: "wss://perp-api.phoenix.trade/v1/ws") else { return }
        let task = URLSession.shared.webSocketTask(with: url)
        socket = task
        task.resume()
        task.send(.string(#"{"type":"subscribe","subscription":{"channel":"marketStatsV2"}}"#)) { _ in }
        Task {
            while mine == generation {
                guard let message = try? await task.receive() else {
                    try? await Task.sleep(for: .seconds(2))
                    if mine == generation, watchers > 0 { connect() }
                    return
                }
                guard case .string(let text) = message, let stats = Self.stats(text), !stats.isEmpty else { continue }
                latest.merge(stats) { $1 }
                // About once a second for every market; the list redraws at most twice a second.
                guard Date.now.timeIntervalSince(lastPublished) >= 0.5 else { continue }
                lastPublished = .now
                PhoenixPerps.shared.apply(stats)
            }
        }
    }

    nonisolated private static func stats(_ text: String) -> [String: Stat]? {
        guard let data = text.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              object["channel"] as? String == "marketStatsV2", let rows = object["stats"] as? [[String: Any]] else { return nil }
        var out: [String: Stat] = [:]
        for row in rows {
            guard let symbol = row["symbol"] as? String, let mark = row["markPrice"] as? Double, mark > 0 else { continue }
            let previous = row["prevDayMarkPrice"] as? Double
            out[symbol] = Stat(price: mark, change: previous.flatMap { $0 > 0 ? (mark / $0 - 1) * 100 : nil }, volume: row["dayVolumeUsd"] as? Double)
        }
        return out
    }
}

struct PhoenixQuote: Equatable {
    let quantity: Double
    let size: Double
    let liquidation: Double?
    let phoenixFee: Double
    let deskFee: Double
    var fees: Double { phoenixFee + deskFee }
}

struct PhoenixPosition: Decodable, Identifiable, Equatable {
    let symbol: String
    let name: String
    let kind: PhoenixMarket.Kind
    let logo: String?
    let side: String
    let size: Double
    let entry: Double?
    let mark: Double?
    let liquidation: Double?
    let isolated: Bool
    let value: Double?
    let pnl: Double
    let pnlPercent: Double?
    let leverage: Double?
    var id: String { symbol + side }
    var isLong: Bool { side == "long" }
}

struct PhoenixAccountState: Decodable, Equatable {
    let registered: Bool
    /// Dollars in the Phoenix account outside any position.
    let idle: Double
    /// USDC and SOL in the wallet itself.
    let usdc: Double?
    let sol: Double?
    /// What the next trade needs moved across on top of its stake (SOL for the account, the first time).
    let setUp: Double
    let positions: [PhoenixPosition]
}

/// One step of opening or closing, for the phone to sign.
struct PhoenixStep: Decodable {
    struct Quote: Decodable { let quantity: Double?; let size: Double?; let liquidation: Double?; let fee: Double?; let stake: Double? }
    let step: String
    let transaction: String?
    let request: String?
    let onboarder: String?
    let quote: Quote?
    let receive: Double?
}

enum PhoenixAPI {
    private struct Sent: Decodable { let signature: String }
    private struct Refusal: Decodable { let error: String?; let reason: String? }
    struct Markets: Decodable { let markets: [PhoenixMarket]; let minimum: Double }
    private struct Candles: Decodable {
        struct Bar: Decodable { let t: Double; let o: Double; let h: Double; let l: Double; let c: Double; let v: Double? }
        let candles: [Bar]
    }

    private static func call<Body: Decodable>(_ view: String, query: [URLQueryItem] = [], post: [String: Any]? = nil) async throws -> Body {
        var components = URLComponents(url: SolanaPerpsAPI.base, resolvingAgainstBaseURL: false)!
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
            throw BetsAPI.Failure(sentence: refusal?.error ?? "Phoenix couldn't be reached right now.", reason: refusal?.reason)
        }
        return try JSONDecoder().decode(Body.self, from: data)
    }

    static func markets() async throws -> Markets { try await call("phx-markets") }

    static func account(owner: String) async throws -> PhoenixAccountState {
        try await call("phx-account", query: [.init(name: "owner", value: owner)])
    }

    static func candles(symbol: String, interval: String, count: Int) async throws -> [ChartCandle] {
        let body: Candles = try await call("phx-candles", query: [.init(name: "symbol", value: symbol), .init(name: "interval", value: interval),
                                                                 .init(name: "count", value: String(count))])
        return body.candles.map { ChartCandle(open: $0.o, high: $0.h, low: $0.l, close: $0.c, volume: $0.v, time: $0.t) }
    }

    static func detail(symbol: String) async throws -> PhoenixMarketDetail {
        try await call("phx-market", query: [.init(name: "symbol", value: symbol)])
    }

    static func traders(symbol: String) async throws -> PhoenixMarketTraders {
        try await call("phx-market-traders", query: [.init(name: "symbol", value: symbol)])
    }

    static func cover(symbol: String, long: Bool, usd: Double, leverage: Double) async throws -> SolanaPerpProtection {
        try await call("phx-cover", query: [.init(name: "symbol", value: symbol), .init(name: "side", value: long ? "long" : "short"),
                                             .init(name: "usd", value: String(usd)), .init(name: "leverage", value: String(leverage))])
    }

    static func open(owner: String, symbol: String, long: Bool, usd: Double, leverage: Double) async throws -> PhoenixStep {
        try await call("phx-open", post: ["owner": owner, "symbol": symbol, "side": long ? "long" : "short", "usd": usd, "leverage": leverage])
    }

    static func close(owner: String, symbol: String) async throws -> PhoenixStep {
        try await call("phx-close", post: ["owner": owner, "symbol": symbol])
    }

    static func send(_ signed: Data, owner: String, step: String, onboarder: String?) async throws {
        var post: [String: Any] = ["owner": owner, "step": step, "transaction": signed.base64EncodedString()]
        if let onboarder { post["onboarder"] = onboarder }
        let _: Sent = try await call("phx-send", post: post)
    }
}

/// Phoenix perps: 100+ markets on Solana, each trade an isolated position paid from the same
/// balance as everything else. A trade is a few steps signed in one Face ID (the account the
/// first time, the dollars it needs, the order); `open` walks them, asking the server for each
/// one after the last has landed.
@MainActor @Observable
final class PhoenixPerps {
    static let shared = PhoenixPerps()

    private(set) var markets: [PhoenixMarket] = []
    private(set) var minimum: Double = 5
    private(set) var account: PhoenixAccountState?
    private(set) var failed = false
    /// Cover bought with Phoenix trades, by "SOL-long", kept apart from Jupiter's.
    private(set) var covers: [String: SolanaPerpCover] = [:]

    var positions: [PhoenixPosition] { account?.positions.filter(\.isolated) ?? [] }
    /// What is at Phoenix, in dollars: its idle deposit and each position's equity.
    var worth: Double { (account?.idle ?? 0) + positions.reduce(0) { $0 + max(0, $1.value ?? 0) } }
    func market(_ symbol: String) -> PhoenixMarket? { markets.first { $0.symbol == symbol } }

    /// Newer prices from the stream, laid over the last read of the list.
    func apply(_ stats: [String: PhoenixLive.Stat]) {
        let updated = markets.map { market in
            stats[market.symbol].map { market.live(price: $0.price, change: $0.change, volume: $0.volume) } ?? market
        }
        if updated != markets { markets = updated }
    }
    func cover(for position: PhoenixPosition) -> SolanaPerpCover? {
        covers[Self.coverKey(position.symbol, position.isLong)].flatMap { $0.end > .now ? $0 : nil }
    }

    func loadMarkets() async {
        #if DEBUG
        if let demo = PhoenixDemo.markets { markets = demo; return }
        #endif
        if let fresh = try? await PhoenixAPI.markets() {
            markets = fresh.markets
            if !PhoenixLive.shared.latest.isEmpty { apply(PhoenixLive.shared.latest) }
            minimum = fresh.minimum
            failed = false
        } else if markets.isEmpty {
            failed = true
        }
    }

    func refresh() async {
        await loadMarkets()
        guard let owner = PredictionsAccount.shared.owner else { return }
        if covers.isEmpty { loadCovers(owner) }
        if let fresh = try? await PhoenixAPI.account(owner: owner), owner == PredictionsAccount.shared.owner { account = fresh }
    }

    /// Only the account, for the balance on Home: no market list.
    func keepAccountFresh(wallet: String?, every seconds: Double = 30) async {
        PredictionsAccount.shared.bind(wallet: wallet)
        while !Task.isCancelled {
            if let owner = PredictionsAccount.shared.owner, let fresh = try? await PhoenixAPI.account(owner: owner),
               owner == PredictionsAccount.shared.owner { account = fresh }
            try? await Task.sleep(for: .seconds(seconds))
        }
    }

    func keepFresh(wallet: String?, every seconds: Double = 8) async {
        PredictionsAccount.shared.bind(wallet: wallet)
        while !Task.isCancelled {
            await refresh()
            try? await Task.sleep(for: .seconds(seconds))
        }
    }

    /// Opens an isolated position under one Face ID: the Solana side topped up from the wallet
    /// if it's short, then each Phoenix step signed as the server builds it, then the cover.
    func open(market: PhoenixMarket, long: Bool, usd: Double, leverage: Double, protection: SolanaPerpProtection?, cover: Double,
              model: AppModel, progress: @escaping @MainActor @Sendable (String) -> Void) async throws -> Bool? {
        guard let wallet = model.address else { throw BetsAPI.Failure(sentence: "Sign in to trade.", reason: "off") }
        let predictions = PredictionsAccount.shared
        let protecting = protection != nil && cover > 0
        await refresh()
        let inPhoenix = account?.idle ?? 0
        let setUp = account?.setUp ?? 3
        let total = max(0, usd - inPhoenix) + (protecting ? cover : 0) + setUp + predictions.setUp
        let have = { @MainActor in self.account?.usdc ?? SolanaPerpsAccount.shared.usdc }
        let short = max(0, total - have())
        if short > 0 { try await model.coverFromTrading(short * 1.012 + 0.05, progress: progress) }
        let inWallet = model.walletAUSD.value ?? .zero
        return try await model.withWalletAndSolana { [self] walletKey, solana in
            let owner = solana.address
            await predictions.adopt(owner)
            await self.refresh()
            try await predictions.fund(short: max(0, total - have()), inWallet: inWallet, wallet: wallet, owner: owner,
                                       walletKey: walletKey, solana: solana, progress: progress) {
                await self.refresh()
                return await total - have() <= 0.01
            }
            // Each step lands before the next is built: Phoenix reads the account when it builds an order.
            var opened = false
            for _ in 0..<6 {
                let step = try await PhoenixAPI.open(owner: owner, symbol: market.symbol, long: long, usd: usd, leverage: leverage)
                guard let transaction = step.transaction else { break }
                switch step.step {
                case "fuel":
                    await progress("Setting up…")
                    let signed = try PredictionsAccount.read(transaction).signed(by: solana, allowing: SolanaPrograms.quotedSwap)
                    try await BetsAPI.sendFuel(signed, request: step.request ?? "")
                case "register":
                    await progress("Opening your Phoenix account…")
                    let signed = try PredictionsAccount.read(transaction).signed(by: solana, following: SolanaPrograms.phoenixStep)
                    try await PhoenixAPI.send(signed, owner: owner, step: "register", onboarder: step.onboarder)
                case "deposit":
                    await progress("Moving money to Phoenix…")
                    let signed = try PredictionsAccount.read(transaction).signed(by: solana, following: SolanaPrograms.phoenixStep)
                    try await PhoenixAPI.send(signed, owner: owner, step: "deposit", onboarder: nil)
                default:
                    await progress("Opening your trade…")
                    let signed = try PredictionsAccount.read(transaction).signed(by: solana, following: SolanaPrograms.phoenixStep)
                    try await PhoenixAPI.send(signed, owner: owner, step: "order", onboarder: nil)
                    opened = true
                }
                if opened { break }
                try await self.waitForStep(step.step)
            }
            guard opened else { throw BetsAPI.Failure(sentence: "Phoenix didn't take this trade. Nothing was spent on it.", reason: "steps") }
            guard protecting, let protection else { return nil }
            await progress("Covering it…")
            do {
                let order = try await BetsAPI.order(owner: owner, event: protection.event, market: protection.market, side: protection.side, usd: cover,
                                                    price: protection.price, purpose: "protect")
                let bet = try PredictionsAccount.read(order.transaction).signed(by: solana, allowing: SolanaPrograms.prediction)
                try await BetsAPI.send(bet)
                await self.remember(SolanaPerpCover(market: market.symbol, long: long, stake: cover, payout: order.order.shares ?? cover * protection.pays,
                                                    end: protection.endDate, bet: order.order.position, level: protection.level), owner: owner)
                return true
            } catch {
                return false
            }
        }
    }

    /// Closes a position whole under one Face ID: the position, then its dollars back to the
    /// wallet as USDC, and any cover still running on it sold. Returns what it paid back.
    func close(_ position: PhoenixPosition, model: AppModel, progress: @escaping @MainActor @Sendable (String) -> Void) async throws -> Double? {
        let running = cover(for: position).flatMap { cover in
            PredictionsAccount.shared.bets.first { $0.id == cover.bet && !$0.claimable && !$0.claimed }
        }
        let paid = try await model.withSolana { [self] solana in
            let owner = solana.address
            var back: Double?
            for _ in 0..<4 {
                let step = try await PhoenixAPI.close(owner: owner, symbol: position.symbol)
                guard let transaction = step.transaction else { break }
                await progress(step.step == "close" ? "Closing…" : "Moving money back…")
                let signed = try PredictionsAccount.read(transaction).signed(by: solana, following: SolanaPrograms.phoenixStep)
                try await PhoenixAPI.send(signed, owner: owner, step: step.step, onboarder: nil)
                if step.step == "close" { back = step.receive }
                if step.step == "withdraw" { break }
                try await self.waitForStep(step.step)
            }
            if let running {
                await progress("Selling its cover…")
                if let sale = try? await BetsAPI.sell(owner: owner, position: running.id),
                   let sold = try? PredictionsAccount.read(sale.transaction).signed(by: solana, allowing: SolanaPrograms.prediction) {
                    try? await BetsAPI.send(sold)
                }
            }
            await self.forget(Self.coverKey(position.symbol, position.isLong), owner: owner)
            return back
        }
        await refresh()
        await PredictionsAccount.shared.refresh()
        return paid
    }

    /// Waits until Phoenix's view of the account shows what a sent step did.
    private func waitForStep(_ step: String) async throws {
        let before = account
        for _ in 0..<20 {
            try? await Task.sleep(for: .milliseconds(1_200))
            await refresh()
            guard let now = account else { continue }
            switch step {
            case "fuel": if now.setUp == 0 || (now.sol ?? 0) > (before?.sol ?? 0) + 0.001 { return }
            case "register": if now.registered { return }
            case "deposit": if now.idle > (before?.idle ?? 0) + 0.009 { return }
            case "close": if now.positions.count < (before?.positions.count ?? 0) || now.idle > (before?.idle ?? 0) + 0.009 { return }
            default: return
            }
        }
        throw BetsAPI.Failure(sentence: "Phoenix is taking longer than usual. Your money is safe; try again in a moment.", reason: "slow")
    }

    private static func coverKey(_ symbol: String, _ long: Bool) -> String { "\(symbol)-\(long ? "long" : "short")" }
    private static func coversKey(_ owner: String) -> String { "desk.phoenix.covers." + owner }

    private func loadCovers(_ owner: String) {
        guard let data = UserDefaults.standard.data(forKey: Self.coversKey(owner)),
              let saved = try? JSONDecoder().decode([String: SolanaPerpCover].self, from: data) else { return }
        covers = saved.filter { $0.value.end > .now.addingTimeInterval(-3_600) }
    }

    private func remember(_ cover: SolanaPerpCover, owner: String) {
        covers[Self.coverKey(cover.market, cover.long)] = cover
        if let data = try? JSONEncoder().encode(covers) { UserDefaults.standard.set(data, forKey: Self.coversKey(owner)) }
    }

    private func forget(_ key: String, owner: String) {
        guard covers.removeValue(forKey: key) != nil else { return }
        if let data = try? JSONEncoder().encode(covers) { UserDefaults.standard.set(data, forKey: Self.coversKey(owner)) }
    }
}

#if DEBUG
/// `-phoenix-demo`: markets as Phoenix listed them, for screens without the network.
enum PhoenixDemo {
    static var markets: [PhoenixMarket]? {
        guard ProcessInfo.processInfo.arguments.contains("-phoenix-demo") else { return nil }
        func m(_ s: String, _ n: String, _ k: PhoenixMarket.Kind, _ p: Double, _ c: Double, _ v: Double, _ lev: Double) -> PhoenixMarket {
            PhoenixMarket(symbol: s, name: n, kind: k, logo: nil, price: p, change: c, volume: v, openInterest: v / 3, funding: 0.0001, maxLeverage: lev,
                          maintenance: 0.5 / lev, baseDecimals: 2, takerFee: 0.00035, builderFee: 0.0006, afterHours: false)
        }
        return [m("SOL", "Solana", .crypto, 73.8, 4.3, 3_028_856, 25), m("TSLA", "Tesla", .stock, 398.9, 0.4, 1_204_000, 20),
                m("GOLD", "Gold", .commodity, 2_641, -0.3, 880_000, 25), m("EURUSD", "Euro", .fx, 1.05, 0.1, 410_000, 50)]
    }
}
#endif
