import Foundation
import Observation
import UIKit

/// A naira bank transfer as Desk's server describes it (web/api/_bank.mjs): the account to pay,
/// what it buys, and where it has got to.
struct BankTransfer: Decodable, Identifiable, Equatable {
    struct Account: Decodable, Equatable {
        let bank: String
        let number: String
        let name: String
    }

    struct Arrived: Decodable, Equatable {
        let amount: Double
        /// False until the delivery itself has been read; until then it is what was quoted.
        let exact: Bool
    }

    enum Phase: String, Decodable {
        case waiting, looking, arriving, delayed, arrived, expired, missing, stuck, failed, unknown

        init(from decoder: Decoder) throws {
            self = Phase(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
        }
    }

    let id: String
    let phase: Phase
    let naira: Int
    /// The exact naira the account accepts.
    let pay: Double
    let usdc: Double
    let rate: Double?
    /// The first transfer to a new account pays a small one-off out of what arrives.
    let firstTime: Bool?
    let sent: Bool
    let createdAt: Double
    let expiresAt: Double
    let account: Account?
    let arrived: Arrived?

    var closes: Date { Date(timeIntervalSince1970: expiresAt / 1000) }
    var isMoving: Bool { phase == .looking || phase == .arriving || phase == .delayed }
    /// Still worth asking the server about.
    var isOpen: Bool { phase == .waiting || isMoving || phase == .unknown }
    /// The reference support would ask for.
    var reference: String { String(id.suffix(8)).uppercased() }
}

enum BankAPI {
    struct Failure: Error {
        let sentence: String
        var reason = "unreachable"
    }

    struct Limits: Decodable, Equatable {
        let min: Int
        let max: Int
    }

    struct Setup: Decodable {
        let available: Bool
        let limits: Limits
        let rate: Double?
        let orders: [BankTransfer]?
    }

    private static var base: URL {
        #if DEBUG
        let arguments = ProcessInfo.processInfo.arguments
        if let index = arguments.firstIndex(of: "-api-base"), index + 1 < arguments.count, let url = URL(string: arguments[index + 1] + "/api/swap-quote") { return url }
        #endif
        return URL(string: "https://web-lovat-nine-49.vercel.app/api/swap-quote")!
    }

    static func setup(wallet: String?) async throws -> Setup {
        #if DEBUG
        if let fixture = BankFixture.shared { return await fixture.setup() }
        #endif
        return try await call(query: wallet.map { [URLQueryItem(name: "wallet", value: $0)] } ?? [])
    }

    static func open(wallet: String, owner: String, naira: Int) async throws -> BankTransfer {
        #if DEBUG
        if let fixture = BankFixture.shared { return try await fixture.open(naira: naira) }
        #endif
        // The server gives the bank 30 s to answer and never asks twice, so this waits longer than that.
        return try await call(post: ["wallet": wallet, "owner": owner, "naira": naira], timeout: 45)
    }

    static func read(wallet: String, id: String) async throws -> BankTransfer {
        #if DEBUG
        if let fixture = BankFixture.shared { return await fixture.read() }
        #endif
        return try await call(query: [URLQueryItem(name: "wallet", value: wallet), URLQueryItem(name: "order", value: id)], timeout: 40)
    }

    static func markSent(wallet: String, id: String) async throws -> BankTransfer {
        #if DEBUG
        if let fixture = BankFixture.shared { return await fixture.markSent() }
        #endif
        return try await call(post: ["wallet": wallet, "order": id, "sent": true], timeout: 40)
    }

    static func cancel(wallet: String, id: String) async throws {
        #if DEBUG
        if BankFixture.shared != nil { return }
        #endif
        let _: BankTransfer = try await call(post: ["wallet": wallet, "order": id, "cancelled": true], timeout: 20)
    }

    private static func call<Body: Decodable>(query: [URLQueryItem] = [], post: [String: Any]? = nil, timeout: TimeInterval = 20) async throws -> Body {
        var components = URLComponents(url: base, resolvingAgainstBaseURL: false)!
        components.queryItems = [URLQueryItem(name: "view", value: "bank")] + query
        var request = URLRequest(url: components.url!, timeoutInterval: timeout)
        if let post {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try? JSONSerialization.data(withJSONObject: post)
        }
        let data: Data, response: URLResponse
        do { (data, response) = try await URLSession.shared.data(for: request) } catch let error as URLError where error.code == .timedOut {
            throw Failure(sentence: "This is taking longer than usual. Nothing was charged. Try again in a moment.", reason: "slow")
        } catch {
            throw Failure(sentence: "Desk couldn't be reached. Check your connection and try again.")
        }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            let said = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            throw Failure(sentence: said?["error"] as? String ?? "Bank transfers aren't available right now.", reason: said?["reason"] as? String ?? "unavailable")
        }
        do { return try JSONDecoder().decode(Body.self, from: data) } catch {
            throw Failure(sentence: "Bank transfers aren't available right now.", reason: "unavailable")
        }
    }
}

/// The person's bank transfers: what is set up, the one on screen, and every one still on its
/// way. It keeps following them whether or not Add funds is open, so money that lands while
/// the sheet is closed still shows up and says so.
@MainActor @Observable
final class BankDeposits {
    static let shared = BankDeposits()

    private(set) var isAvailable = false
    private(set) var hasLoaded = false
    private(set) var limits = BankAPI.Limits(min: 1_000, max: 50_000)
    private(set) var rate: Double?
    private(set) var transfers: [BankTransfer] = []
    /// The transfer Add funds is showing. Kept after the sheet closes so reopening returns to it.
    private(set) var currentID: String?
    private(set) var wallet: String?
    /// Called once per transfer, when it lands and its own screen isn't up to say so.
    @ObservationIgnored var onArrived: ((BankTransfer) -> Void)?
    @ObservationIgnored var isOnScreen = false

    var current: BankTransfer? { transfers.first { $0.id == currentID } }
    var moving: [BankTransfer] { transfers.filter { $0.isMoving || ($0.phase == .waiting && $0.closes > .now) } }

    private static func seenKey(_ wallet: String) -> String { "desk.bank.landed." + wallet.lowercased() }
    private static func currentKey(_ wallet: String) -> String { "desk.bank.current." + wallet.lowercased() }
    private static func droppedKey(_ wallet: String) -> String { "desk.bank.dropped." + wallet.lowercased() }

    func bind(wallet: String?) {
        guard wallet?.lowercased() != self.wallet?.lowercased() else { return }
        self.wallet = wallet
        transfers = []
        hasLoaded = false
        currentID = wallet.flatMap { UserDefaults.standard.string(forKey: Self.currentKey($0)) }
    }

    func load() async {
        guard let setup = try? await BankAPI.setup(wallet: wallet) else { hasLoaded = true; return }
        isAvailable = setup.available
        limits = setup.limits
        rate = setup.rate ?? rate
        hasLoaded = true
        for fresh in setup.orders ?? [] { take(fresh) }
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-bank-step"), currentID == nil { currentID = transfers.first?.id }
        #endif
    }

    func usdc(for naira: Int) -> Double? {
        guard let rate, rate > 0, naira > 0 else { return nil }
        return Double(naira) / rate
    }

    func open(naira: Int, owner: String) async throws {
        guard let wallet else { throw BankAPI.Failure(sentence: "Set up your wallet first.", reason: "invalid") }
        let opened = try await BankAPI.open(wallet: wallet, owner: owner, naira: naira)
        take(opened)
        show(opened.id)
    }

    func markSent(_ transfer: BankTransfer) async {
        guard let wallet, let fresh = try? await BankAPI.markSent(wallet: wallet, id: transfer.id) else { return }
        take(fresh)
    }

    func show(_ id: String?) {
        currentID = id
        guard let wallet else { return }
        UserDefaults.standard.set(id, forKey: Self.currentKey(wallet))
    }

    /// Leaves the transfer on screen behind: finished with, or abandoned before paying.
    func finish() {
        if let current, !current.isMoving { transfers.removeAll { $0.id == current.id } }
        show(nil)
    }

    /// Calls off the unpaid transfer on screen. It stays gone here even if the server never hears.
    func cancel() {
        guard let current, let wallet else { return show(nil) }
        var dropped = UserDefaults.standard.stringArray(forKey: Self.droppedKey(wallet)) ?? []
        dropped.append(current.id)
        UserDefaults.standard.set(Array(dropped.suffix(40)), forKey: Self.droppedKey(wallet))
        transfers.removeAll { $0.id == current.id }
        show(nil)
        Task { try? await BankAPI.cancel(wallet: wallet, id: current.id) }
    }

    /// Asks about every transfer still open, a sent one every few seconds, an unpaid or delayed
    /// one less often. Runs for as long as the app is in front.
    func keepFollowing(model: AppModel) async {
        bind(wallet: model.address?.checksummed)
        await load()
        // One that landed while the app was shut.
        for transfer in transfers where transfer.phase == .arrived { await landed(transfer, model: model) }
        var tick = 0
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(5))
            tick += 1
            guard UIApplication.shared.applicationState == .active else { continue }
            if model.address?.checksummed.lowercased() != wallet?.lowercased() {
                bind(wallet: model.address?.checksummed)
                await load()
            }
            guard let wallet else { continue }
            for transfer in transfers where transfer.isOpen {
                let every = transfer.phase == .looking || transfer.phase == .arriving ? 1 : transfer.id == currentID ? 2 : 6
                guard tick % every == 0, let fresh = try? await BankAPI.read(wallet: wallet, id: transfer.id) else { continue }
                take(fresh)
                if fresh.phase == .arrived { await landed(fresh, model: model) }
            }
            // The quote is only an estimate until the delivery has been read.
            for transfer in transfers where transfer.phase == .arrived && transfer.arrived?.exact == false && tick % 2 == 0 {
                if let fresh = try? await BankAPI.read(wallet: wallet, id: transfer.id) { take(fresh) }
            }
        }
    }

    private func landed(_ transfer: BankTransfer, model: AppModel) async {
        guard let wallet else { return }
        var seen = Set(UserDefaults.standard.stringArray(forKey: Self.seenKey(wallet)) ?? [])
        guard seen.insert(transfer.id).inserted else { return }
        UserDefaults.standard.set(Array(seen.suffix(40)), forKey: Self.seenKey(wallet))
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        PredictionsAccount.shared.bind(wallet: wallet)
        await PredictionsAccount.shared.refresh()
        await model.refreshBalances()
        if !(isOnScreen && currentID == transfer.id) { onArrived?(transfer) }
    }

    private func take(_ fresh: BankTransfer) {
        // Called off and still unpaid; one that was paid anyway is let back in.
        if fresh.phase == .waiting || fresh.phase == .expired, let wallet,
           UserDefaults.standard.stringArray(forKey: Self.droppedKey(wallet))?.contains(fresh.id) == true { return }
        if let index = transfers.firstIndex(where: { $0.id == fresh.id }) {
            if transfers[index] != fresh { transfers[index] = fresh }
        } else {
            transfers.insert(fresh, at: 0)
        }
    }
}

enum Naira {
    static func text(_ amount: Int) -> String { "₦" + amount.formatted(.number.grouping(.automatic)) }
    static func text(_ amount: Double) -> String {
        "₦" + amount.formatted(.number.grouping(.automatic).precision(.fractionLength(amount == amount.rounded() ? 0 : 2)))
    }
}

#if DEBUG
/// `-bank-fixture`: a bank that answers from memory, for looking at each step without money.
/// `-bank-step <phase>` starts on that step; left alone, a sent transfer walks to arrived.
/// `-bank-refuse` makes opening a transfer fail the way an unreachable bank does.
actor BankFixture {
    static let shared: BankFixture? = ProcessInfo.processInfo.arguments.contains("-bank-fixture") ? BankFixture() : nil

    private var naira = 5_000
    private var phase: BankTransfer.Phase
    private var sent: Bool
    private var reads = 0
    private var opened: Bool
    private let created = Date.now

    init() {
        let arguments = ProcessInfo.processInfo.arguments
        let step = arguments.firstIndex(of: "-bank-step").flatMap { $0 + 1 < arguments.count ? BankTransfer.Phase(rawValue: arguments[$0 + 1]) : nil }
        phase = step ?? .waiting
        opened = step != nil
        sent = step.map { $0 != .waiting && $0 != .expired } ?? false
    }

    private var transfer: BankTransfer {
        let payable = phase == .waiting || phase == .looking
        return BankTransfer(
            id: "0f1e2d3c4b5a69788796a5b4", phase: phase, naira: naira, pay: Double(naira), usdc: Double(naira) / 1452.02, rate: 1452.02,
            firstTime: true, sent: sent, createdAt: created.timeIntervalSince1970 * 1000,
            expiresAt: created.addingTimeInterval(phase == .expired ? -60 : 3_480).timeIntervalSince1970 * 1000,
            account: payable ? .init(bank: "Nombank MFB", number: "9012345678", name: "JIT/Desk") : nil,
            arrived: phase == .arrived ? .init(amount: Double(naira) / 1452.02 - 0.3, exact: true) : nil)
    }

    func setup() -> BankAPI.Setup {
        BankAPI.Setup(available: !ProcessInfo.processInfo.arguments.contains("-bank-off"), limits: .init(min: 1_000, max: 50_000), rate: 1452.02, orders: opened ? [transfer] : [])
    }

    func open(naira: Int) async throws -> BankTransfer {
        try? await Task.sleep(for: .milliseconds(700))
        if ProcessInfo.processInfo.arguments.contains("-bank-refuse") {
            throw BankAPI.Failure(sentence: "Bank transfers couldn't be reached. Nothing was charged. Try again.")
        }
        self.naira = naira
        phase = .waiting
        sent = false
        opened = true
        reads = 0
        return transfer
    }

    func markSent() -> BankTransfer {
        sent = true
        phase = .looking
        reads = 0
        return transfer
    }

    func read() -> BankTransfer {
        guard !ProcessInfo.processInfo.arguments.contains("-bank-step") else { return transfer }
        reads += 1
        if sent { phase = reads < 2 ? .looking : reads < 4 ? .arriving : .arrived }
        return transfer
    }
}
#endif
