import DeskFlow
import DeskMoney
import DeskPerpl
import Foundation
import WidgetKit
import Observation

struct CopiedTrader: Codable, Hashable, Identifiable {
    enum Source: String, Codable { case manual, basket }

    let address: String
    var rules: CopyRules
    let since: Date
    var source: Source?

    var id: String { address.lowercased() }
    var isFromBasket: Bool { source == .basket }
}

struct CopyBasket: Codable, Hashable {
    var size: Int
    var rules: CopyRules
    var rotateHours: Int
    var lastRotation: Date?
}

struct OpenCopy: Codable, Hashable, Identifiable {
    let id: UUID
    let trader: String
    let marketID: UInt32
    let symbol: String
    let isLong: Bool
    let sizeRaw: Int64
    let leverage: Int
    let margin: Double
    var positionID: Int64?
    let openedAt: Date
    var isShadow: Bool?
    var shadow: ShadowFill?
    var lastMark: Double?
    var theirEntry: Double?

    var shadowed: Bool { isShadow == true }
    var notional: Double { margin * Double(leverage) }

    func shadowPnL(takerFeeMicros: Int64) -> Double? {
        guard let shadow, let lastMark else { return nil }
        return shadow.pnl(at: lastMark, takerFeeMicros: takerFeeMicros)
    }
}

struct CopyLogEntry: Codable, Hashable, Identifiable {
    enum Kind: String, Codable { case opened, closed, protected, skipped, failed, paused, resumed, basket }

    let id: UUID
    let date: Date
    let trader: String
    let symbol: String
    let isLong: Bool
    let kind: Kind
    var detail: String
    var leverage: Int?
    var margin: Double?
    var fillSeconds: Double?
    var pnl: Double?
    var isShadow: Bool?
    var slippageBps: Int?
    /// Set by Desk's server on rows it placed on its own; never on the phone's own rows or a close the app asked for.
    var byServer: Bool?

    var shadowed: Bool { isShadow == true }
}

@MainActor
@Observable
final class CopyTrader {
    private(set) var traders: [CopiedTrader]
    private(set) var guards: CopyGuards
    private(set) var isPaused: Bool
    private(set) var log: [CopyLogEntry]
    private(set) var open: [OpenCopy]
    private(set) var basket: CopyBasket?
    private(set) var lastRead: Date?
    private(set) var readProblem: String?
    private(set) var isStreaming = false
    var onEvent: ((String) -> Void)?

    let network: DeskNetwork
    /// Auto-Copy on Desk's server for this account. While it's on, this copier stands aside:
    /// no reads, no orders, no away wakes; its rules and pause go to the server instead.
    let server: ServerCopy
    private var baselines: [String: [String: ObservedPosition]] = [:]
    private var unconfirmedFlat: Set<String> = []
    private var pendingRealised: [UUID: Int64] = [:]
    private var basketRetry: Date?
    private var portfolios: [String: Double] = [:]
    private var accounts: [UInt64: String] = [:]
    private var wokenAt: Date?
    private(set) var lastWokenAt: Date? = UserDefaults.standard.object(forKey: "desk.copy.lastWake") as? Date
    private var cycles = 0
    private var syncedCopying: [String]?
    static weak var current: CopyTrader?
    private let stream = PositionStream()
    private let glance = AutoCopyPublisher()
    private var mainnet = MainnetMarkets()

    private static let pollWhileStreaming: TimeInterval = 15
    private static let pollWithoutStream: TimeInterval = 4
    private static let logLimit = 400
    private static let endpoint = "https://web-lovat-nine-49.vercel.app/api/traders"
    private static let exchange = "0x34B6552d57a35a1D042CcAe1951BD1C370112a6F"
    private static let defaultTakerFeeMicros: Int64 = 345
    /// What shadow sizes against. A simulation given a million AUSD never refuses a copy the
    /// real account could not have afforded, which flatters every figure downstream of it.
    static let shadowPaperBalance = Money(raw: 1_000_000_000)

    init(network: DeskNetwork) {
        self.network = network
        server = ServerCopy(network: network)
        traders = Self.load([CopiedTrader].self, key: "desk.copy.traders", network: network) ?? []
        guards = Self.load(CopyGuards.self, key: "desk.copy.guards", network: network) ?? CopyGuards()
        log = Self.load([CopyLogEntry].self, key: "desk.copy.log", network: network) ?? []
        open = Self.load([OpenCopy].self, key: "desk.copy.open", network: network) ?? []
        basket = Self.load(CopyBasket.self, key: "desk.copy.basket", network: network)
        deferredCloses = Self.load([DeferredClose].self, key: "desk.copy.deferred", network: network) ?? []
        isPaused = AutoCopySwitch.isPaused
        stream.onMove = { [weak self] account in
            guard let self, self.accounts[account] != nil else { return }
            self.wokenAt = self.wokenAt ?? .now
        }
        stream.onState = { [weak self] live in self?.isStreaming = live }
    }

    func rules(for address: String) -> CopyRules? {
        traders.first { $0.id == address.lowercased() }?.rules
    }

    func start(_ address: String, rules: CopyRules) {
        if let index = traders.firstIndex(where: { $0.id == address.lowercased() }) {
            traders[index].rules = rules
            traders[index].source = .manual
        } else {
            traders.append(CopiedTrader(address: address, rules: rules, since: .now, source: .manual))
            baselines[address.lowercased()] = nil
        }
        persist()
    }

    func stop(_ address: String) {
        traders.removeAll { $0.id == address.lowercased() }
        baselines[address.lowercased()] = nil
        persist()
    }

    func setMode(_ mode: CopyMode, for address: String) {
        guard let index = traders.firstIndex(where: { $0.id == address.lowercased() }) else { return }
        traders[index].rules.mode = mode
        persist()
    }

    func setPaused(_ paused: Bool) {
        isPaused = paused
        AutoCopySwitch.isPaused = paused
        if server.isOn { Task { await server.setPaused(paused) } }
        persist()
        ControlCenter.shared.reloadControls(ofKind: AutoCopyControl.controlKind)
    }

    func updateGuards(_ next: CopyGuards) {
        guards = next
        persist()
    }

    func startBasket(size: Int, rules: CopyRules, rotateHours: Int) {
        basket = CopyBasket(size: size, rules: rules, rotateHours: rotateHours, lastRotation: nil)
        persist()
    }

    func stopBasket() {
        basket = nil
        traders.removeAll(where: \.isFromBasket)
        persist()
    }

    func closeShadow(_ copy: OpenCopy) {
        guard copy.shadowed, let mark = copy.lastMark else { return }
        settleShadow(copy, at: mark, detail: "Closed by you.")
    }

    struct Figures {
        let realised: Double
        let today: Double
        let winRate: Double?
        let closed: Int
        let copies: Int
        let averageFillSeconds: Double?
        let averageSlippageBps: Double?
    }

    /// What the screens show: the server's copies and log while it runs this account.
    var shownLog: [CopyLogEntry] { server.isOn ? server.log : log }
    var shownOpen: [OpenCopy] { server.isOn ? server.open : open }

    func figures(shadow: Bool) -> Figures {
        let dayStart = Calendar.current.startOfDay(for: .now)
        let entries = shownLog.filter { $0.shadowed == shadow }
        let closed = entries.compactMap(\.pnl)
        let fills = entries.compactMap(\.fillSeconds)
        let slips = entries.compactMap(\.slippageBps)
        return Figures(
            realised: closed.reduce(0, +),
            today: entries.filter { $0.date >= dayStart }.compactMap(\.pnl).reduce(0, +),
            winRate: closed.isEmpty ? nil : Double(closed.filter { $0 > 0 }.count) / Double(closed.count),
            closed: closed.count,
            copies: entries.filter { $0.kind == .opened }.count,
            averageFillSeconds: fills.isEmpty ? nil : fills.reduce(0, +) / Double(fills.count),
            averageSlippageBps: slips.isEmpty ? nil : Double(slips.reduce(0, +)) / Double(slips.count))
    }

    /// Whether the person has any money in this: a live trader or a live copy. Every
    /// summary shows one mode; paper and money are never added into one figure.
    var showsLiveFigures: Bool {
        traders.contains { $0.rules.mode == .live } || shownOpen.contains { !$0.shadowed }
    }

    var realisedToday: Double { figures(shadow: !showsLiveFigures).today }

    func isCopying(_ address: String) -> Bool { traders.contains { $0.id == address.lowercased() } }

    private static func microsClamping(_ value: Double) -> Int64 {
        guard !value.isNaN else { return 0 }
        let micros = (value * 1_000_000).rounded()
        return Int64(exactly: micros) ?? (micros < 0 ? Int64.min / 2 : Int64.max / 2)
    }

    func takerFee(for symbol: String) -> Int64 {
        mainnet.market(symbol)?.config.takerFeeMicros ?? Self.defaultTakerFeeMicros
    }

    func record(for address: String) -> (live: Double, shadow: Double, trades: Int) {
        let entries = log.filter { $0.trader.lowercased() == address.lowercased() }
        return (entries.filter { !$0.shadowed }.compactMap(\.pnl).reduce(0, +),
                entries.filter(\.shadowed).compactMap(\.pnl).reduce(0, +),
                entries.compactMap(\.pnl).count)
    }

    func wake() async -> Bool {
        let before = cycles
        wokenAt = wokenAt ?? .now
        lastWokenAt = .now
        UserDefaults.standard.set(lastWokenAt, forKey: "desk.copy.lastWake")
        for _ in 0..<100 {
            if cycles > before { return true }
            try? await Task.sleep(for: .milliseconds(200))
        }
        return false
    }

    func run(model: AppModel, market: MarketModel, session: TradingSession) async {
        Self.current = self
        defer { stream.stop(); if Self.current === self { Self.current = nil } }
        var lastCycle = Date.distantPast
        var lastServerLook = Date.distantPast
        var streaming = false
        while !Task.isCancelled {
            server.bind(address: model.address?.checksummed)
            if AutoCopySwitch.isPaused != isPaused {
                isPaused = AutoCopySwitch.isPaused
                if server.isOn { let paused = isPaused; Task { await server.setPaused(paused) } }
                record(CopyLogEntry(
                    id: UUID(), date: .now, trader: "", symbol: "", isLong: true, kind: isPaused ? .paused : .resumed,
                    detail: isPaused ? "Auto-copy paused from outside Desk." : "Auto-copy resumed from outside Desk."))
            }
            if server.isOn, Date.now.timeIntervalSince(lastServerLook) >= Self.pollWhileStreaming {
                lastServerLook = .now
                server.syncRules(traders: traders, guards: guards)
                await server.refresh()
            }
            let active = !server.isOn && (!traders.isEmpty || basket != nil || !open.isEmpty)
            if active != streaming {
                streaming = active
                if active {
                    stream.start(url: URL(string: "wss://rpc.monad.xyz")!, exchange: Self.exchange)
                } else {
                    stream.stop()
                }
            }
            let interval = isStreaming ? Self.pollWhileStreaming : Self.pollWithoutStream
            if active && (wokenAt != nil || Date.now.timeIntervalSince(lastCycle) >= interval) {
                let seenAt = wokenAt ?? .now
                wokenAt = nil
                lastCycle = .now
                await cycle(seenAt: seenAt, model: model, market: market, session: session)
                cycles += 1
            } else if !active {
                baselines = [:]
                readProblem = nil
            }
            let copying = AutoCopyAway.isOn && !server.isOn ? traders.map { $0.address.lowercased() }.sorted() : []
            if copying != syncedCopying {
                syncedCopying = copying
                TradeAlerts.shared.setCopying(copying)
            }
            glance.follow(self)
            try? await Task.sleep(for: .milliseconds(200))
        }
    }

    /// Saved with the copies, so a relaunch or a network round trip still closes them.
    private struct DeferredClose: Codable, Equatable { let trader: String; let symbol: String; let verb: String }
    private var deferredCloses: [DeferredClose] = [] {
        didSet { Self.save(deferredCloses, key: "desk.copy.deferred", network: network) }
    }

    private func cycle(seenAt: Date, model: AppModel, market: MarketModel, session: TradingSession) async {
        await rotateBasketIfDue()
        guard !traders.isEmpty || !open.isEmpty else { return }
        guard let books = await readBooks() else {
            readProblem = "Perpl mainnet couldn't be read. Retrying."
            return
        }
        readProblem = nil
        lastRead = .now
        stream.watch(Set(accounts.keys))

        var marks: [String: Double] = [:]
        for book in books.values {
            for position in book.values where position.mark > 0 { marks[position.symbol] = position.mark }
        }
        if mainnet.isStale && open.contains(where: { $0.shadowed && marks[$0.symbol] == nil }) {
            await refreshMainnet()
        }
        for (symbol, mark) in mainnet.marks where marks[symbol] == nil { marks[symbol] = mark }

        reconcileLive(model: model)
        backfillRealised(model: model)
        priceShadows(marks)
        if model.trading.positions.value != nil, !deferredCloses.isEmpty {
            let due = deferredCloses
            deferredCloses = []
            for close in due {
                await closeCopy(trader: close.trader, symbol: close.symbol, because: close.verb,
                                mark: marks[close.symbol] ?? 0, model: model, market: market, session: session)
            }
        }

        for trader in traders {
            guard let after = books[trader.id] else { continue }
            guard let before = baselines[trader.id] else {
                baselines[trader.id] = after
                continue
            }
            // Held to empty in one reading can be a failed read arriving as a success. A real close
            // still reads empty on the next cycle, so waiting one costs nothing.
            if after.isEmpty, !before.isEmpty, unconfirmedFlat.insert(trader.id).inserted {
                continue
            }
            if !after.isEmpty { unconfirmedFlat.remove(trader.id) }
            baselines[trader.id] = after
            for move in CopyPlanner.moves(before: before, after: after) {
                guard let rules = rules(for: trader.address) else { break }
                switch move {
                case .opened(let position):
                    await openCopy(position, trader: trader.address, rules: rules, seenAt: seenAt,
                                   model: model, market: market, session: session)
                case .flipped(let position):
                    await closeCopy(trader: trader.address, symbol: position.symbol, because: "flipped",
                                    mark: position.mark, model: model, market: market, session: session)
                    await openCopy(position, trader: trader.address, rules: rules, seenAt: seenAt,
                                   model: model, market: market, session: session)
                case .closed(let position):
                    guard rules.closeWithTrader else { continue }
                    await closeCopy(trader: trader.address, symbol: position.symbol, because: "closed",
                                    mark: marks[position.symbol] ?? position.mark,
                                    model: model, market: market, session: session)
                }
            }
        }
    }

    private func readBooks() async -> [String: [String: ObservedPosition]]? {
        let addresses = Array(Set(traders.map(\.id) + open.map { $0.trader.lowercased() })).sorted().prefix(20)
        guard !addresses.isEmpty else { return [:] }
        var components = URLComponents(string: Self.endpoint)!
        components.queryItems = [
            URLQueryItem(name: "view", value: "following"),
            URLQueryItem(name: "addresses", value: addresses.joined(separator: ",")),
            URLQueryItem(name: "fresh", value: "1"),
        ]
        guard let url = components.url,
              let (data, response) = try? await URLSession.shared.data(from: url),
              (response as? HTTPURLResponse)?.statusCode == 200,
              let body = try? JSONDecoder().decode(Books.self, from: data) else { return nil }
        var books: [String: [String: ObservedPosition]] = [:]
        var seen: Set<String> = []
        for trader in body.traders {
            if trader.unreadable == true { continue }
            var book: [String: ObservedPosition] = [:]
            for position in trader.positions {
                let size = Double(position.size) ?? 0
                let entry = Double(position.entry) ?? 0
                let mark = Double(position.mark) ?? 0
                guard size.isFinite, size > 0, entry.isFinite, entry > 0, mark.isFinite, mark >= 0 else { continue }
                let observed = ObservedPosition(
                    symbol: position.market, side: position.isLong ? .long : .short,
                    size: size, entry: entry, mark: mark,
                    collateral: Double(position.collateral).flatMap { $0.isFinite ? $0 : nil } ?? 0,
                    leverage: position.leverage.flatMap { $0.isFinite && $0 > 0 ? $0 : nil })
                book[observed.symbol] = observed
            }
            books[trader.id] = book
            portfolios[trader.id] = trader.portfolio
            if let account = trader.accountId.flatMap(UInt64.init) { accounts[account] = trader.id }
            seen.insert(trader.id)
        }
        let live = Set(traders.map(\.id)).union(open.map { $0.trader.lowercased() })
        accounts = accounts.filter { live.contains($0.value) }
        portfolios = portfolios.filter { live.contains($0.key) }
        baselines = baselines.filter { live.contains($0.key) }
        unconfirmedFlat = unconfirmedFlat.intersection(seen)
        return books
    }

    private struct Books: Decodable { let traders: [TraderSnapshot] }

    private func refreshMainnet() async {
        if let fetched = await MainnetMarkets.fetch() { mainnet.update(fetched) }
    }

    private func rotateBasketIfDue() async {
        guard let basket else { return }
        if let basketRetry, Date.now < basketRetry { return }
        if let last = basket.lastRotation, Date.now.timeIntervalSince(last) < Double(basket.rotateHours) * 3600 { return }
        let manual = Set(traders.filter { !$0.isFromBasket }.map(\.id))
        var candidates = await basketCandidates(view: "scores")
        if candidates.count < basket.size { candidates += await basketCandidates(view: "top") }
        var seen = Set<String>()
        let picked = candidates
            .filter { !manual.contains($0.lowercased()) && seen.insert($0.lowercased()).inserted }
            .prefix(basket.size)
            .map { $0 }
        guard !picked.isEmpty else {
            basketRetry = .now.addingTimeInterval(600)
            return
        }
        basketRetry = nil
        let pickedIDs = Set(picked.map { $0.lowercased() })
        let leaving = traders.filter { $0.isFromBasket && !pickedIDs.contains($0.id) }.count
        let joining = picked.filter { address in !traders.contains { $0.id == address.lowercased() } }
        traders.removeAll { $0.isFromBasket && !pickedIDs.contains($0.id) }
        for address in joining {
            traders.append(CopiedTrader(address: address, rules: basket.rules, since: .now, source: .basket))
        }
        self.basket?.lastRotation = .now
        if leaving > 0 || !joining.isEmpty {
            record(CopyLogEntry(
                id: UUID(), date: .now, trader: joining.first ?? "", symbol: "", isLong: true, kind: .basket,
                detail: "Basket re-picked from the leaderboard: \(joining.count) in, \(leaving) out.",
                isShadow: basket.rules.mode == .shadow))
        }
        persist()
    }

    private func basketCandidates(view: String) async -> [String] {
        var components = URLComponents(string: Self.endpoint)!
        components.queryItems = [URLQueryItem(name: "view", value: view)]
        guard let url = components.url,
              let (data, response) = try? await URLSession.shared.data(from: url),
              (response as? HTTPURLResponse)?.statusCode == 200,
              let body = try? JSONDecoder().decode(Candidates.self, from: data) else { return [] }
        return body.traders.filter { $0.score.map { $0 >= 50 } ?? !($0.positions ?? []).isEmpty }.map(\.address)
    }

    private struct Candidates: Decodable {
        struct Row: Decodable { let address: String; let score: Int?; let positions: [TraderPosition]? }
        let traders: [Row]
    }

    private func priceShadows(_ marks: [String: Double]) {
        for copy in open where copy.shadowed {
            guard let mark = marks[copy.symbol], let index = open.firstIndex(where: { $0.id == copy.id }) else { continue }
            open[index].lastMark = mark
            if let fill = copy.shadow, let ended = fill.triggered(at: mark) {
                let detail = switch ended.exit {
                case .liquidation: "Liquidated: the margin was gone."
                case .stop: "Stop loss hit."
                case .take: "Take profit hit."
                }
                settleShadow(open[index], at: ended.price, detail: detail, protected: ended.exit != .liquidation)
            }
        }
    }

    private func settleShadow(_ copy: OpenCopy, at price: Double, detail: String, protected: Bool = false) {
        guard let fill = copy.shadow else { return }
        open.removeAll { $0.id == copy.id }
        record(CopyLogEntry(
            id: UUID(), date: .now, trader: copy.trader, symbol: copy.symbol, isLong: copy.isLong,
            kind: protected ? .protected : .closed, detail: detail, leverage: copy.leverage, margin: copy.margin,
            pnl: fill.pnl(at: price, takerFeeMicros: takerFee(for: copy.symbol)), isShadow: true))
    }

    private func openCopy(
        _ theirs: ObservedPosition, trader: String, rules: CopyRules, seenAt: Date,
        model: AppModel, market: MarketModel, session: TradingSession
    ) async {
        let shadow = rules.mode == .shadow
        let side = CopyPlanner.side(for: theirs, rules: rules)
        func note(_ kind: CopyLogEntry.Kind, _ detail: String) {
            record(CopyLogEntry(id: UUID(), date: .now, trader: trader, symbol: theirs.symbol,
                                isLong: side == .long, kind: kind, detail: detail, isShadow: shadow))
        }
        guard !isPaused else { return note(.skipped, "Auto-copy was paused.") }
        if !shadow, !model.isKeyUnlocked { return note(.skipped, "Desk was locked, so nothing was sent.") }

        if shadow, mainnet.market(theirs.symbol) == nil { await refreshMainnet() }
        let target = shadow
            ? mainnet.market(theirs.symbol)
            : market.allMarkets.first { $0.symbol.caseInsensitiveCompare(theirs.symbol) == .orderedSame }
        guard let target else {
            return note(.skipped, "\(theirs.symbol) isn't listed on Perpl \(shadow ? "mainnet" : network.shortName.lowercased()).")
        }
        let symbol = target.symbol.uppercased()
        guard !open.contains(where: { $0.trader.lowercased() == trader.lowercased() && $0.symbol == symbol && $0.shadowed == shadow }) else {
            return note(.skipped, "A copy of this trader's \(symbol) trade is already open.")
        }
        let mark = shadow
            ? Price(text: String(format: "%.8f", theirs.mark), decimals: target.config.priceDecimals, rounding: .towardZero)
            : market.price(for: target)
        guard let mark, mark.raw > 0 else { return note(.skipped, "No live \(symbol) price to size from.") }
        // The venue holds one position per market, so a copy on the other side of something
        // the person opened themselves would close their own trade, not open a copy.
        if !shadow, model.openPositions.contains(where: { $0.marketID == target.id && ($0.side == .long) != (side == .long) }) {
            return note(.skipped, "You hold the other side of \(symbol) yourself; the copy would have closed it.")
        }

        let peers = open.filter { $0.shadowed == shadow }
        let exposure = peers.map { CopyExposure(symbol: $0.symbol, side: $0.isLong ? .long : .short, notional: $0.notional) }
        let today = figures(shadow: shadow).today
        let free = shadow ? Self.shadowPaperBalance : model.collateral.value

        let plan: CopyPlan
        switch CopyPlanner.plan(
            copying: theirs, traderPortfolio: portfolios[trader.lowercased()], rules: rules, guards: guards,
            market: target, mark: mark, free: free, openCopies: exposure,
            realisedToday: Money(raw: Self.microsClamping(today)) ?? .zero
        ) {
        case .failure(let skip):
            // Only money pauses everything; a paper loss stops paper copies for the day. Through
            // `setPaused`, so the App Group flag the widget, Siri and Control Center read is set too.
            if case .dailyLossLimit = skip, !shadow {
                setPaused(true)
                return note(.paused, sentence(for: skip, rules: rules))
            }
            return note(.skipped, sentence(for: skip, rules: rules))
        case .success(let value):
            plan = value
        }

        let label = "\(side == .long ? "Long" : "Short") \(symbol) \(plan.leverage)×"
        var entry = CopyLogEntry(
            id: UUID(), date: .now, trader: trader, symbol: symbol, isLong: side == .long, kind: .opened,
            detail: detail(for: plan, rules: rules), leverage: plan.leverage, margin: plan.margin, isShadow: shadow)

        if shadow {
            let markValue = Double(mark.raw) / pow(10, Double(mark.decimals))
            let fill = ShadowFill(
                mark: markValue, plan: plan, takerFeeMicros: target.config.takerFeeMicros,
                maintenanceMarginFraction: target.config.maintenanceMarginFraction, rules: rules)
            open.append(OpenCopy(
                id: UUID(), trader: trader, marketID: target.id, symbol: symbol, isLong: side == .long,
                sizeRaw: plan.draft.size.raw, leverage: plan.leverage, margin: plan.margin, positionID: nil,
                openedAt: .now, isShadow: true, shadow: fill, lastMark: markValue, theirEntry: theirs.entry))
            entry.fillSeconds = Date.now.timeIntervalSince(seenAt)
            // Against the mark this copy was priced at, not the trader's entry: that is a price on
            // another venue, and the gap between two venues is not slippage.
            entry.slippageBps = CopyPlanner.chaseBps(entry: markValue, mark: fill.entry, side: side)
            record(entry)
            onEvent?("Shadow copied \(Self.name(for: trader)): \(label)")
            return
        }

        do {
            let held = Set(model.openPositions.map(\.positionID))
            let isLong = side == .long
            let heldSizes = Dictionary(uniqueKeysWithValues: model.openPositions
                .filter { $0.marketID == target.id && ($0.side == .long) == isLong }
                .map { ($0.positionID, $0.sizeRaw) })
            let handOrders = session.handOrders[target.id] ?? 0
            let handInFlight = await session.handOrderUnresolved(on: target.id)
            let snapshotIsLive = session.isConnected
            let epoch = session.connectionEpoch
            let frameID = try await session.placeCopy(plan.draft, in: target)
            var outcome = await settlement(of: frameID, session: session, retryBlocks: target.orderRetryBlocks, since: epoch)
            guard !Task.isCancelled else { return note(.failed, "Perpl didn't confirm this copy. Check your \(symbol) position; Desk isn't tracking it.") }
            var late: PerplPosition?
            switch outcome {
            case .settled?, .unfilled?, .rejected?, .failed?: break
            default:
                late = await newPosition(marketID: target.id, isLong: isLong, model: model, excluding: held)
                outcome = await session.phase(of: frameID)
                if case .failed? = outcome {
                    if session.connectionEpoch == epoch {
                        outcome = await settlement(of: frameID, session: session, retryBlocks: target.orderRetryBlocks, since: epoch)
                    } else {
                        outcome = nil
                    }
                }
                guard !Task.isCancelled else { return note(.failed, "Perpl didn't confirm this copy. Check your \(symbol) position; Desk isn't tracking it.") }
            }
            switch outcome {
            case .settled:
                let filled = await newPosition(marketID: target.id, isLong: side == .long, model: model)
                let got = await session.fill(of: frameID)
                let planned = plan.draft.size.raw
                let sizeRaw = (got?.filledRaw ?? 0) > 0 ? min(got!.filledRaw, planned) : planned
                let margin = planned > 0 ? plan.margin * Double(sizeRaw) / Double(planned) : plan.margin
                if got?.isPartial == true { entry.detail += " · partly filled" }
                open.append(OpenCopy(
                    id: UUID(), trader: trader, marketID: target.id, symbol: symbol, isLong: side == .long,
                    sizeRaw: sizeRaw, leverage: plan.leverage, margin: margin,
                    positionID: filled?.positionID, openedAt: .now, theirEntry: theirs.entry))
                entry.fillSeconds = Date.now.timeIntervalSince(seenAt)
                if let filled, let price = target.price(filled.entryRaw) {
                    let fillValue = Double(price.raw) / pow(10, Double(price.decimals))
                    entry.slippageBps = CopyPlanner.chaseBps(
                        entry: Double(mark.raw) / pow(10, Double(mark.decimals)), mark: fillValue, side: side)
                }
                record(entry)
                onEvent?("Copied \(Self.name(for: trader)): \(label)")
            case .rejected(let code, let subReason, let error):
                note(.failed, error ?? TradingSession.reason(code: code, subReason: subReason))
            case .failed(let reason, let failure):
                note(.failed, TradingSession.failure(reason: reason, failure: failure))
            case .unfilled:
                note(.failed, "Not filled within the slippage limit. Nothing was opened.")
            default:
                // No answer is not no fill: a late fill is a real position and must count against the limits.
                // Only a fill no hand order explains, no larger than this order, is taken (Perpl merges fills).
                let planned = plan.draft.size.raw
                let byHand = handInFlight || (session.handOrders[target.id] ?? 0) != handOrders
                let changed = model.openPositions.filter { position in
                    heldSizes[position.positionID].map { position.sizeRaw != $0 } ?? false
                }
                let grown = changed.count == 1 ? changed.first.flatMap { position -> PerplPosition? in
                    let before = heldSizes[position.positionID] ?? 0
                    return position.sizeRaw > before && position.sizeRaw - before <= planned ? position : nil
                } : nil
                var adopted: (positionID: Int64, sizeRaw: Int64)?
                if !byHand, snapshotIsLive {
                    if let late, late.sizeRaw <= planned, changed.isEmpty {
                        adopted = (late.positionID, late.sizeRaw)
                    } else if late == nil, let grown {
                        adopted = (grown.positionID, grown.sizeRaw - (heldSizes[grown.positionID] ?? 0))
                    }
                }
                if let adopted {
                    open.append(OpenCopy(
                        id: UUID(), trader: trader, marketID: target.id, symbol: symbol, isLong: isLong,
                        sizeRaw: adopted.sizeRaw, leverage: plan.leverage,
                        margin: planned > 0 ? plan.margin * Double(adopted.sizeRaw) / Double(planned) : plan.margin,
                        positionID: adopted.positionID, openedAt: .now, theirEntry: theirs.entry))
                    entry.detail += " · filled late"
                    record(entry)
                    onEvent?("Copied \(Self.name(for: trader)): \(label)")
                } else {
                    note(.failed, "Perpl didn't confirm this copy. Check your \(symbol) position; Desk isn't tracking it.")
                }
            }
        } catch {
            note(.failed, TradingSession.sentence(for: error))
        }
    }

    private func closeCopy(
        trader: String, symbol: String, because verb: String, mark: Double,
        model: AppModel, market: MarketModel, session: TradingSession
    ) async {
        let reason = verb == "flipped" ? "They flipped, so the copy was closed first." : "Closed with the trader."
        for copy in open where copy.shadowed && copy.trader.lowercased() == trader.lowercased() && copy.symbol == symbol {
            settleShadow(copy, at: mark > 0 ? mark : (copy.lastMark ?? copy.shadow?.entry ?? 0), detail: reason)
        }

        guard let copy = open.first(where: { !$0.shadowed && $0.trader.lowercased() == trader.lowercased() && $0.symbol == symbol }) else { return }
        func note(_ kind: CopyLogEntry.Kind, _ detail: String, pnl: Double? = nil) {
            record(CopyLogEntry(id: UUID(), date: .now, trader: trader, symbol: symbol, isLong: copy.isLong,
                                kind: kind, detail: detail, leverage: copy.leverage, margin: copy.margin, pnl: pnl))
        }
        let side: Side = copy.isLong ? .long : .short
        // An unread book is not an empty one. Desk tries to read it, and if it can't yet,
        // the close waits for the first cycle that can rather than being lost.
        if model.trading.positions.value == nil {
            try? await session.connect()
            for _ in 0..<12 where model.trading.positions.value == nil {
                try? await Task.sleep(for: .milliseconds(250))
            }
        }
        guard model.trading.positions.value != nil else {
            guard !deferredCloses.contains(where: { $0.trader == trader.lowercased() && $0.symbol == symbol }) else { return }
            deferredCloses.append(DeferredClose(trader: trader.lowercased(), symbol: symbol, verb: verb))
            return note(.failed, "They \(verb), but Desk couldn't read your positions yet. It will close your copy once it can.")
        }
        guard let position = model.openPositions.first(where: { candidate in
            copy.positionID.map { candidate.positionID == $0 } ?? (candidate.marketID == copy.marketID && candidate.side == side)
        }) else {
            open.removeAll { $0.id == copy.id }
            let entryID = UUID()
            let pnl = copy.positionID
                .flatMap { id in model.closedTrades.first { $0.positionID == id }?.realisedPnLRaw }
                .map { Double($0) / 1_000_000 }
            if pnl == nil, let id = copy.positionID { pendingRealised[entryID] = id }
            record(CopyLogEntry(id: entryID, date: .now, trader: trader, symbol: symbol, isLong: copy.isLong,
                                kind: .protected, detail: "Already closed on Perpl before they \(verb).",
                                leverage: copy.leverage, margin: copy.margin, pnl: pnl))
            return
        }
        guard model.isKeyUnlocked else {
            return note(.failed, "They \(verb), but Desk was locked. Your copy is still open; close it from Perps.")
        }
        guard let target = market.market(id: copy.marketID),
              let size = target.size(min(copy.sizeRaw, position.sizeRaw)) else {
            return note(.failed, "The \(symbol) market couldn't be read, so your copy is still open.")
        }
        do {
            let epoch = session.connectionEpoch
            let frameID = try await session.closeCopy(position, size: size, in: target)
            let outcome = await settlement(of: frameID, session: session, retryBlocks: target.orderRetryBlocks, since: epoch)
            guard !Task.isCancelled else { return note(.failed, "Perpl didn't confirm the close. Check your \(symbol) position.") }
            switch outcome {
            case .settled:
                // A close is an immediate-or-cancel order and can fill in part. The rest of
                // the copy is still a live position, so it stays tracked at what is left.
                if let got = await session.fill(of: frameID), got.isPartial, got.filledRaw < copy.sizeRaw {
                    let left = copy.sizeRaw - got.filledRaw
                    let share = copy.sizeRaw > 0 ? Double(left) / Double(copy.sizeRaw) : 1
                    open.removeAll { $0.id == copy.id }
                    open.append(OpenCopy(
                        id: copy.id, trader: copy.trader, marketID: copy.marketID, symbol: copy.symbol,
                        isLong: copy.isLong, sizeRaw: left, leverage: copy.leverage, margin: copy.margin * share,
                        positionID: copy.positionID, openedAt: copy.openedAt, theirEntry: copy.theirEntry))
                    note(.failed, "Partly closed within the slippage limit. The rest of your copy is still open.")
                    return
                }
                open.removeAll { $0.id == copy.id }
                let pnl = await realised(positionID: position.positionID, model: model)
                let entryID = UUID()
                if pnl == nil { pendingRealised[entryID] = position.positionID }
                record(CopyLogEntry(id: entryID, date: .now, trader: trader, symbol: symbol, isLong: copy.isLong,
                                    kind: .closed, detail: reason, leverage: copy.leverage, margin: copy.margin,
                                    pnl: pnl))
                onEvent?("Closed copy of \(Self.name(for: trader)) \(symbol)")
            case .rejected(let code, let subReason, let error):
                note(.failed, (error ?? TradingSession.reason(code: code, subReason: subReason)) + " Your copy is still open.")
            case .failed(let reason, let failure):
                note(.failed, TradingSession.failure(reason: reason, failure: failure) + " Your copy is still open.")
            case .unfilled:
                note(.failed, "The close did not fill within the slippage limit. Your copy is still open.")
            default:
                note(.failed, "Perpl didn't confirm the close. Check your \(symbol) position.")
            }
        } catch {
            note(.failed, TradingSession.sentence(for: error) + " Your copy is still open.")
        }
    }

    private func reconcileLive(model: AppModel) {
        guard model.trading.positions.value != nil else { return }
        for copy in open where !copy.shadowed {
            let positionID = copy.positionID ?? model.closedTrades
                .filter { $0.marketID == copy.marketID && $0.isLong == copy.isLong && $0.closedAt >= copy.openedAt }
                .max { $0.positionID < $1.positionID }?.positionID
            guard let positionID,
                  !model.openPositions.contains(where: { $0.positionID == positionID }) else { continue }
            let closed = model.closedTrades.first { $0.positionID == positionID }
            open.removeAll { $0.id == copy.id }
            record(CopyLogEntry(
                id: UUID(), date: .now, trader: copy.trader, symbol: copy.symbol, isLong: copy.isLong,
                kind: .protected, detail: "Closed on Perpl by your stop loss, take profit or by hand.",
                leverage: copy.leverage, margin: copy.margin,
                pnl: closed?.realisedPnLRaw.map { Double($0) / 1_000_000 }))
        }
    }

    /// A failure is held until the order deadline and a full retry window have both passed, since a
    /// later non-failure still decides it. A failure seen while Desk was not listening throughout is nil.
    private func settlement(
        of frameID: Int64, session: TradingSession, retryBlocks: UInt32, since epoch: Int
    ) async -> OrderPhase? {
        let start = ContinuousClock.now
        let minimum = TradingSession.blockTime * Int(retryBlocks)
        var failedAt: (block: Int64, at: ContinuousClock.Instant)?
        while true {
            switch await session.phase(of: frameID) {
            case .settled?, .unfilled?, .rejected?: return await session.phase(of: frameID)
            case .failed?:
                let seen = failedAt ?? (session.headBlock, .now)
                failedAt = seen
                let elapsed = ContinuousClock.now - seen.at
                let pastDeadline = await session.isPastDeadline(frameID)
                let windowPassed = pastDeadline && elapsed >= minimum
                    && session.headBlock > seen.block + Int64(retryBlocks)
                if windowPassed || elapsed > .seconds(12) {
                    let phase = await session.phase(of: frameID)
                    if case .failed? = phase, session.connectionEpoch != epoch { return nil }
                    return phase
                }
            default:
                if ContinuousClock.now - start > .seconds(20) { return await session.phase(of: frameID) }
            }
            do { try await Task.sleep(for: .milliseconds(250)) } catch { return nil }
        }
    }

    private func newPosition(marketID: UInt32, isLong: Bool, model: AppModel, excluding held: Set<Int64> = []) async -> PerplPosition? {
        let tracked = Set(open.compactMap(\.positionID)).union(held)
        for _ in 0..<20 {
            if let found = model.openPositions
                .filter({ $0.marketID == marketID && ($0.side == .long) == isLong && !tracked.contains($0.positionID) })
                .max(by: { $0.positionID < $1.positionID }) {
                return found
            }
            try? await Task.sleep(for: .milliseconds(250))
        }
        return nil
    }

    private func backfillRealised(model: AppModel) {
        guard !pendingRealised.isEmpty, model.trading.positions.value != nil else { return }
        for (entryID, positionID) in pendingRealised {
            guard let raw = model.closedTrades.first(where: { $0.positionID == positionID })?.realisedPnLRaw
            else { continue }
            pendingRealised[entryID] = nil
            guard let index = log.firstIndex(where: { $0.id == entryID }) else { continue }
            log[index].pnl = Double(raw) / 1_000_000
            persist()
        }
    }

    private func realised(positionID: Int64, model: AppModel) async -> Double? {
        for _ in 0..<20 {
            if let raw = model.closedTrades.first(where: { $0.positionID == positionID })?.realisedPnLRaw {
                return Double(raw) / 1_000_000
            }
            try? await Task.sleep(for: .milliseconds(250))
        }
        return nil
    }

    private func record(_ entry: CopyLogEntry) {
        log.insert(entry, at: 0)
        if log.count > Self.logLimit { log.removeLast(log.count - Self.logLimit) }
        persist()
    }

    private func detail(for plan: CopyPlan, rules: CopyRules) -> String {
        var parts = [String(format: "%.2f AUSD margin", plan.margin)]
        if rules.direction == .fade { parts.append("fading them") }
        if rules.sizing == .conviction, plan.margin != Double(rules.marginPerTrade) {
            parts.append(String(format: "%.1f× conviction", plan.margin / Double(rules.marginPerTrade)))
        }
        if let stop = rules.stopLossPercent { parts.append("stop −\(stop)%") }
        if let take = rules.takeProfitPercent { parts.append("take +\(take)%") }
        return parts.joined(separator: " · ")
    }

    private func sentence(for skip: CopySkip, rules: CopyRules) -> String {
        switch skip {
        case .marketNotListed: "This market isn't listed on Perpl \(network.shortName.lowercased())."
        case .marketClosed: "The market is closed for trading."
        case .openCopiesLimit(let limit): "\(limit) copies are already open, your limit."
        case .dailyLossLimit(let limit): rules.mode == .shadow
            ? "Today's shadow losses reached your \(limit) AUSD limit; no more paper copies today."
            : "Today's copy losses reached your \(limit) AUSD limit, so auto-copy paused."
        case .insufficientBalance: "Not enough free AUSD for a \(rules.marginPerTrade) AUSD copy."
        case .chased(let bps): String(format: "Price had already moved %.2f%% against the copy since their entry.", Double(bps) / 100)
        case .tooSmall: "\(rules.marginPerTrade) AUSD is too small to size on this market."
        case .offsetsOpenCopy: "It would offset a copy you already hold on the other side of this market."
        case .exposureLimit(let limit): "This market already holds your \(limit) AUSD exposure limit."
        }
    }

    static func name(for address: String) -> String {
        let names = UserDefaults.standard.dictionary(forKey: "desk.traderNicknames") as? [String: String] ?? [:]
        return names[address.lowercased()] ?? IdentityDirectory.shared.displayName(for: address)
    }

    private func persist() {
        Self.save(traders, key: "desk.copy.traders", network: network)
        Self.save(guards, key: "desk.copy.guards", network: network)
        Self.save(log, key: "desk.copy.log", network: network)
        Self.save(open, key: "desk.copy.open", network: network)
        Self.save(basket, key: "desk.copy.basket", network: network)
        server.syncRules(traders: traders, guards: guards)
    }

    private static func load<T: Decodable>(_ type: T.Type, key: String, network: DeskNetwork) -> T? {
        UserDefaults.standard.data(forKey: "\(key).\(network.rawValue)").flatMap { try? decoder.decode(type, from: $0) }
    }

    private static let encoder = JSONEncoder()
    private static let decoder = JSONDecoder()

    private static func save<T: Encodable>(_ value: T, key: String, network: DeskNetwork) {
        UserDefaults.standard.set(try? encoder.encode(value), forKey: "\(key).\(network.rawValue)")
    }

    #if DEBUG
    func seedForReview() {
        guard log.isEmpty else { return }
        let whale = "0x95D2602d30DA1179fd13274839e60345857ca648"
        traders = [CopiedTrader(address: whale, rules: CopyRules(mode: .shadow, sizing: .conviction),
                                since: .now.addingTimeInterval(-86_400), source: .manual)]
        func entry(_ minutes: Double, _ symbol: String, _ long: Bool, _ kind: CopyLogEntry.Kind, _ detail: String,
                   fill: Double? = nil, pnl: Double? = nil, slip: Int? = nil) -> CopyLogEntry {
            CopyLogEntry(id: UUID(), date: .now.addingTimeInterval(-minutes * 60), trader: whale, symbol: symbol,
                         isLong: long, kind: kind, detail: detail, leverage: 5, margin: 10, fillSeconds: fill, pnl: pnl,
                         isShadow: true, slippageBps: slip)
        }
        log = [
            entry(3, "ETH", true, .opened, "10.00 AUSD margin · stop −25%", fill: 0.9, slip: 4),
            entry(42, "BTC", false, .closed, "Closed with the trader.", pnl: 3.12),
            entry(95, "SOL", true, .skipped, "Price had already moved 1.40% against the copy since their entry."),
            entry(130, "BTC", false, .opened, "14.20 AUSD margin · 1.4× conviction · stop −25%", fill: 1.2, slip: -2),
            entry(300, "MON", true, .protected, "Stop loss hit.", pnl: -2.5),
        ]
        let fill = ShadowFill(entry: 2_440.7, units: 0.0205, margin: 10, leverage: 5, isLong: true,
                              stop: 2_318.7, take: nil, fees: 0.017)
        open = [OpenCopy(id: UUID(), trader: whale, marketID: 20, symbol: "ETH", isLong: true, sizeRaw: 20,
                         leverage: 5, margin: 10, positionID: nil, openedAt: .now.addingTimeInterval(-180),
                         isShadow: true, shadow: fill, lastMark: 2_458, theirEntry: 2_440)]
    }
    #endif
}

struct MainnetMarkets {
    private(set) var markets: [String: Market] = [:]
    private var fetchedAt: Date?

    var isStale: Bool { fetchedAt.map { Date.now.timeIntervalSince($0) > 30 } ?? true }

    var marks: [String: Double] {
        markets.reduce(into: [:]) { result, entry in
            result[entry.key] = Double(entry.value.state.markRaw) / pow(10, Double(entry.value.config.priceDecimals))
        }
    }

    func market(_ symbol: String) -> Market? { markets[symbol.uppercased()] }

    static func fetch() async -> [String: Market]? {
        guard let configuration = try? DeskNetwork.mainnet.perpl(),
              let context = try? await PerplREST(configuration: configuration).context() else { return nil }
        return Dictionary(context.markets.filter(\.config.isOpen).map { ($0.symbol.uppercased(), $0) },
                          uniquingKeysWith: { first, _ in first })
    }

    mutating func update(_ fetched: [String: Market]) {
        markets = fetched
        fetchedAt = .now
    }
}

@MainActor
final class PositionStream {
    var onMove: ((UInt64) -> Void)?
    var onState: ((Bool) -> Void)?

    private var watched: Set<UInt64> = []
    private var runner: Task<Void, Never>?
    /// Held so `stop()` can close it: `URLSessionWebSocketTask.receive()` ignores task
    /// cancellation, so cancelling the runner alone leaves the socket open.
    private var socket: URLSessionWebSocketTask?

    func watch(_ accounts: Set<UInt64>) { watched = accounts }

    private nonisolated static func account(inFrame text: String) async -> UInt64? {
        await Task.detached(priority: .utility) { PositionEvents.account(inFrame: text) }.value
    }

    func start(url: URL, exchange: String) {
        runner?.cancel()
        runner = Task { [weak self] in
            var delay: Duration = .seconds(1)
            while !Task.isCancelled {
                let task = URLSession.shared.webSocketTask(with: url)
                self?.socket = task
                task.resume()
                do {
                    try await task.send(.string(PositionEvents.subscription(exchange: exchange)))
                    delay = .seconds(1)
                    while !Task.isCancelled {
                        let message = try await task.receive()
                        guard case .string(let text) = message else { continue }
                        if text.contains("\"id\":1"), text.contains("result") { self?.onState?(true); continue }
                        guard let account = await Self.account(inFrame: text),
                              let self, self.watched.contains(account) else { continue }
                        self.onMove?(account)
                    }
                } catch {
                    self?.onState?(false)
                }
                task.cancel(with: .goingAway, reason: nil)
                try? await Task.sleep(for: delay)
                delay = min(delay * 2, .seconds(30))
            }
        }
    }

    func stop() {
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
        runner?.cancel()
        runner = nil
        onState?(false)
    }
}
