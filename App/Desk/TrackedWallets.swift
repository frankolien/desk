import Foundation
import Observation

struct TrackedWallet: Codable, Identifiable, Hashable, Sendable {
    let address: String
    var name: String
    var minUsd: Double
    var firstBuysOnly: Bool

    var id: String { Self.key(address) }
    var shortAddress: String { address.count > 12 ? "\(address.prefix(6))…\(address.suffix(4))" : address }
    var displayName: String { name.isEmpty ? shortAddress : name }

    /// A Solana address is case-sensitive base58; an EVM one is the same in any case.
    static func key(_ address: String) -> String { address.hasPrefix("0x") ? address.lowercased() : address }
}

@MainActor
@Observable
final class TrackedWallets {
    static let shared = TrackedWallets()
    static let limit = 25
    private static let key = "desk.tracked"

    private(set) var list: [TrackedWallet]

    init() {
        if let data = UserDefaults.standard.data(forKey: Self.key),
           let stored = try? JSONDecoder().decode([TrackedWallet].self, from: data) {
            list = stored.filter { Self.isValid($0.address) }
        } else {
            list = []
        }
    }

    var isFull: Bool { list.count >= Self.limit }

    func isTracking(_ address: String) -> Bool { list.contains { $0.id == TrackedWallet.key(address) } }

    func wallet(for address: String) -> TrackedWallet? { list.first { $0.id == TrackedWallet.key(address) } }

    @discardableResult
    func track(_ address: String, name: String = "") -> Bool {
        guard !isTracking(address), !isFull, Self.isValid(address) else { return false }
        list.append(TrackedWallet(address: address, name: String(name.prefix(24)), minUsd: 250, firstBuysOnly: false))
        persist()
        return true
    }

    func untrack(_ address: String) {
        list.removeAll { $0.id == TrackedWallet.key(address) }
        persist()
    }

    func update(_ wallet: TrackedWallet) {
        guard let index = list.firstIndex(where: { $0.id == wallet.id }) else { return }
        list[index] = wallet
        persist()
    }

    var payload: [[String: Any]] {
        list.map { ["address": $0.id, "name": $0.name, "minUsd": $0.minUsd, "firstBuysOnly": $0.firstBuysOnly] }
    }

    /// Monad and Solana wallets both: Solana's buys can be bought the same now.
    static func isValid(_ address: String) -> Bool { isEVM(address) || isSolana(address) }

    static func isEVM(_ address: String) -> Bool {
        address.count == 42 && address.hasPrefix("0x") && address.dropFirst(2).allSatisfy(\.isHexDigit)
    }

    private static let base58 = Set("123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz")
    static func isSolana(_ address: String) -> Bool {
        (32...44).contains(address.count) && address.allSatisfy { Self.base58.contains($0) }
    }

    /// On sign-out, after the alert subscription is gone, so nothing syncs.
    func forgetAll() {
        list = []
        UserDefaults.standard.removeObject(forKey: Self.key)
    }

    private func persist() {
        if let data = try? JSONEncoder().encode(list) { UserDefaults.standard.set(data, forKey: Self.key) }
        TradeAlerts.shared.trackingChanged()
    }
}

@MainActor
@Observable
final class TokenOpenRequest {
    struct Target: Hashable, Sendable {
        let chainIndex: String
        let contract: String
        var symbol: String? = nil
        /// From a notification's Buy the Same: the token opens with its buy ticket up.
        var opensBuy = false
    }

    static let shared = TokenOpenRequest()
    private(set) var pending: Target?

    func open(_ target: Target) { pending = target }

    func take() -> Target? {
        defer { pending = nil }
        return pending
    }
}

@MainActor
@Observable
final class MarketOpenRequest {
    static let shared = MarketOpenRequest()
    private(set) var pending: String?
    /// "jupiter" or "phoenix" for a Solana perp's own page; nil for a Perpl market.
    private(set) var venue: String?

    func open(_ symbol: String, venue: String? = nil) {
        self.venue = venue
        pending = symbol.uppercased()
    }

    func take() -> String? {
        defer { pending = nil; venue = nil }
        return pending
    }
}

/// A trade from a feed push: Signals opens on the Feed with that trader.
@MainActor
@Observable
final class FeedOpenRequest {
    static let shared = FeedOpenRequest()
    private(set) var pending: String?

    func open(owner: String) { pending = owner }

    func take() -> String? {
        defer { pending = nil }
        return pending
    }
}
