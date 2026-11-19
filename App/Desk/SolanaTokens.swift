import DeskAuth
import DeskChain
import DeskMoney
import Foundation

/// What a Solana token's launch and ownership say about it, from Jupiter's audit.
struct SpotSafety: Codable, Hashable, Sendable {
    let mintRenounced: Bool
    let freezeRenounced: Bool
    let topHolders: Double?
    let organic: String?
}

/// A Solana token the account holds, priced.
struct SolanaHeldToken: Decodable, Identifiable, Equatable {
    let token: TrendingSpotToken
    let amount: Double
    let value: Double?
    var id: String { token.contract }

    private enum Keys: String, CodingKey { case amount, value }

    init(from decoder: Decoder) throws {
        token = try TrendingSpotToken(from: decoder)
        let container = try decoder.container(keyedBy: Keys.self)
        amount = try container.decodeIfPresent(Double.self, forKey: .amount) ?? 0
        value = try container.decodeIfPresent(Double.self, forKey: .value)
    }

    init(token: TrendingSpotToken, amount: Double, value: Double?) {
        self.token = token
        self.amount = amount
        self.value = value
    }
}

/// A swap Jupiter built for the owner to sign.
struct SolanaTokenOrder: Decodable {
    let transaction: String
    let request: String
    let side: String
    let out: String
    let outUsd: Double?
    let impact: Double?
}

enum SolanaTokensAPI {
    private struct Holdings: Decodable { let tokens: [SolanaHeldToken] }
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
            throw BetsAPI.Failure(sentence: refusal?.error ?? "Tokens couldn't be reached right now.", reason: refusal?.reason)
        }
        return try JSONDecoder().decode(Body.self, from: data)
    }

    static func holdings(owner: String) async throws -> [SolanaHeldToken] {
        let held: Holdings = try await call("meme-holdings", query: [.init(name: "owner", value: owner)])
        return held.tokens
    }

    static func buy(owner: String, mint: String, symbol: String, usd: Double) async throws -> SolanaTokenOrder {
        try await call("meme-order", post: ["owner": owner, "mint": mint, "symbol": symbol, "side": "buy", "usd": usd])
    }

    static func sell(owner: String, mint: String, symbol: String, fraction: Double) async throws -> SolanaTokenOrder {
        try await call("meme-order", post: ["owner": owner, "mint": mint, "symbol": symbol, "side": "sell", "fraction": fraction])
    }

    static func send(_ signed: Data, request: String) async throws -> String {
        let sent: Sent = try await call("meme-send", post: ["transaction": signed.base64EncodedString(), "request": request])
        return sent.signature
    }
}

/// Solana tokens, memecoins included, bought from and sold back into the one balance: the USDC
/// on the Solana side, topped up from the wallet's AUSD inside the same Face ID when it's short.
@MainActor @Observable
final class SolanaTokensAccount {
    static let shared = SolanaTokensAccount()

    private(set) var tokens: [SolanaHeldToken] = []
    private(set) var loaded = false

    /// What the tokens would fetch now, for the one balance.
    var value: Double { tokens.reduce(0) { $0 + ($1.value ?? 0) } }

    func holding(_ mint: String) -> SolanaHeldToken? { tokens.first { $0.token.contract == mint } }

    func refresh() async {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-solana-tokens-demo") {
            let token = TrendingSpotToken(
                id: "501:CIGRxn4kDHJPn1PvoAEZRhYcHbeZM9Uh8Wjb7cE8pump", chainIndex: "501", chainName: "Solana", symbol: "CIGR", name: "CIGR",
                logoURL: "", contract: "CIGRxn4kDHJPn1PvoAEZRhYcHbeZM9Uh8Wjb7cE8pump", decimals: 6, quotable: true, buyable: true, nativeSymbol: "SOL",
                explorerURL: "", price: 0.01179, change: 18.4, marketCap: 11_280_000, volume24H: 4_100_000, liquidity: 132_000, holders: 8_900,
                communityRecognized: nil, riskLevel: nil)
            tokens = [SolanaHeldToken(token: token, amount: 1_204.5, value: 14.2)]
            loaded = true
            return
        }
        #endif
        guard let owner = PredictionsAccount.shared.owner else { tokens = []; loaded = true; return }
        if let fresh = try? await SolanaTokensAPI.holdings(owner: owner), owner == PredictionsAccount.shared.owner {
            tokens = fresh
            loaded = true
        }
    }

    func keepFresh(wallet: String?, every seconds: Double = 20) async {
        PredictionsAccount.shared.bind(wallet: wallet)
        while !Task.isCancelled {
            await refresh()
            try? await Task.sleep(for: .seconds(seconds))
        }
    }

    /// Buys `usd` of a token under one Face ID: tops the Solana side up from the wallet when
    /// it's short of USDC, sets it up for fees the first time, then signs Jupiter's swap.
    /// Returns the swap's signature once Jupiter has landed it.
    func buy(_ token: TrendingSpotToken, usd: Double, model: AppModel, progress: @escaping @MainActor @Sendable (String) -> Void) async throws -> String {
        guard let wallet = model.address else { throw BetsAPI.Failure(sentence: "Sign in to buy.", reason: "off") }
        let inWallet = model.walletAUSD.value ?? .zero
        let predictions = PredictionsAccount.shared
        let perps = SolanaPerpsAccount.shared
        let signature: String = try await model.withWalletAndSolana { walletKey, solana in
            let owner = solana.address
            await predictions.adopt(owner)
            await perps.refresh()
            // Swaps spend USDC itself, which the perps reading reports on its own.
            let needed = { @Sendable @MainActor in usd + predictions.setUp - perps.usdc }
            try await predictions.fund(short: max(0, await needed()), inWallet: inWallet, wallet: wallet, owner: owner,
                                       walletKey: walletKey, solana: solana, progress: progress) {
                await perps.refresh()
                return await needed() <= 0.005
            }
            await progress("Buying \(token.symbol)…")
            let order = try await SolanaTokensAPI.buy(owner: owner, mint: token.contract, symbol: token.symbol, usd: usd)
            let signed = try PredictionsAccount.read(order.transaction).signed(by: solana, allowing: SolanaPrograms.tokenSwap)
            return try await SolanaTokensAPI.send(signed, request: order.request)
        }
        await settle()
        await model.refreshBalances()
        return signature
    }

    /// Sells a share of a holding under one Face ID; the dollars land on the Solana side as
    /// USDC, part of the one balance. Returns what Jupiter quoted to pay.
    func sell(_ held: SolanaHeldToken, fraction: Double, model: AppModel, progress: @escaping @MainActor @Sendable (String) -> Void) async throws -> Double? {
        let quoted: Double? = try await model.withSolana { solana in
            await progress("Selling \(held.token.symbol)…")
            let order = try await SolanaTokensAPI.sell(owner: solana.address, mint: held.token.contract, symbol: held.token.symbol, fraction: fraction)
            let signed = try PredictionsAccount.read(order.transaction).signed(by: solana, allowing: SolanaPrograms.tokenSwap)
            _ = try await SolanaTokensAPI.send(signed, request: order.request)
            return order.outUsd
        }
        await settle()
        return quoted
    }

    /// Ultra answers once the swap has landed; holdings follow within a few seconds.
    private func settle() async {
        for _ in 0..<4 {
            try? await Task.sleep(for: .milliseconds(1_500))
            await refresh()
        }
        await PredictionsAccount.shared.refresh()
        await SolanaPerpsAccount.shared.refresh()
    }
}
