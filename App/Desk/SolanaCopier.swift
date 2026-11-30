import CryptoKit
import DeskAuth
import DeskChain
import DeskFlow
import Foundation
import Observation
import Security

/// The texts and request shape Desk's server checks for Solana Auto-Copy (web/api/_sol-copy.mjs,
/// web/copyd/sol-copy.mjs). Each must match the server's character for character.
enum SolanaCopyProtocol {
    struct Caps: Codable, Equatable {
        var maxPerPerp: Int
        var maxLeverage: Int
        var maxPerTokenBuy: Int
        var maxDailySpend: Int
        var maxDailyLoss: Int
    }

    static func prepareText(owner: String, issuedAt: Int64) -> String {
        ["Desk Solana Auto-Copy: make a copy wallet", "Owner: \(owner)", "Issued: \(ServerCopyProtocol.iso(milliseconds: issuedAt))"].joined(separator: "\n")
    }

    static func grantText(owner: String, copyWallet: String, deviceKey: String, perps: Bool, tokens: Bool, caps: Caps, issuedAt: Int64) -> String {
        [
            "Desk Solana Auto-Copy grant",
            "I let Desk's server trade this copy wallet within these limits, and pay out only to me.",
            "Owner: \(owner)",
            "Copy wallet: \(copyWallet)",
            "Device key: \(deviceKey)",
            "Copy perps: \(perps ? "yes" : "no")",
            "Copy tokens: \(tokens ? "yes" : "no")",
            "Max per perp (margin): \(caps.maxPerPerp) AUSD",
            "Max leverage: \(caps.maxLeverage)x",
            "Max per token buy: \(caps.maxPerTokenBuy) AUSD",
            "Max spent per day: \(caps.maxDailySpend) AUSD",
            "Max daily loss: \(caps.maxDailyLoss) AUSD",
            "Issued: \(ServerCopyProtocol.iso(milliseconds: issuedAt))",
        ].joined(separator: "\n")
    }

    /// What the device key signs for `/api/copy/<action>`.
    static func canonical(action: String, time: Int64, nonce: String, body: Data) -> String {
        let hash = SHA256.hash(data: body).map { String(format: "%02x", $0) }.joined()
        return ["desk-copy", "solana", "POST", "/api/copy/\(action)", String(time), nonce, hash].joined(separator: "\n")
    }
}

/// Solana Auto-Copy (docs/solana-copy.md), seen from the phone. Invite-only and, for now, shadow
/// only: the server watches the traders followed here and logs what a copy wallet would do,
/// with no money in it. One Face ID turns it on (the owner's Solana key signs the request and the
/// grant); the phone's device key steers it after, with no Face ID.
@MainActor @Observable final class SolanaCopier {
    static let shared = SolanaCopier()

    enum Failure: LocalizedError {
        case deviceKey, server(String), unreachable, noOwner

        var errorDescription: String? {
            switch self {
            case .deviceKey: "This iPhone couldn't make its Auto-Copy key."
            case .server(let message): message
            case .unreachable: "Desk's server couldn't be reached."
            case .noOwner: "Your Solana side isn't set up yet."
            }
        }
    }

    struct Leader: Decodable, Equatable { let perps: Bool; let tokens: Bool; let since: Double? }
    struct Rules: Decodable, Equatable {
        let mode: String
        let perPerp: Double
        let leverage: Double
        let perBuy: Double
        let leaders: [String: Leader]
    }
    struct Copier: Decodable {
        let owner: String
        let copyWallet: String
        let stage: String
        let caps: SolanaCopyProtocol.Caps
        let perps: Bool
        let tokens: Bool
        let budget: Double
        let rules: Rules
        let paused: Bool
        let pausedBy: String?
        let withdraw: Withdraw?
    }
    struct LogRow: Decodable, Identifiable {
        let at: Double
        let mode: String?
        let leader: String?
        let kind: String
        let what: String?
        let margin: Double?
        let leverage: Double?
        let usd: Double?
        let fraction: Double?
        let status: String
        let reason: String?
        let signature: String?
        var id: String { "\(at)-\(kind)-\(what ?? "")-\(leader ?? "")" }
        var date: Date { Date(timeIntervalSince1970: at / 1000) }
    }
    struct PaperCopy: Decodable, Identifiable {
        let leader: String
        let market: String
        let side: String
        let size: Double
        let collateral: Double
        var id: String { "\(leader)-\(market)-\(side)" }
    }
    struct Engine: Decodable { let heartbeat: Double? }
    /// What the copy wallet holds, read from the chain by Desk's engine.
    struct Balance: Decodable { let usdc: Double; let sol: Double; let at: Double }
    struct Withdraw: Decodable { let requestedAt: Double?; let doneAt: Double?; let paid: Double?; let lastError: String? }
    struct Snapshot: Decodable {
        let copier: Copier
        let log: [LogRow]
        let open: [PaperCopy]
        let balance: Balance?
        let engine: Engine
    }

    nonisolated static var base: URL {
        #if DEBUG
        let arguments = ProcessInfo.processInfo.arguments
        if let index = arguments.firstIndex(of: "-api-base"), index + 1 < arguments.count, let url = URL(string: arguments[index + 1] + "/api/copy/") { return url }
        #endif
        return ServerCopy.base
    }

    private(set) var owner: String?
    /// Whether Desk shows Auto-Copy to this account at all (invite-only); nil until asked.
    private(set) var invited: Bool?
    private(set) var isOn = false
    private(set) var snapshot: Snapshot?

    var leaders: [String: Leader] { snapshot?.copier.rules.leaders ?? [:] }
    func follows(_ leader: String) -> Bool { leaders[leader] != nil }
    var isPaused: Bool { snapshot?.copier.paused ?? false }
    var isLive: Bool { snapshot?.copier.rules.mode == "live" }

    private nonisolated static func deviceAccount(_ owner: String) -> String { "solana-copy:\(owner)" }

    /// Asks the server whether this account may see Solana Auto-Copy, and whether it's on.
    func check() async {
        let owner = PredictionsAccount.shared.owner
        if owner != self.owner { self.owner = owner; invited = nil; isOn = false; snapshot = nil }
        #if DEBUG
        // Shows the entry without the server's invitation, to look at it; nothing can be signed.
        if ProcessInfo.processInfo.arguments.contains("-solana-copy-preview") { invited = true; return }
        // Two copied traders on a shadow run, to look at the lists; nothing reaches the server.
        // A live copy wallet with each kind of row, to look at the screen; nothing reaches the server.
        if ProcessInfo.processInfo.arguments.contains("-solana-copy-demo-live") {
            let now = Date().timeIntervalSince1970 * 1000
            let demo = """
            {"copier":{"owner":"demo","copyWallet":"demo","stage":"on","caps":{"maxPerPerp":20,"maxLeverage":10,"maxPerTokenBuy":5,"maxDailySpend":100,"maxDailyLoss":30},"perps":true,"tokens":true,"budget":20,"rules":{"mode":"live","perPerp":10,"leverage":5,"perBuy":5,"leaders":{"8eKNNp5orCVfNb3EtaEQS9e1M9WJP7QjBbctq5GeX55M":{"perps":true,"tokens":true}}},"paused":false,"withdraw":null},
            "log":[
            {"at":\(now - 60_000),"mode":"live","leader":"8eKNNp5orCVfNb3EtaEQS9e1M9WJP7QjBbctq5GeX55M","kind":"open","what":"Short ETH","margin":10,"leverage":5,"status":"copied","signature":"x"},
            {"at":\(now - 600_000),"mode":"live","leader":"8eKNNp5orCVfNb3EtaEQS9e1M9WJP7QjBbctq5GeX55M","kind":"skip","what":"9BEcn9aPEmhSPbPQeFGjidRiEKki46fVQDyPpSQXPA2D","status":"skipped","reason":"Can't sell back: selling it straight away would return too little."},
            {"at":\(now - 3_600_000),"mode":"live","leader":"8eKNNp5orCVfNb3EtaEQS9e1M9WJP7QjBbctq5GeX55M","kind":"close","what":"Long SOL","status":"copied","signature":"y"},
            {"at":\(now - 4_000_000),"mode":"live","leader":"8eKNNp5orCVfNb3EtaEQS9e1M9WJP7QjBbctq5GeX55M","kind":"add","what":"Long SOL","margin":5,"status":"failed","reason":"Solana didn't take this."}],
            "open":[{"leader":"8eKNNp5orCVfNb3EtaEQS9e1M9WJP7QjBbctq5GeX55M","market":"ETH","side":"short","size":50,"collateral":10}],
            "balance":{"usdc":9.62,"sol":0.0121,"at":\(now)},"engine":{"heartbeat":\(now - 12_000)}}
            """
            snapshot = try? JSONDecoder().decode(Snapshot.self, from: Data(demo.utf8))
            invited = true; isOn = snapshot != nil
            return
        }
        if ProcessInfo.processInfo.arguments.contains("-solana-copy-demo") {
            let demo = #"{"copier":{"owner":"demo","copyWallet":"demo","stage":"on","caps":{"maxPerPerp":20,"maxLeverage":10,"maxPerTokenBuy":5,"maxDailySpend":100,"maxDailyLoss":30},"perps":true,"tokens":true,"budget":0,"rules":{"mode":"shadow","perPerp":20,"leverage":10,"perBuy":5,"leaders":{"GJRs4FwHtemZ5ZE9x3FNvJ8TMwitKTh21yxdRPqn7npE":{"perps":true,"tokens":true},"CyaE1VxvBrahnPWkqm5VsdCvyS2QmNht2UFrKJHga54o":{"perps":true,"tokens":false}}},"paused":false},"log":[],"open":[],"engine":{}}"#
            snapshot = try? JSONDecoder().decode(Snapshot.self, from: Data(demo.utf8))
            invited = true; isOn = snapshot != nil
            return
        }
        #endif
        guard let owner else { invited = false; return }
        guard let answer = try? await Self.post("sol-access", json: ["owner": owner]) else { return }
        invited = answer["invited"] as? Bool ?? false
        isOn = answer["on"] as? Bool ?? false
        if isOn { await refresh() }
    }

    // MARK: Turning on

    private struct Signed: Sendable { let owner: String; let copyWallet: String; let grant: String; let grantSignature: String }

    /// One Face ID: the Solana key signs the request for a copy wallet, then the grant naming this
    /// iPhone and the limits. No money moves: the shadow run starts with an empty copy wallet.
    func enable(model: AppModel, caps: SolanaCopyProtocol.Caps, perps: Bool, tokens: Bool, leader: String,
                progress: @escaping @MainActor @Sendable (String) -> Void) async throws {
        let signed: Signed = try await model.withSolana { solana in
            let owner = solana.address
            guard let device = try DeviceKey.signer(network: .mainnet, address: Self.deviceAccount(owner), create: true) else { throw Failure.deviceKey }
            await progress("Making your copy wallet…")
            let asked = Int64(Date().timeIntervalSince1970 * 1000)
            let request = try solana.sign(Data(SolanaCopyProtocol.prepareText(owner: owner, issuedAt: asked).utf8)).base64EncodedString()
            let prepared = try await Self.post("sol-prepare", json: ["owner": owner, "issuedAt": asked, "signature": request])
            guard let copyWallet = prepared["copyWallet"] as? String else { throw Failure.server("Desk didn't return a copy wallet.") }
            let issuedAt = Int64(Date().timeIntervalSince1970 * 1000)
            let grant = SolanaCopyProtocol.grantText(owner: owner, copyWallet: copyWallet, deviceKey: device.publicKeyText, perps: perps, tokens: tokens, caps: caps, issuedAt: issuedAt)
            let signature = try solana.sign(Data(grant.utf8)).base64EncodedString()
            return Signed(owner: owner, copyWallet: copyWallet, grant: grant, grantSignature: signature)
        }
        progress("Turning it on…")
        await PredictionsAccount.shared.adopt(signed.owner)
        var body: [String: Any] = ["owner": signed.owner, "amount": 0, "grant": ["text": signed.grant, "signature": signed.grantSignature]]
        if let push = TradeAlerts.shared.pushRegistration { body["push"] = ["token": push.token, "environment": push.environment] }
        _ = try await Self.post("sol-enable", json: body)
        owner = signed.owner
        isOn = true
        invited = true
        try await follow(leader, perps: perps, tokens: tokens)
    }

    // MARK: Steering, with the device key

    func follow(_ leader: String, perps: Bool, tokens: Bool) async throws {
        var map: [String: Any] = leaders.mapValues { ["perps": $0.perps, "tokens": $0.tokens] }
        map[leader] = ["perps": perps, "tokens": tokens]
        _ = try await signed("sol-rules", json: ["leaders": map])
        await refresh()
    }

    func unfollow(_ leader: String) async throws {
        var map: [String: Any] = leaders.mapValues { ["perps": $0.perps, "tokens": $0.tokens] }
        map[leader] = nil
        _ = try await signed("sol-rules", json: ["leaders": map])
        await refresh()
    }

    func setPaused(_ paused: Bool) async throws {
        _ = try await signed(paused ? "sol-pause" : "sol-resume", json: [:])
        await refresh()
    }

    /// Live copying, under one Face ID: the Solana side topped up from the wallet if it's short,
    /// `amount` moved into the copy wallet by a transfer Desk built and this phone checks, then the
    /// copy wallet switched to live. The server refuses anything past the beta's budget.
    func goLive(model: AppModel, amount: Double, progress: @escaping @MainActor @Sendable (String) -> Void) async throws {
        guard let wallet = model.address else { throw Failure.noOwner }
        let inWallet = model.walletAUSD.value ?? .zero
        let predictions = PredictionsAccount.shared
        let perps = SolanaPerpsAccount.shared
        try await model.withWalletAndSolana { walletKey, solana in
            let owner = solana.address
            await predictions.adopt(owner)
            await perps.refresh()
            let needed = { @Sendable @MainActor in amount + predictions.setUp - perps.usdc }
            try await predictions.fund(short: max(0, await needed()), inWallet: inWallet, wallet: wallet, owner: owner,
                                       walletKey: walletKey, solana: solana, progress: progress) {
                await perps.refresh()
                return await needed() <= 0.005
            }
            await progress("Moving \(Int(amount)) AUSD into the copy wallet…")
            let asked = try await Self.post("sol-funding", json: ["owner": owner, "amount": amount])
            guard let transaction = asked["transaction"] as? String else { throw Failure.server("Desk didn't return the transfer.") }
            let signed = try PredictionsAccount.read(transaction).signed(by: solana, allowing: SolanaPrograms.copyFunding)
            _ = try await Self.post("sol-fund", json: ["owner": owner, "amount": amount, "funding": signed.base64EncodedString()])
        }
        progress("Going live…")
        _ = try await signed("sol-rules", json: ["mode": "live"])
        await refresh()
    }

    /// Live with the budget already in the copy wallet: no money moves and no Face ID is needed.
    func goLiveWithBudget() async throws {
        _ = try await signed("sol-rules", json: ["mode": "live"])
        await refresh()
    }

    /// Back to shadow: nothing new is traded; open copies and the money stay until withdrawn.
    func goShadow() async throws {
        _ = try await signed("sol-rules", json: ["mode": "shadow"])
        await refresh()
    }

    /// Asks Desk's engine to close every copy, sell what it bought, and pay the copy wallet's
    /// dollars back to this account's balance. It runs within a minute or so.
    func withdraw() async throws {
        _ = try await signed("sol-withdraw", json: ["closeAll": true])
        await refresh()
    }

    /// Stops copying; the server drops every followed trader, and (once live) closes and pays out.
    func disable() async throws {
        _ = try await signed("sol-disable", json: [:])
        isOn = false
        snapshot = nil
    }

    func refresh() async {
        guard let data = try? await signed("sol-state", json: [:]),
              let fresh = try? JSONDecoder().decode(Snapshot.self, from: data) else { return }
        snapshot = fresh
        isOn = fresh.copier.stage == "on"
    }

    // MARK: Transport

    private func signed(_ action: String, json: [String: Any]) async throws -> Data {
        guard let owner, let device = try DeviceKey.signer(network: .mainnet, address: Self.deviceAccount(owner), create: false) else {
            throw Failure.deviceKey
        }
        let body = try JSONSerialization.data(withJSONObject: json, options: .sortedKeys)
        let time = Int64(Date().timeIntervalSince1970 * 1000)
        var nonceBytes = [UInt8](repeating: 0, count: 16)
        _ = SecRandomCopyBytes(kSecRandomDefault, nonceBytes.count, &nonceBytes)
        let nonce = ServerCopyProtocol.base64URL(Data(nonceBytes))
        let message = SolanaCopyProtocol.canonical(action: action, time: time, nonce: nonce, body: body)
        let signature = try device.sign(Data(message.utf8))
        var request = URLRequest(url: Self.base.appending(path: action), timeoutInterval: 20)
        request.httpMethod = "POST"
        request.setValue("text/plain;charset=UTF-8", forHTTPHeaderField: "Content-Type")
        request.setValue(owner, forHTTPHeaderField: "X-Desk-Owner")
        request.setValue(String(time), forHTTPHeaderField: "X-Desk-Time")
        request.setValue(nonce, forHTTPHeaderField: "X-Desk-Nonce")
        request.setValue(ServerCopyProtocol.base64URL(signature), forHTTPHeaderField: "X-Desk-Signature")
        request.httpBody = body
        return try await Self.send(request)
    }

    private nonisolated static func post(_ action: String, json: [String: Any]) async throws -> [String: Any] {
        var request = URLRequest(url: base.appending(path: action), timeoutInterval: 30)
        request.httpMethod = "POST"
        request.setValue("text/plain;charset=UTF-8", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: json)
        let data = try await send(request)
        return (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    }

    private nonisolated static func send(_ request: URLRequest) async throws -> Data {
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              let status = (response as? HTTPURLResponse)?.statusCode
        else { throw Failure.unreachable }
        guard (200..<300).contains(status) else {
            let answer = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
            let message = answer["error"] as? String ?? "Desk's server answered \(status)."
            // A crash on the server says what broke in `detail`; show it, so it can be fixed.
            throw Failure.server((answer["detail"] as? String).map { "\(message) (\($0))" } ?? message)
        }
        return data
    }
}
