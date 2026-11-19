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

/// What protecting a trade would buy: the side of the coin's 15-minute Up or Down window that
/// wins if the trade goes wrong, and what each dollar staked on it pays (fees in).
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

    var startDate: Date { Date(timeIntervalSince1970: start) }
    var endDate: Date { Date(timeIntervalSince1970: end) }
    var hasStarted: Bool { startDate <= .now }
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
}

enum SolanaPerpsAPI {
    private struct Sent: Decodable { let signature: String }
    private struct Refusal: Decodable { let error: String?; let reason: String? }

    private static var base: URL {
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

    static func protection(market: String, long: Bool) async throws -> SolanaPerpProtection {
        try await call("perp-protect", query: [.init(name: "market", value: market), .init(name: "side", value: long ? "long" : "short")])
    }

    static func close(owner: String, position: String) async throws -> SolanaPerpTrade {
        try await call("perp-close", post: ["owner": owner, "position": position])
    }

    static func send(_ signed: Data, action: String) async throws {
        let _: Sent = try await call("perp-send", post: ["transaction": signed.base64EncodedString(), "action": action])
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

    var markets: [SolanaPerpMarket] { overview?.markets ?? [] }
    var positions: [SolanaPerpPosition] { overview?.positions ?? [] }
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
            let end = Date(timeIntervalSince1970: (Date.now.timeIntervalSince1970 / 900).rounded(.up) * 900)
            covers = ["SOL-long": SolanaPerpCover(market: "SOL", long: true, stake: 5, payout: 9.6, end: end, bet: nil)]
            return
        }
        #endif
        let owner = PredictionsAccount.shared.owner
        if covers.isEmpty { loadCovers(owner) }
        if let fresh = try? await SolanaPerpsAPI.overview(owner: owner), owner == PredictionsAccount.shared.owner { overview = fresh }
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
    /// With `protection`, `cover` dollars also go on the Up or Down window that pays if the coin
    /// turns against the trade, in the same Face ID, after the trade itself is sent.
    /// Returns once Jupiter's keeper has opened it (or after about 45 seconds, still pending).
    func open(market: String, long: Bool, usd: Double, leverage: Double, protection: SolanaPerpProtection? = nil, cover: Double = 0,
              model: AppModel, progress: @escaping @MainActor @Sendable (String) -> Void) async throws -> Opened {
        guard let wallet = model.address else { throw BetsAPI.Failure(sentence: "Sign in to trade.", reason: "off") }
        let inWallet = model.walletAUSD.value ?? .zero
        let predictions = PredictionsAccount.shared
        let protecting = protection != nil && cover > 0
        let total = usd + (protecting ? cover : 0)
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
            let signed = try PredictionsAccount.read(trade.transaction).signed(by: solana, allowing: SolanaPrograms.perps)
            try await SolanaPerpsAPI.send(signed, action: trade.action)
            guard protecting, let protection else { return nil }
            // The trade is out; protection failing now must not read as the trade failing.
            await progress("Protecting it…")
            do {
                let order = try await BetsAPI.order(owner: owner, event: protection.event, market: protection.market, side: protection.side, usd: cover,
                                                    purpose: "protect")
                let bet = try PredictionsAccount.read(order.transaction).signed(by: solana, allowing: SolanaPrograms.prediction)
                try await BetsAPI.send(bet)
                await self.remember(SolanaPerpCover(market: market, long: long, stake: cover, payout: cover * protection.pays,
                                                    end: protection.endDate, bet: order.order.position), owner: owner)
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
            let signed = try PredictionsAccount.read(trade.transaction).signed(by: solana, allowing: SolanaPrograms.perps)
            await progress("Closing…")
            try await SolanaPerpsAPI.send(signed, action: trade.action)
            if let running {
                await progress("Selling its protection…")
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
