import DeskAuth
import DeskChain
import DeskMoney
import Foundation

/// A bet as Desk holds it: what it cost, what it's worth now, and whether it can be collected.
struct Bet: Decodable, Identifiable, Equatable {
    let id: String
    let marketId: String
    let title: String
    let side: String
    let shares: Double
    let cost: Double?
    let value: Double?
    let pnl: Double?
    let payout: Double?
    let claimable: Bool
    let claimed: Bool
    /// The answer a Yes/No bet backs ("Jon Ossoff"); empty when the side says it all.
    var outcome: String? = nil
    /// Polymarket's event id and picture, for finding and showing bets per event.
    var event: String? = nil
    var image: String? = nil
    /// When the round ends (unix seconds).
    var closes: Double? = nil

    /// The side as a person reads it: "Jon Ossoff · Yes", or just "Up".
    var pick: String { outcome.map { $0.isEmpty ? side : "\($0) · \(side)" } ?? side }
    var isUpDown: Bool { title.contains("Up or Down") }
    var closeDate: Date? { closes.map { Date(timeIntervalSince1970: $0) } }
}

struct BetsOverview: Decodable, Equatable {
    struct Balance: Decodable, Equatable {
        let dollars: Double
        /// False until the balance holds the little SOL a bet's deposits and fees take.
        let fuelled: Bool
        let canFuel: Bool
    }
    let balance: Balance
    let minimum: Double
    let fuel: Double
    let bets: [Bet]
}

/// A bet Jupiter built, waiting for the phone's signature.
struct BetOrder: Decodable, Equatable {
    struct Order: Decodable, Equatable {
        let id: String?
        /// Where the bet's shares end up; a second bet on the same side adds to it.
        let position: String?
        let shares: Double?
        let cost: Double?
        let fee: Double?
    }
    let transaction: String
    let order: Order
    let side: String?
    let price: Double?
}

/// The bets routes on Desk's API. Each money-moving one hands back a transaction to sign;
/// nothing is sent until the signed bytes come back through `send`.
enum BetsAPI {
    struct Failure: Error, Sendable { let sentence: String; let reason: String? }
    /// The next transaction of a cash-out: "swap" (winnings into USDC) or "move" (to the wallet).
    struct CashStep: Decodable, Sendable {
        let step: String
        let transaction: String
        let request: String?
        let id: String?
        let arrives: Double?
    }
    private struct Refusal: Decodable { let error: String?; let reason: String? }
    private struct Claim: Decodable { let transaction: String }
    private struct Sent: Decodable { let signature: String }
    private struct Progress: Decodable { let status: String }
    struct Fuel: Decodable { let transaction: String; let request: String }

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
            throw Failure(sentence: "Desk couldn't be reached. Check the connection and try again.", reason: nil)
        }
        guard status == 200 else {
            let refusal = try? JSONDecoder().decode(Refusal.self, from: data)
            throw Failure(sentence: refusal?.error ?? "Bets couldn't be reached right now.", reason: refusal?.reason)
        }
        return try JSONDecoder().decode(Body.self, from: data)
    }

    static func overview(owner: String) async throws -> BetsOverview {
        try await call("bets", query: [.init(name: "owner", value: owner)])
    }

    /// `purpose` "protect" marks a bet bought to protect a perp trade, for Desk's usage count.
    /// `price` is the side's price the person saw: the server won't fill one that has moved
    /// against them while their money crossed over.
    static func order(owner: String, event: String, market: String, side: Int, usd: Double, price: Double? = nil, purpose: String? = nil) async throws -> BetOrder {
        var body: [String: Any] = ["owner": owner, "event": event, "market": market, "side": side, "usd": usd]
        if let purpose { body["purpose"] = purpose }
        if let price { body["price"] = price }
        return try await call("bet-order", post: body)
    }

    /// `value` is what the person was shown the bet would fetch: the server won't sell it for
    /// noticeably less.
    static func sell(owner: String, position: String, value: Double? = nil) async throws -> BetOrder {
        var body: [String: Any] = ["owner": owner, "position": position]
        if let value { body["value"] = value }
        return try await call("bet-sell", post: body)
    }

    static func claim(owner: String, position: String) async throws -> String {
        let built: Claim = try await call("bet-claim", post: ["owner": owner, "position": position])
        return built.transaction
    }

    static func send(_ signed: Data) async throws {
        let _: Sent = try await call("bet-send", post: ["transaction": signed.base64EncodedString()])
    }

    static func status(order: String) async throws -> String {
        let progress: Progress = try await call("bet-status", query: [.init(name: "order", value: order)])
        return progress.status
    }

    static func fuel(owner: String) async throws -> Fuel {
        try await call("bet-fuel", post: ["owner": owner])
    }

    static func cash(owner: String, to: String) async throws -> CashStep {
        try await call("bet-cash", post: ["owner": owner, "to": to])
    }

    static func sendCash(_ signed: Data) async throws {
        let _: Sent = try await call("bet-cash-send", post: ["transaction": signed.base64EncodedString()])
    }

    static func cashStatus(id: String) async throws -> String {
        let progress: Progress = try await call("bet-cash-status", query: [.init(name: "id", value: id)])
        return progress.status
    }

    /// Sends any swap Jupiter quoted: the first bet's SOL, or a cash-out's winnings.
    static func sendFuel(_ signed: Data, request: String) async throws {
        let _: Sent = try await call("bet-fuel-send", post: ["transaction": signed.base64EncodedString(), "request": request])
    }

    static func history(owner: String) async throws -> BetHistory {
        try await call("bet-history", query: [.init(name: "owner", value: owner)])
    }
}

/// Every bet the person has placed, one row each, and how it ended (see `view=bet-history`).
struct BetHistory: Decodable, Equatable {
    struct Row: Decodable, Identifiable, Equatable {
        enum Outcome: String, Decodable { case open, won, lost, sold }
        let id: String
        let event: String?
        let title: String
        let pick: String
        let image: String?
        let opens: Double?
        let closes: Double?
        let placedAt: Double?
        let endedAt: Double?
        let outcome: Outcome
        /// How the round went for this side; for a sold bet, after it was sold.
        let sideWon: Bool?
        /// What went in, Jupiter's fee included.
        let staked: Double
        let fee: Double
        let shares: Double
        /// Per share, before the fee.
        let price: Double?
        /// What came back; nil while running, or won and not yet collected.
        let returned: Double?
        let pnl: Double?
        /// What a sold bet would have paid had it been held to the end.
        let held: Double?
        let signature: String?
        let endSignature: String?

        var isUpDown: Bool { title.contains("Up or Down") }
        var placed: Date? { placedAt.map { Date(timeIntervalSince1970: $0) } }
        var collecting: Bool { outcome == .won && returned == nil }
    }
    struct Summary: Decodable, Equatable {
        let bets: Int
        let won: Int
        let lost: Int
        let sold: Int
        let open: Int
        let staked: Double
        let fees: Double
        let pnl: Double
    }
    let rows: [Row]
    let summary: Summary
    let complete: Bool?
}

/// The person's bet history, read once and shared by every screen that shows it. Reread when a
/// bet is placed, sold, settles or is collected (the open list changes), at most every 5 seconds.
@MainActor @Observable
final class BetHistoryStore {
    static let shared = BetHistoryStore()
    private(set) var history: BetHistory?
    private(set) var failed = false
    private var owner: String?
    private var readAt: Date = .distantPast

    func load(owner: String?, force: Bool = false) async {
        guard let owner else { history = nil; self.owner = nil; return }
        if owner != self.owner { history = nil; self.owner = owner; readAt = .distantPast }
        guard force || Date.now.timeIntervalSince(readAt) > 5 else { return }
        do {
            let read = try await BetsAPI.history(owner: owner)
            guard owner == self.owner else { return }
            // Only a read that finished counts: a cancelled one must not hold off the next.
            readAt = .now
            history = read
            failed = false
        } catch {
            failed = history == nil
        }
    }
}

/// The person's predictions balance: dollars held for betting, the bets open against them,
/// and the three things that move money: adding funds, placing a bet and collecting one.
///
/// The balance lives on Solana under a key derived from the passkey. Only its address is kept
/// here; the key exists for the length of one Face ID and signs only what `SolanaTransaction`
/// lets through.
@MainActor @Observable
final class PredictionsAccount {
    static let shared = PredictionsAccount()

    private(set) var owner: String?
    private(set) var overview: BetsOverview?
    private var wallet: String?
    /// When the balance was last read. A read this recent is acted on without asking again.
    private var readAt: Date?

    var isOn: Bool { owner != nil }
    var dollars: Double { overview?.balance.dollars ?? 0 }
    var bets: [Bet] { overview?.bets ?? [] }
    /// Won and waiting to be claimed. Claimed by the next bet or cash-out, in the same Face ID.
    var winnings: Double { bets.filter { $0.claimable && !$0.claimed }.reduce(0) { $0 + ($1.payout ?? $1.value ?? 0) } }
    /// Bets still running, at what they'd sell for now.
    var running: Double { bets.filter { !$0.claimable && !$0.claimed }.reduce(0) { $0 + ($1.value ?? 0) } }
    /// The predictions side as part of the one balance.
    var total: Double { dollars + winnings + running }

    private static func key(_ wallet: String) -> String { "desk.predictions.owner." + wallet.lowercased() }

    func bind(wallet: String?) {
        guard wallet?.lowercased() != self.wallet?.lowercased() else { return }
        self.wallet = wallet
        owner = wallet.flatMap { UserDefaults.standard.string(forKey: Self.key($0)) }
        overview = nil
        readAt = nil
        built = nil
        #if DEBUG
        // Another balance, to look at: nothing can be signed for it.
        let arguments = ProcessInfo.processInfo.arguments
        if let index = arguments.firstIndex(of: "-predictions-owner"), index + 1 < arguments.count { owner = arguments[index + 1] }
        #endif
    }

    /// Keeps the predictions side in the one balance while a screen that shows it is open.
    /// With `model`, wins are collected as they come while a trading session is open, so a
    /// winning bet turns into money in the balance without a tap (outside a session they wait
    /// for the next bet or a Collect, which needs Face ID).
    func keepFresh(wallet: String?, model: AppModel? = nil) async {
        bind(wallet: wallet)
        while !Task.isCancelled {
            await refresh()
            if let model, model.isTradingSessionOpen, !isCollecting, bets.contains(where: { $0.claimable && !$0.claimed }) {
                isCollecting = true
                _ = try? await collectAll(model: model) { _ in }
                isCollecting = false
            }
            try? await Task.sleep(for: .seconds(nextLook))
        }
    }

    /// Every 4 seconds while a bet's round is running or just ended (a 5-minute round moves too
    /// fast for 30), otherwise every 30.
    private var nextLook: Double {
        let soon = Date.now.addingTimeInterval(15 * 60)
        let live = bets.contains { bet in
            guard !bet.claimed, let ends = bet.closeDate else { return false }
            return ends < soon && ends > Date.now.addingTimeInterval(-10 * 60)
        }
        return live ? 4 : 30
    }

    private var isCollecting = false

    func refresh() async {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-updown-won") {
            owner = owner ?? "F8uV78sNWXBSWxJwcbp68nscHZfAP3mBN3HzMLXJk7Re"
            overview = BetsOverview(balance: .init(dollars: 9.85, fuelled: true, canFuel: true), minimum: 5, fuel: 1.5, bets: [
                Bet(id: "won", marketId: "POLY-1-0", title: "Bitcoin Up or Down - 7:45AM-8:00AM ET", side: "Up", shares: 9.85, cost: 4.73, value: 9.85, pnl: 5.12, payout: 9.85, claimable: true, claimed: false),
                Bet(id: "open", marketId: "POLY-2-1", title: "Bitcoin Up or Down - 8:00AM-8:15AM ET", side: "Down", shares: 12.4, cost: 5, value: 6.2, pnl: 1.2, payout: nil, claimable: false, claimed: false),
                Bet(id: "event", marketId: "POLY-559661", title: "Democratic Presidential Nominee 2028", side: "Yes", shares: 38.2, cost: 10, value: 10.9, pnl: 0.9, payout: nil, claimable: false, claimed: false, outcome: "Jon Ossoff", event: "30829"),
            ])
            return
        }
        #endif
        guard let owner else { return }
        if let fresh = try? await BetsAPI.overview(owner: owner), owner == self.owner { overview = fresh; readAt = .now }
    }

    /// One Face ID, to learn the address the balance lives at. Nothing is signed.
    func turnOn(model: AppModel) async throws {
        guard let wallet else { return }
        let address = try await model.withSolana { $0.address }
        UserDefaults.standard.set(address, forKey: Self.key(wallet))
        owner = address
        TradeAlerts.shared.solanaOwnerChanged()
        await refresh()
    }

    /// The first bet's one-off: a swap of a little of the balance into SOL, which the market
    /// maker pays the fee for. Returns once the balance can bet.
    func fuel(model: AppModel) async throws {
        guard let owner else { return }
        let quote = try await BetsAPI.fuel(owner: owner)
        let transaction = try Self.read(quote.transaction)
        let signed = try await model.withSolana { try transaction.signed(by: $0, allowing: SolanaPrograms.quotedSwap) }
        try await BetsAPI.sendFuel(signed, request: quote.request)
        for _ in 0..<12 {
            await refresh()
            if overview?.balance.fuelled == true { return }
            try? await Task.sleep(for: .milliseconds(1_500))
        }
        throw BetsAPI.Failure(sentence: "Setting up is taking longer than usual. Try the bet again in a moment.", reason: "slow")
    }

    func review(event: String, market: String, side: Int, usd: Double) async throws -> BetOrder {
        guard let owner else { throw BetsAPI.Failure(sentence: "Turn on predictions first.", reason: "off") }
        return try await BetsAPI.order(owner: owner, event: event, market: market, side: side, usd: usd)
    }

    /// Signs and sends a reviewed bet, then follows it until Jupiter fills it or gives up.
    /// Returns "filled" (as much as the book offered; the rest comes back), "failed" (the
    /// whole stake came back) or "pending" if neither was seen in time.
    func place(_ bet: BetOrder, model: AppModel, progress: @MainActor (String) -> Void) async throws -> String {
        let transaction = try Self.read(bet.transaction)
        let signed = try await model.withSolana { try transaction.signed(by: $0, allowing: SolanaPrograms.prediction) }
        progress("Placing your bet…")
        try await BetsAPI.send(signed)
        var last = "pending"
        if let id = bet.order.id {
            for _ in 0..<20 {
                try? await Task.sleep(for: .milliseconds(1_500))
                if let status = try? await BetsAPI.status(order: id) { last = status }
                if last == "filled" || last == "failed" { break }
                progress("Waiting for the fill…")
            }
        }
        await refresh()
        return last
    }

    func collect(_ bet: Bet, model: AppModel) async throws {
        guard let owner else { return }
        let transaction = try Self.read(try await BetsAPI.claim(owner: owner, position: bet.id))
        let signed = try await model.withSolana { try transaction.signed(by: $0, allowing: SolanaPrograms.prediction) }
        try await BetsAPI.send(signed)
        for _ in 0..<8 {
            try? await Task.sleep(for: .milliseconds(1_500))
            await refresh()
            if !bets.contains(where: { $0.id == bet.id }) { return }
        }
    }

    /// Relay's cut is a few cents whatever the size, so less than this loses more than Desk allows.
    nonisolated static let minimumTopUp = 5.0
    /// What a top-up carries beyond the bet. None: a $5 bet that moved $25 left $20 where people
    /// couldn't see it, and they took it for lost (20 Nov 2026).
    nonisolated static let float = 0.0
    /// A first bet's one-off, before the balance has said what it is.
    static let setUpGuess = 1.5

    var setUp: Double { overview?.balance.fuelled == true ? 0 : overview?.fuel ?? Self.setUpGuess }

    /// What a bet of `usd` takes from the wallet first: what the predictions side is short of,
    /// including a first bet's one-off.
    func shortfall(for usd: Double) -> Double { max(0, usd + setUp - dollars - winnings) }

    func adopt(_ address: String) async {
        if owner != address {
            if let wallet { UserDefaults.standard.set(address, forKey: Self.key(wallet)) }
            owner = address
            TradeAlerts.shared.solanaOwnerChanged()
        }
        await refresh()
    }

    // MARK: A bet built ahead

    /// A bet built while its ticket is open, so that the hold only has to sign it and send it.
    private struct Built { let key: String; let order: BetOrder; let at: Date; let shown: Double }
    private var built: Built?
    private var isBuilding = false
    private var buildAfter = Date.distantPast

    private static func builtKey(_ event: String, _ market: String, _ side: Int, _ usd: Double) -> String { "\(event)|\(market)|\(side)|\(usd)" }

    /// Whether the predictions side alone can pay for a bet of `usd` right now, going by a
    /// read recent enough to act on without asking again.
    func paysNow(_ usd: Double) -> Bool {
        guard let balance = overview?.balance, let readAt, Date.now.timeIntervalSince(readAt) < 30 else { return false }
        return balance.fuelled && balance.dollars >= usd - 0.005
    }

    /// Called about once a second while a ticket is open: keeps the bet on it built, as long
    /// as the predictions side can pay for it. Built again when the ticket changes, when the
    /// price has moved a cent, and every fifteen seconds. Nothing is signed or spent by it.
    func keepBuilt(event: String, market: String, side: Int, usd: Double, shown: Double) async {
        guard let owner, paysNow(usd) else { return }
        let key = Self.builtKey(event, market, side, usd)
        let have = built?.key == key ? built : nil
        let age = have.map { Date.now.timeIntervalSince($0.at) } ?? .infinity
        let stale = have == nil || age > 15 || (age > 3 && abs(shown - (have?.shown ?? shown)) >= 0.01)
        guard stale, !isBuilding, Date.now >= buildAfter else { return }
        isBuilding = true
        defer { isBuilding = false }
        do {
            let order = try await BetsAPI.order(owner: owner, event: event, market: market, side: side, usd: usd, price: shown)
            built = Built(key: key, order: order, at: .now, shown: shown)
        } catch {
            buildAfter = Date.now.addingTimeInterval(5)
        }
    }

    /// The bet built ahead for exactly this, if it is fresh enough to send (Solana takes a
    /// transaction for about a minute) and the price hasn't moved against the person since.
    /// Taken once: whatever happens to it, the next bet is a new one.
    private func takeBuilt(event: String, market: String, side: Int, usd: Double, seen: Double?) -> BetOrder? {
        defer { built = nil }
        guard let built, built.key == Self.builtKey(event, market, side, usd), Date.now.timeIntervalSince(built.at) < 30 else { return nil }
        if let seen, seen - built.shown > max(0.02, built.shown * 0.1) { return nil }
        return built.order
    }

    /// What the quick way carries on from: the build said the side can't pay as it stands, so
    /// the read of it was out of date. Nothing was sent, so nothing can land twice. A bet
    /// that was sent and refused, or whose outcome isn't known, is never sent again unasked.
    private static let cannotPay: Set<String> = ["funds", "fuel", "unavailable"]

    /// One bet, paid from wherever the money is, under one Face ID.
    ///
    /// The quick way, when the predictions side can pay: the bet built while the ticket was
    /// open is signed and sent, and nothing else happens first. Wins are collected and the
    /// balances read afterwards, out of the way.
    ///
    /// The long way, when it is short: the side is topped up from the wallet, set up if this
    /// is the first bet, and then the bet is placed. Returns the bet; its fill is followed by
    /// `settle`.
    func bet(event: String, market: String, side: Int, usd: Double, price: Double? = nil, model: AppModel,
             progress: @escaping @MainActor @Sendable (String) -> Void) async throws -> (order: BetOrder, status: String) {
        guard let wallet = model.address else { throw BetsAPI.Failure(sentence: "Sign in to bet.", reason: "off") }
        if paysNow(usd) {
            let ready = takeBuilt(event: event, market: market, side: side, usd: usd, seen: price)
            do {
                let order: BetOrder = try await model.withSolana { solana in
                    let order: BetOrder
                    if let ready { order = ready } else {
                        order = try await BetsAPI.order(owner: solana.address, event: event, market: market, side: side, usd: usd, price: price)
                    }
                    let signed = try Self.read(order.transaction).signed(by: solana, allowing: SolanaPrograms.prediction)
                    try await BetsAPI.send(signed)
                    return order
                }
                Task { await self.refresh(); await model.refreshBalances() }
                return (order, "pending")
            } catch let failure as BetsAPI.Failure where Self.cannotPay.contains(failure.reason ?? "") {
                await refresh()
            }
        }

        // One line, said once: the steps behind it aren't the person's to follow.
        progress("Getting your balance ready…")
        let quiet: @MainActor @Sendable (String) -> Void = { _ in }
        let short = shortfall(for: usd)
        if short > 0 { try await model.coverFromTrading(short * 1.012 + 0.05, progress: quiet) }
        let inWallet = model.walletAUSD.value ?? .zero
        let order: BetOrder = try await model.withWalletAndSolana { [self] walletKey, solana in
            let owner = solana.address
            await self.adopt(owner)
            // Winnings are spent like any other money: claimed here, inside the same Face ID.
            try await self.claimWins(owner: owner, key: solana, progress: quiet)

            try await self.fund(short: await self.shortfall(for: usd), inWallet: inWallet, wallet: wallet, owner: owner,
                                walletKey: walletKey, solana: solana, progress: quiet) { await self.shortfall(for: usd) <= 0.005 }

            await progress("Placing…")
            let order = try await BetsAPI.order(owner: owner, event: event, market: market, side: side, usd: usd, price: price)
            let signed = try Self.read(order.transaction).signed(by: solana, allowing: SolanaPrograms.prediction)
            try await BetsAPI.send(signed)
            return order
        }
        // Jupiter's execute answers once the bet has landed; the fill follows in a few seconds
        // and is followed in the background (`settle`), so nobody watches a spinner for it.
        Task { await model.refreshBalances() }
        return (order, "pending")
    }

    /// After a bet has filled, inside an open trading session: if the next bet would have to
    /// stop to set fees aside, they are set aside now. Looked at a few seconds after the fill,
    /// since a bet holds some SOL until then and the side reads as short when it isn't.
    func readyNext(model: AppModel) async {
        try? await Task.sleep(for: .seconds(8))
        await refresh()
        guard let balance = overview?.balance, !balance.fuelled, balance.canFuel, model.isTradingSessionOpen else { return }
        try? await fuel(model: model)
    }

    /// Gets the Solana side ready to spend: tops it up from the wallet when it's `short` of
    /// dollars (Desk pays the gas), until `covered` says enough has landed, and sets it up for
    /// network fees the first time. Runs inside a Face ID the caller already holds.
    func fund(short: Double, inWallet: Money, wallet: EthereumAddress, owner: String, walletKey: WalletKey, solana: SolanaKey,
              progress: @escaping @MainActor @Sendable (String) -> Void, covered: @escaping @Sendable () async -> Bool) async throws {
        if short > 0 {
            // A little over, so Relay's cut still leaves enough, and never under the size
            // Relay prices fairly; capped at what the wallet holds.
            // Up to a float's worth more, so the next few bets skip the transfer and place in
            // seconds. It still counts in the one balance and comes back with any cash-out.
            let float = min(Self.float, (Double(inWallet.raw) / 1_000_000) - short * 1.01 - 0.05)
            let wanted = max(short * 1.01 + 0.05 + max(0, float), Self.minimumTopUp)
            let covering = short * 1.005 + 0.02
            let amount: Money
            if let ask = Money(text: String(format: "%.2f", (wanted * 100).rounded(.up) / 100)), ask <= inWallet {
                amount = ask
            } else if let least = Money(text: String(format: "%.2f", (covering * 100).rounded(.up) / 100)), least <= inWallet {
                amount = inWallet
            } else {
                throw BetsAPI.Failure(sentence: "There isn't enough in your balance for this. Add money or pick a smaller amount.", reason: "funds")
            }
            progress("Moving $\(amount.display())…")
            try await Self.topUp(amount, wallet: wallet, owner: owner, key: walletKey)
            progress("Almost there…")
            var arrived = false
            for _ in 0..<12 {
                await refresh()
                if await covered() { arrived = true; break }
                try? await Task.sleep(for: .milliseconds(1_500))
            }
            if !arrived {
                throw BetsAPI.Failure(sentence: "Your money is on its way but hasn't landed yet. Try again in a moment.", reason: "slow")
            }
        }

        if overview?.balance.fuelled == false {
            progress("Setting up…")
            let quote = try await BetsAPI.fuel(owner: owner)
            let signed = try Self.read(quote.transaction).signed(by: solana, allowing: SolanaPrograms.quotedSwap)
            try await BetsAPI.sendFuel(signed, request: quote.request)
            var ready = false
            for _ in 0..<12 {
                try? await Task.sleep(for: .milliseconds(1_500))
                await refresh()
                if overview?.balance.fuelled == true { ready = true; break }
            }
            if !ready { throw BetsAPI.Failure(sentence: "Setting up is taking longer than usual. Try again in a moment.", reason: "slow") }
        }
    }

    /// Follows a placed bet until Jupiter fills it or gives the stake back, then refreshes.
    func settle(_ order: BetOrder) async -> String {
        var status = "pending"
        if let id = order.order.id {
            for _ in 0..<20 {
                try? await Task.sleep(for: .milliseconds(1_200))
                if let seen = try? await BetsAPI.status(order: id) { status = seen }
                if status != "pending" { break }
            }
        }
        await refresh()
        return status
    }

    /// Sells an open bet at the market, and nothing else: what it fetches stays in the one
    /// balance, ready for the next bet. Refused, with nothing sold, if the bet's worth has
    /// dropped noticeably since the person tapped. Returns what the sale was worth.
    ///
    /// Until 20 Nov 2026 this also sent everything back to the wallet on Monad. That took three
    /// steps and two fees, the price moved underneath, and the next bet paid to send it back.
    func cashOut(_ bet: Bet, model: AppModel, progress: @escaping @MainActor @Sendable (String) -> Void) async throws -> Double? {
        guard let owner else { return nil }
        let shown = bet.value
        try await model.withSolana { [self] key in
            await progress("Selling your bet…")
            let sale = try await BetsAPI.sell(owner: owner, position: bet.id, value: shown)
            let signed = try Self.read(sale.transaction).signed(by: key, allowing: SolanaPrograms.prediction)
            try await BetsAPI.send(signed)
            var status = "pending"
            if let id = sale.order.id {
                for _ in 0..<25 {
                    try? await Task.sleep(for: .milliseconds(1_200))
                    if let seen = try? await BetsAPI.status(order: id) { status = seen }
                    if status != "pending" { break }
                }
            }
            if status == "failed" {
                throw BetsAPI.Failure(sentence: "Nobody was buying at that moment, so the bet is still yours. Try again in a few seconds.", reason: "unfilled")
            }
        }
        await refresh()
        return shown
    }

    /// AUSD from the wallet to the predictions side: an any-chain send Desk pays the gas for,
    /// checked by `AnyChainSend` and signed with the wallet key already open. Returns once
    /// Relay has delivered it.
    nonisolated private static func topUp(_ amount: Money, wallet: EthereumAddress, owner: String, key: WalletKey) async throws {
        let prepare = { try await AnyChainSendAPI.prepare(user: wallet.checksummed, to: owner, chainID: AnyChainSend.solana, amount: amount.text) }
        let prepared: AnyChainPrepared
        do {
            prepared = try await prepare()
        } catch {
            try? await Task.sleep(for: .seconds(2))
            prepared = try await prepare()
        }
        guard prepared.amountRaw == String(amount.raw), prepared.recipient == owner, prepared.chainId == AnyChainSend.solana else {
            throw BetsAPI.Failure(sentence: "The route didn't match what was asked. Nothing was signed.", reason: "mismatch")
        }
        let checked = try AnyChainSend(
            wallet: wallet, amountRaw: String(amount.raw), destinationChainID: AnyChainSend.solana, recipient: owner,
            calls: prepared.calls.map { (to: $0.to, data: $0.data) }, nonce: prepared.intent.nonce, deadline: prepared.intent.deadline,
            callsHash: prepared.intent.callsHash, destination: prepared.intent.destination,
            send: prepared.typedData.send, permit: prepared.typedData.permit)
        let hex = { (data: Data) in "0x" + data.map { String(format: "%02x", $0) }.joined() }
        let send = try WalletSigner.sign(digest: try checked.sendDigest(), with: key)
        let permit = try WalletSigner.sign(digest: try checked.permitDigest(), with: key)
        try await AnyChainSendAPI.submit(id: prepared.id, signature: hex(send.serialized), permit: hex(permit.serialized))
        for _ in 0..<60 {
            try? await Task.sleep(for: .milliseconds(1_500))
            guard let status = try? await AnyChainSendAPI.status(id: prepared.id) else { continue }
            if status.status == "failed" || status.status == "refunded" {
                throw BetsAPI.Failure(sentence: "The money couldn't be moved, so no bet was placed. It's back in your wallet.", reason: status.reason)
            }
            if status.status == "filled" { return }
        }
        throw BetsAPI.Failure(sentence: "Moving your money is taking longer than usual. Nothing was bet; check your balance in a minute.", reason: "slow")
    }

    /// Moves AUSD from the wallet into the balance: an any-chain send to the balance's own
    /// address, with Desk paying the gas. Returns once it has arrived.
    func add(_ amount: Money, model: AppModel, progress: @MainActor (String) -> Void) async throws {
        guard let owner, let wallet = model.address else { return }
        progress("Checking the route…")
        let prepare = { try await AnyChainSendAPI.prepare(user: wallet.checksummed, to: owner, chainID: AnyChainSend.solana, amount: amount.text) }
        let prepared: AnyChainPrepared
        do {
            prepared = try await prepare()
        } catch {
            // Relay's quote for small amounts swings for a moment now and then (1.6% where
            // 0.3% is usual), and Desk refuses anything over 1%. One fresh quote usually clears it.
            try? await Task.sleep(for: .seconds(2))
            prepared = try await prepare()
        }
        guard prepared.amountRaw == String(amount.raw), prepared.recipient == owner, prepared.chainId == AnyChainSend.solana else {
            throw BetsAPI.Failure(sentence: "The route didn't match what was asked. Nothing was signed.", reason: "mismatch")
        }
        let checked = try AnyChainSend(
            wallet: wallet, amountRaw: String(amount.raw), destinationChainID: AnyChainSend.solana, recipient: owner,
            calls: prepared.calls.map { (to: $0.to, data: $0.data) }, nonce: prepared.intent.nonce, deadline: prepared.intent.deadline,
            callsHash: prepared.intent.callsHash, destination: prepared.intent.destination,
            send: prepared.typedData.send, permit: prepared.typedData.permit)
        progress("Confirm with Face ID")
        let signed = try await model.signAnyChainSend(checked)
        progress("Sending…")
        try await AnyChainSendAPI.submit(id: prepared.id, signature: signed.signature, permit: signed.permit)
        let before = dollars
        for _ in 0..<60 {
            try? await Task.sleep(for: .milliseconds(1_500))
            guard let status = try? await AnyChainSendAPI.status(id: prepared.id) else { continue }
            if status.status == "failed" || status.status == "refunded" {
                throw BetsAPI.Failure(sentence: "The money couldn't be moved. It's back in your wallet.", reason: status.reason)
            }
            if status.status == "filled" { break }
            progress("On its way…")
        }
        await model.refreshBalances()
        // The far side can lag the send's own status by a moment.
        for _ in 0..<6 {
            await refresh()
            if dollars > before { return }
            try? await Task.sleep(for: .milliseconds(1_500))
        }
    }

    /// Moves the whole balance back to AUSD in the wallet, and returns what arrives. One Face
    /// ID covers both steps: winnings are swapped to USDC, then Relay pays AUSD out on Monad.
    /// Open bets stay where they are.
    func cashOut(model: AppModel, progress: @escaping @MainActor @Sendable (String) -> Void) async throws -> Double? {
        guard let owner, let wallet = model.address else { return nil }
        let to = wallet.checksummed
        let moved = try await model.withSolana { key in try await Self.cashSteps(owner: owner, to: to, key: key, progress: progress) }
        try await Self.followCash(moved.id)
        await model.refreshBalances()
        await refresh()
        return moved.arrives
    }

    /// Every win collected into the one balance, under one Face ID, and nothing moved: the money
    /// stays ready for the next bet. Moving it to the wallet is its own choice (`cashOut(model:)`).
    /// Returns what the wins paid.
    func collectAll(model: AppModel, progress: @escaping @MainActor @Sendable (String) -> Void) async throws -> Double? {
        guard let owner else { return nil }
        let paid = bets.filter { $0.claimable && !$0.claimed }.reduce(0) { $0 + ($1.payout ?? $1.value ?? 0) }
        try await model.withSolana { [self] key in
            try await self.claimWins(owner: owner, key: key, progress: progress)
        }
        await refresh()
        return paid
    }

    /// Claims every winning bet with the key already open and waits for the payouts to land.
    func claimWins(owner: String, key: SolanaKey, progress: @escaping @MainActor @Sendable (String) -> Void) async throws {
        let winners = bets.filter { $0.claimable && !$0.claimed }
        guard !winners.isEmpty else { return }
        progress(winners.count == 1 ? "Collecting your win…" : "Collecting \(winners.count) wins…")
        for bet in winners {
            let signed = try Self.read(try await BetsAPI.claim(owner: owner, position: bet.id)).signed(by: key, allowing: SolanaPrograms.prediction)
            try await BetsAPI.send(signed)
        }
        let ids = Set(winners.map(\.id))
        for _ in 0..<12 {
            try? await Task.sleep(for: .milliseconds(1_200))
            await refresh()
            if !bets.contains(where: { ids.contains($0.id) }) { return }
        }
    }

    /// The cash-out's transactions, signed and sent one by one: a swap of any winnings into USDC,
    /// then Relay's deposit. Returns Relay's request once the deposit is sent.
    nonisolated private static func cashSteps(owner: String, to: String, key: SolanaKey,
                                              progress: @escaping @MainActor @Sendable (String) -> Void) async throws -> (id: String, arrives: Double?) {
        var swapped = false
        for _ in 0..<12 {
            let next = try await BetsAPI.cash(owner: owner, to: to)
            if next.step == "swap", swapped {
                // The swap has landed but the balance read hasn't caught up: never sign it twice.
                try await Task.sleep(for: .milliseconds(1_500))
                continue
            }
            let signed = try read(next.transaction).signed(by: key, allowing: SolanaPrograms.cashOut)
            if next.step == "swap", let request = next.request {
                await progress("Getting your money ready…")
                try await BetsAPI.sendFuel(signed, request: request)
                swapped = true
                continue
            }
            guard next.step == "move", let id = next.id else { break }
            await progress("Sending to your wallet…")
            try await BetsAPI.sendCash(signed)
            return (id, next.arrives)
        }
        throw BetsAPI.Failure(sentence: "Cashing out didn't finish. Check your balance and try again.", reason: "stuck")
    }

    nonisolated private static func followCash(_ id: String) async throws {
        for _ in 0..<40 {
            try? await Task.sleep(for: .milliseconds(1_500))
            guard let status = try? await BetsAPI.cashStatus(id: id) else { continue }
            if status == "failed" {
                throw BetsAPI.Failure(sentence: "The transfer was returned to your predictions side. Nothing was lost.", reason: "refunded")
            }
            if status == "filled" { return }
        }
    }

    nonisolated static func read(_ base64: String) throws -> SolanaTransaction {
        guard let bytes = Data(base64Encoded: base64) else { throw SolanaTransaction.Failure.malformed }
        return try SolanaTransaction(bytes)
    }
}

extension PredictionsAccount {
    /// What to tell the person when a bet, a top-up or a collect didn't go through.
    static func sentence(for error: Error) -> String? {
        switch error {
        case PasskeyFailure.cancelledByUser: return nil
        case let failure as BetsAPI.Failure: return failure.sentence
        case let failure as AnyChainSendAPI.Failure: return failure.sentence
        case SolanaTransaction.Failure.programNotAllowed, SolanaTransaction.Failure.notAddressedToWallet, SolanaTransaction.Failure.malformed:
            return "This didn't check out, so nothing was signed. Update Desk and try again."
        case is AnyChainSend.Failure: return "This top-up didn't check out. Nothing was signed."
        default: return "That didn't go through. Nothing was spent."
        }
    }
}
