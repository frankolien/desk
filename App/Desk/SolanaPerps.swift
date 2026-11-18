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

/// What Jupiter built: the trade to sign, and the terms it quoted.
struct SolanaPerpTrade: Decodable {
    struct Quote: Decodable { let entry: Double?; let liquidation: Double?; let size: Double?; let fee: Double?; let receive: Double?; let pnl: Double? }
    let transaction: String
    let action: String
    let quote: Quote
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

    private(set) var overview: SolanaPerpsOverview?

    var markets: [SolanaPerpMarket] { overview?.markets ?? [] }
    var positions: [SolanaPerpPosition] { overview?.positions ?? [] }
    var usdc: Double { overview?.usdc ?? 0 }
    var maxLeverage: Double { overview?.maxLeverage ?? 50 }
    var minimum: Double { overview?.minimum ?? 10 }
    /// Open positions at what closing them would pay, for the one balance.
    var value: Double { positions.reduce(0) { $0 + max(0, $1.value) } }

    func market(_ symbol: String) -> SolanaPerpMarket? { markets.first { $0.symbol == symbol } }

    func refresh() async {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-solana-perps-demo") {
            let markets = (try? await SolanaPerpsAPI.overview(owner: nil))?.markets ?? []
            let sol = markets.first { $0.symbol == "SOL" }?.price ?? 72.8
            overview = SolanaPerpsOverview(markets: markets, maxLeverage: 50, minimum: 10, usdc: 24.5, sol: 0.02, positions: [
                SolanaPerpPosition(id: "demo", market: "SOL", side: "long", size: 50, collateral: 10, leverage: 5, entry: sol * 0.985, mark: sol,
                                   liquidation: sol * 0.985 * 0.805, pnl: 0.71, pnlPercent: 7.1, value: 10.71),
            ])
            return
        }
        #endif
        let owner = PredictionsAccount.shared.owner
        if let fresh = try? await SolanaPerpsAPI.overview(owner: owner), owner == PredictionsAccount.shared.owner { overview = fresh }
    }

    /// Keeps prices and positions fresh while a screen that shows them is open.
    func keepFresh(wallet: String?, every seconds: Double = 10) async {
        PredictionsAccount.shared.bind(wallet: wallet)
        while !Task.isCancelled {
            await refresh()
            try? await Task.sleep(for: .seconds(seconds))
        }
    }

    /// Opens a position under one Face ID: tops the Solana side up from the wallet if it's
    /// short of USDC, sets it up for fees the first time, then signs the trade Jupiter built.
    /// Returns once Jupiter's keeper has opened it (or after about 45 seconds, still pending).
    func open(market: String, long: Bool, usd: Double, leverage: Double, model: AppModel,
              progress: @escaping @MainActor @Sendable (String) -> Void) async throws -> Bool {
        guard let wallet = model.address else { throw BetsAPI.Failure(sentence: "Sign in to trade.", reason: "off") }
        let inWallet = model.walletAUSD.value ?? .zero
        let predictions = PredictionsAccount.shared
        // Jupiter keeps one position per market and side, so a second trade grows the first.
        let before = Dictionary(positions.map { ($0.id, $0.size) }, uniquingKeysWith: { a, _ in a })
        try await model.withWalletAndSolana { [self] walletKey, solana in
            let owner = solana.address
            await predictions.adopt(owner)
            await self.refresh()
            let needed = { @Sendable @MainActor in usd + predictions.setUp - self.usdc }
            try await predictions.fund(short: max(0, await needed()), inWallet: inWallet, wallet: wallet, owner: owner,
                                       walletKey: walletKey, solana: solana, progress: progress) {
                await self.refresh()
                return await needed() <= 0.005
            }
            await progress("Opening your trade…")
            let trade = try await SolanaPerpsAPI.open(owner: owner, market: market, long: long, usd: usd, leverage: leverage)
            let signed = try PredictionsAccount.read(trade.transaction).signed(by: solana, allowing: SolanaPrograms.perps)
            try await SolanaPerpsAPI.send(signed, action: trade.action)
        }
        progress("Waiting for Jupiter…")
        for _ in 0..<30 {
            try? await Task.sleep(for: .milliseconds(1_500))
            await refresh()
            if positions.contains(where: { $0.market == market && $0.isLong == long && $0.size > (before[$0.id] ?? 0) + 0.01 }) {
                await model.refreshBalances()
                await predictions.refresh()
                return true
            }
        }
        return false
    }

    /// Closes a position whole under one Face ID; the money lands back on the Solana side as
    /// USDC, part of the one balance. Returns what Jupiter quoted to pay out.
    func close(_ position: SolanaPerpPosition, model: AppModel, progress: @escaping @MainActor @Sendable (String) -> Void) async throws -> Double? {
        let quoted = try await model.withSolana { solana in
            let trade = try await SolanaPerpsAPI.close(owner: solana.address, position: position.id)
            let signed = try PredictionsAccount.read(trade.transaction).signed(by: solana, allowing: SolanaPrograms.perps)
            await progress("Closing…")
            try await SolanaPerpsAPI.send(signed, action: trade.action)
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
}
