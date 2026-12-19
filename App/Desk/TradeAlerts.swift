import Foundation
import Observation
import Security
import UIKit
import UserNotifications

struct TradeAlert: Identifiable, Hashable, Sendable {
    enum Event: String, Sendable { case opened, flipped, added, reduced, closed }

    let event: Event
    let trader: String
    let market: String
    let side: String
    let leverage: Double?
    let entry: String
    let value: String
    var previousValue: String? = nil
    let observedAt: Date

    var id: String { "\(trader)-\(market)-\(event.rawValue)-\(observedAt.timeIntervalSince1970)" }
    var isLong: Bool { side == "long" }
    var canCopy: Bool { event == .opened || event == .flipped || event == .added }

    init?(userInfo: [AnyHashable: Any]) {
        guard let desk = userInfo["desk"] as? [String: Any], desk["type"] as? String == "trade",
              let event = (desk["event"] as? String).flatMap(Event.init(rawValue:)),
              let trader = desk["trader"] as? String, !trader.isEmpty,
              let market = desk["market"] as? String, !market.isEmpty,
              let side = desk["side"] as? String, side == "long" || side == "short" else { return nil }
        self.init(event: event, trader: trader, market: market, side: side,
                  leverage: Self.number(desk["leverage"]).flatMap { $0 > 0 && $0 < 10_000 ? $0 : nil },
                  entry: Self.text(desk["entry"]) ?? "", value: Self.text(desk["value"]) ?? "",
                  previousValue: Self.text(desk["previousValue"]),
                  observedAt: Self.number(desk["observedAt"]).map { Date(timeIntervalSince1970: $0 / 1000) } ?? .now)
    }

    init(event: Event, trader: String, market: String, side: String, leverage: Double?,
         entry: String, value: String, previousValue: String? = nil, observedAt: Date) {
        self.event = event
        self.trader = trader
        self.market = market
        self.side = side
        self.leverage = leverage
        self.entry = entry
        self.value = value
        self.previousValue = previousValue
        self.observedAt = observedAt
    }

    private static func number(_ raw: Any?) -> Double? {
        if let number = raw as? NSNumber { return number.doubleValue }
        return (raw as? String).flatMap(Double.init)
    }

    private static func text(_ raw: Any?) -> String? {
        if let text = raw as? String { return text }
        return (raw as? NSNumber)?.stringValue
    }
}

@MainActor
@Observable
final class TradeAlerts {
    enum Permission: Equatable { case undetermined, allowed, denied }

    static let shared = TradeAlerts()

    private(set) var alerted: [String]
    private(set) var permission: Permission = .undetermined
    var problem: String?
    var opened: TradeAlert?
    var openedToCopy = false
    var openedTrader: String?
    var opensProfile = false

    private var deviceToken: String?

    struct PushRegistration: Sendable { let token: String; let environment: String }

    /// This iPhone's APNs token and its environment, for Auto-Copy on Desk's server to notify.
    var pushRegistration: PushRegistration? {
        guard let deviceToken else { return nil }
        #if DEBUG
        return PushRegistration(token: deviceToken, environment: "sandbox")
        #else
        return PushRegistration(token: deviceToken, environment: "production")
        #endif
    }

    private var confirmOnSync = false
    private var syncTask: Task<Void, Never>?
    @ObservationIgnored private var needsSync = UserDefaults.standard.bool(forKey: "desk.alerts.needsSync") {
        didSet { if needsSync != oldValue { UserDefaults.standard.set(needsSync, forKey: Self.dirtyKey) } }
    }
    private var registrationRetry: Task<Void, Never>?

    private static let storageKey = "desk.alertedTraders"
    private static let pricesKey = "desk.alerts.prices"
    private static let targetsKey = "desk.alerts.targets"
    private(set) var targets: [PriceTarget] = {
        guard let data = UserDefaults.standard.data(forKey: "desk.alerts.targets") else { return [] }
        return (try? JSONDecoder().decode([PriceTarget].self, from: data)) ?? []
    }()
    private(set) var priceAlerts = UserDefaults.standard.bool(forKey: "desk.alerts.prices")
    private static let holdingsKey = "desk.alerts.holdings"
    /// Tokens the person holds and asked to hear about: each new 5, 10 or 20% step from the price paid.
    private(set) var holdingAlerts: [HoldingAlert] = {
        guard let data = UserDefaults.standard.data(forKey: "desk.alerts.holdings") else { return [] }
        return (try? JSONDecoder().decode([HoldingAlert].self, from: data)) ?? []
    }()
    private static let depositsKey = "desk.alerts.deposits"
    private(set) var depositAlerts = UserDefaults.standard.object(forKey: "desk.alerts.deposits") as? Bool ?? true
    private static let perpsKey = "desk.alerts.perps"
    /// Moves on the perps this person holds on Jupiter or Phoenix, read by the server from their Solana address.
    private(set) var perpAlerts = UserDefaults.standard.object(forKey: "desk.alerts.perps") as? Bool ?? true
    private static let feedKey = "desk.alerts.feed"
    /// Now and then, a real trade from the feed: at most two a day, never at night.
    private(set) var feedAlerts = UserDefaults.standard.object(forKey: "desk.alerts.feed") as? Bool ?? true
    private static let sentSolanaKey = "desk.alerts.sentSolana"
    private static let sentZoneKey = "desk.alerts.sentZone"
    /// The Solana address this person's perps and bets live at, once Desk has learned it.
    var solanaOwner: String? { me.flatMap { UserDefaults.standard.string(forKey: "desk.predictions.owner." + $0) } }
    private static let dirtyKey = "desk.alerts.needsSync"
    private static let mutedMigratedKey = "desk.alerts.mutedMigrated"
    private static let sentMeKey = "desk.alerts.sentMe"
    private static let nicknameKey = "desk.traderNicknames"
    private static let primerKey = "desk.alertsPrimerShown"
    private static let endpoint = URL(string: "https://web-lovat-nine-49.vercel.app/api/alerts")!
    private static let tokenKey = "desk.alertsDeviceToken"
    private static let mutedKey = "desk.alerts.muted"
    private static let meKey = "desk.alerts.me"
    private(set) var muted: [String] = UserDefaults.standard.stringArray(forKey: "desk.alerts.muted") ?? []
    private(set) var me: String? = UserDefaults.standard.string(forKey: "desk.alerts.me")
    var sendsDeposits: Bool { me != nil && depositAlerts && permission == .allowed }

    nonisolated static let copyAction = "desk.copy"
    nonisolated static let viewAction = "desk.view"
    nonisolated static let muteAction = "desk.mute"
    nonisolated static let buySameAction = "desk.buySame"

    private init() {
        alerted = UserDefaults.standard.stringArray(forKey: Self.storageKey) ?? []
        // Cached so a Mute pressed from the lock screen can reach the server before iOS
        // hands a background launch a fresh token.
        deviceToken = UserDefaults.standard.string(forKey: Self.tokenKey)
    }

    static func registerCategories() {
        let copy = UNNotificationAction(
            identifier: copyAction, title: "Copy Trade", options: [.foreground, .authenticationRequired],
            icon: UNNotificationActionIcon(systemImageName: "doc.on.doc"))
        let view = UNNotificationAction(
            identifier: viewAction, title: "View Trader", options: [.foreground],
            icon: UNNotificationActionIcon(systemImageName: "person.crop.circle"))
        let mute = UNNotificationAction(
            identifier: muteAction, title: "Mute This Trader", options: [.destructive, .authenticationRequired],
            icon: UNNotificationActionIcon(systemImageName: "bell.slash"))
        // A followed wallet's buy: the same token, from the notification, behind Face ID.
        let buySame = UNNotificationAction(
            identifier: buySameAction, title: "Buy the Same", options: [.foreground, .authenticationRequired],
            icon: UNNotificationActionIcon(systemImageName: "cart.badge.plus"))
        UNUserNotificationCenter.current().setNotificationCategories([
            UNNotificationCategory(identifier: "desk.trade", actions: [copy, view, mute], intentIdentifiers: []),
            UNNotificationCategory(identifier: "desk.wallet.buy", actions: [buySame], intentIdentifiers: []),
            UNNotificationCategory(identifier: "desk.trade.closed", actions: [view, mute], intentIdentifiers: []),
            UNNotificationCategory(identifier: "desk.receipt", actions: [], intentIdentifiers: []),
        ])
    }

    var hasSeenPrimer: Bool {
        get { UserDefaults.standard.bool(forKey: Self.primerKey) }
        set { UserDefaults.standard.set(newValue, forKey: Self.primerKey) }
    }

    func isOn(for address: String) -> Bool {
        alerted.contains { $0.caseInsensitiveCompare(address) == .orderedSame }
    }

    func isMuted(_ address: String) -> Bool {
        muted.contains { $0.caseInsensitiveCompare(address) == .orderedSame }
    }

    private func setMuted(_ address: String, _ on: Bool) {
        guard isMuted(address) != on else { return }
        if on { muted.append(address) } else { muted.removeAll { $0.caseInsensitiveCompare(address) == .orderedSame } }
        UserDefaults.standard.set(muted, forKey: Self.mutedKey)
    }

    func signedIn(as address: String) {
        let key = address.lowercased()
        guard key != me else { return }
        me = key
        UserDefaults.standard.set(key, forKey: Self.meKey)
        confirmOnSync = true
        Task {
            await refreshPermission()
            if permission == .allowed { UIApplication.shared.registerForRemoteNotifications() }
            scheduleSync()
        }
    }

    func askForDeposits() async {
        guard me != nil, depositAlerts else { return }
        let center = UNUserNotificationCenter.current()
        if await center.notificationSettings().authorizationStatus == .notDetermined {
            _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
        }
        await refreshPermission()
        guard permission == .allowed else { return }
        alertFollowed()
        UIApplication.shared.registerForRemoteNotifications()
        scheduleSync()
    }

    private func alertFollowed() {
        let followed = UserDefaults.standard.stringArray(forKey: TraderDirectory.storageKey) ?? []
        var missing: [String] = []
        for address in followed + TrackedWallets.shared.list.map(\.address)
        where TrackedWallets.isEVM(address) && !isOn(for: address) && !isMuted(address)
            && !missing.contains(where: { $0.caseInsensitiveCompare(address) == .orderedSame }) {
            missing.append(address)
        }
        guard !missing.isEmpty else { return }
        alerted.append(contentsOf: missing)
        persist()
        needsSync = true
    }

    func refreshPermission() async {
        let status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        permission = switch status {
        case .notDetermined: .undetermined
        case .denied: .denied
        default: .allowed
        }
        // The server keeps the deposit address only while this phone can show the push.
        if sendsDeposits != UserDefaults.standard.bool(forKey: Self.sentMeKey), deviceToken != nil { scheduleSync() }
    }

    func resume() async {
        // Before 1 Oct a missing setting meant on, so the server may still push prices to this
        // install. Say off once, explicitly, so it stops.
        if UserDefaults.standard.object(forKey: Self.pricesKey) == nil {
            UserDefaults.standard.set(false, forKey: Self.pricesKey)
            if deviceToken != nil || lastSyncedAt != nil { scheduleSync() }
        }
        if !UserDefaults.standard.bool(forKey: Self.mutedMigratedKey) {
            // Before the muted list, a followed trader with no alerts had its bell turned off.
            let followed = UserDefaults.standard.stringArray(forKey: TraderDirectory.storageKey) ?? []
            for trader in followed where !isOn(for: trader) { setMuted(trader, true) }
            UserDefaults.standard.set(true, forKey: Self.mutedMigratedKey)
        }
        await refreshPermission()
        if permission == .allowed { alertFollowed() }
        let wantsAlerts = !alerted.isEmpty || priceAlerts || !TrackedWallets.shared.list.isEmpty || !targets.isEmpty || !holdingAlerts.isEmpty
            || (me != nil && (depositAlerts || perpAlerts || feedAlerts))
        let moved = UserDefaults.standard.string(forKey: Self.sentZoneKey) != TimeZone.current.identifier
            || UserDefaults.standard.string(forKey: Self.sentSolanaKey) != solanaOwner
        if needsSync || (moved && lastSyncedAt != nil), deviceToken != nil { scheduleSync() }
        guard (permission == .allowed && wantsAlerts) || !copying.isEmpty else { return }
        UIApplication.shared.registerForRemoteNotifications()
    }

    @discardableResult
    func setPriceAlerts(_ on: Bool) async -> Bool {
        if on {
            let center = UNUserNotificationCenter.current()
            if await center.notificationSettings().authorizationStatus == .notDetermined {
                _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
            }
            await refreshPermission()
            guard permission == .allowed else { return false }
        }
        priceAlerts = on
        UserDefaults.standard.set(on, forKey: Self.pricesKey)
        if on { UIApplication.shared.registerForRemoteNotifications() }
        scheduleSync()
        return true
    }

    @discardableResult
    func setDepositAlerts(_ on: Bool) async -> Bool {
        if on {
            let center = UNUserNotificationCenter.current()
            if await center.notificationSettings().authorizationStatus == .notDetermined {
                _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
            }
            await refreshPermission()
            guard permission == .allowed else { return false }
        }
        depositAlerts = on
        UserDefaults.standard.set(on, forKey: Self.depositsKey)
        if on { UIApplication.shared.registerForRemoteNotifications() }
        scheduleSync()
        return true
    }

    @discardableResult
    func setPerpAlerts(_ on: Bool) async -> Bool {
        guard await allowIfTurningOn(on) else { return false }
        perpAlerts = on
        UserDefaults.standard.set(on, forKey: Self.perpsKey)
        if on { UIApplication.shared.registerForRemoteNotifications() }
        scheduleSync()
        return true
    }

    @discardableResult
    func setFeedAlerts(_ on: Bool) async -> Bool {
        guard await allowIfTurningOn(on) else { return false }
        feedAlerts = on
        UserDefaults.standard.set(on, forKey: Self.feedKey)
        if on { UIApplication.shared.registerForRemoteNotifications() }
        scheduleSync()
        return true
    }

    private func allowIfTurningOn(_ on: Bool) async -> Bool {
        guard on else { return true }
        let center = UNUserNotificationCenter.current()
        if await center.notificationSettings().authorizationStatus == .notDetermined {
            _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
        }
        await refreshPermission()
        return permission == .allowed
    }

    /// The Solana address was just learned or changed: the server reads perps from it.
    func solanaOwnerChanged() {
        guard UserDefaults.standard.string(forKey: Self.sentSolanaKey) != solanaOwner else { return }
        if deviceToken != nil { scheduleSync() }
        else if permission == .allowed, perpAlerts { UIApplication.shared.registerForRemoteNotifications() }
    }

    func targets(for market: String) -> [PriceTarget] {
        targets.filter { $0.market == market.uppercased() }
    }

    @discardableResult
    func addTarget(market: String, price: Double, mark: Double) async -> Bool {
        guard price > 0, price != mark else { return false }
        let center = UNUserNotificationCenter.current()
        if await center.notificationSettings().authorizationStatus == .notDetermined {
            _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
        }
        await refreshPermission()
        guard permission == .allowed else { return false }
        let target = PriceTarget(market: market.uppercased(), price: price, direction: price > mark ? .above : .below)
        guard !targets.contains(target) else { return true }
        targets.append(target)
        if targets.count > 20 { targets.removeFirst(targets.count - 20) }
        persistTargets()
        UIApplication.shared.registerForRemoteNotifications()
        scheduleSync()
        return true
    }

    // MARK: Holding alerts

    func holdingAlert(chainIndex: String, contract: String) -> HoldingAlert? {
        holdingAlerts.first { $0.chainIndex == chainIndex && $0.contract.lowercased() == contract.lowercased() }
    }

    /// Turns alerts on for a token just bought or held, asking for permission the first time.
    @discardableResult
    func setHoldingAlert(_ alert: HoldingAlert) async -> Bool {
        let center = UNUserNotificationCenter.current()
        if await center.notificationSettings().authorizationStatus == .notDetermined {
            _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
        }
        await refreshPermission()
        guard permission == .allowed else { return false }
        holdingAlerts.removeAll { $0.chainIndex == alert.chainIndex && $0.contract.lowercased() == alert.contract.lowercased() }
        holdingAlerts.append(alert)
        if holdingAlerts.count > 30 { holdingAlerts.removeFirst(holdingAlerts.count - 30) }
        persistHoldingAlerts()
        UIApplication.shared.registerForRemoteNotifications()
        scheduleSync()
        return true
    }

    func removeHoldingAlert(chainIndex: String, contract: String) {
        holdingAlerts.removeAll { $0.chainIndex == chainIndex && $0.contract.lowercased() == contract.lowercased() }
        persistHoldingAlerts()
        scheduleSync()
    }

    private func persistHoldingAlerts() {
        UserDefaults.standard.set(try? JSONEncoder().encode(holdingAlerts), forKey: Self.holdingsKey)
    }

    func removeTarget(_ target: PriceTarget) {
        targets.removeAll { $0 == target }
        persistTargets()
        scheduleSync()
    }

    func targetFired(market: String, level: Double) {
        targets.removeAll { $0.market == market.uppercased() && $0.price == level }
        persistTargets()
    }

    private func persistTargets() {
        UserDefaults.standard.set(try? JSONEncoder().encode(targets), forKey: Self.targetsKey)
    }

    @discardableResult
    func turnOn(for address: String) async -> Bool {
        setMuted(address, false)
        let center = UNUserNotificationCenter.current()
        if await center.notificationSettings().authorizationStatus == .notDetermined {
            _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
        }
        await refreshPermission()
        guard permission == .allowed else { return false }
        guard !isOn(for: address) else { return true }
        confirmOnSync = confirmOnSync || alerted.isEmpty
        alerted.append(address)
        persist()
        UIApplication.shared.registerForRemoteNotifications()
        if deviceToken != nil { scheduleSync() }
        return true
    }

    func turnOff(for address: String, muting: Bool = false) {
        setMuted(address, muting)
        guard isOn(for: address) else { return }
        alerted.removeAll { $0.caseInsensitiveCompare(address) == .orderedSame }
        persist()
        scheduleSync()
    }

    func mute(_ address: String) async {
        setMuted(address, true)
        guard isOn(for: address) else { return }
        alerted.removeAll { $0.caseInsensitiveCompare(address) == .orderedSame }
        persist()
        // A cold launch from the push hasn't read the permission yet; without it the sync drops `me`.
        await refreshPermission()
        syncTask?.cancel()
        await sync()
    }

    func signOut() async {
        let hadSubscription = !alerted.isEmpty || !copying.isEmpty || priceAlerts || !TrackedWallets.shared.list.isEmpty || !targets.isEmpty || !holdingAlerts.isEmpty
            || deviceToken != nil || lastSyncedAt != nil || me != nil
        alerted = []
        muted = []
        me = nil
        copying = []
        targets = []
        persistTargets()
        AutoCopyAway.isOn = false
        persist()
        syncTask?.cancel()
        needsSync = false
        if hadSubscription, let install = InstallSecret.value() {
            var request = URLRequest(url: Self.endpoint)
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try? JSONSerialization.data(
                withJSONObject: ["action": "unsubscribe", "install": install])
            _ = try? await URLSession.shared.data(for: request)
        }
        confirmOnSync = false
        problem = nil
        opened = nil
        openedToCopy = false
        openedTrader = nil
        opensProfile = false
        for key in [Self.storageKey, Self.nicknameKey, Self.tokenKey, Self.primerKey, Self.copyingKey, Self.mutedKey, Self.meKey, Self.sentMeKey,
                    Self.sentSolanaKey, Self.sentZoneKey] {
            UserDefaults.standard.removeObject(forKey: key)
        }
        deviceToken = nil
    }

    func didRegister(deviceToken data: Data) {
        registrationRetry?.cancel()
        let token = data.map { String(format: "%02x", $0) }.joined()
        let current = token == deviceToken && !needsSync
            && lastSyncedAt.map { Date.now.timeIntervalSince($0) < 12 * 3600 } == true
        deviceToken = token
        UserDefaults.standard.set(token, forKey: Self.tokenKey)
        if !current { scheduleSync() }
    }

    func didFailToRegister() {
        needsSync = true
        registrationRetry?.cancel()
        registrationRetry = Task { [weak self] in
            try? await Task.sleep(for: .seconds(30))
            guard !Task.isCancelled, self != nil else { return }
            UIApplication.shared.registerForRemoteNotifications()
        }
    }

    func namesChanged() { if !alerted.isEmpty { scheduleSync() } }

    static var watchlistSymbols: [String] {
        let ids = UserDefaults.standard.string(forKey: "desk.watchlist")?.split(separator: ",").map(String.init) ?? []
        let symbols = UserDefaults.standard.dictionary(forKey: "desk.marketSymbols") as? [String: String] ?? [:]
        return ids.compactMap { symbols[$0] }.sorted()
    }

    func watchlistChanged() { if priceAlerts { scheduleSync() } }

    private static let lastSyncKey = "desk.alerts.lastSync"
    private(set) var lastSyncedAt: Date? = UserDefaults.standard.object(forKey: "desk.alerts.lastSync") as? Date

    private static let copyingKey = "desk.alerts.copying"
    private(set) var copying: [String] = UserDefaults.standard.stringArray(forKey: "desk.alerts.copying") ?? []

    func setCopying(_ addresses: [String]) {
        guard addresses != copying else { return }
        copying = addresses
        UserDefaults.standard.set(addresses, forKey: Self.copyingKey)
        if deviceToken == nil, !addresses.isEmpty { UIApplication.shared.registerForRemoteNotifications() }
        scheduleSync()
    }

    func trackingChanged() {
        Task {
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("-track-demo") { scheduleSync(); return }
            #endif
            if !TrackedWallets.shared.list.isEmpty {
                let center = UNUserNotificationCenter.current()
                if await center.notificationSettings().authorizationStatus == .notDetermined {
                    _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
                }
                await refreshPermission()
                if permission == .allowed {
                    // APNs tokens can rotate; ask iOS for the current one even if an
                    // older token was cached for a background mute operation.
                    UIApplication.shared.registerForRemoteNotifications()
                }
            }
            scheduleSync()
        }
    }

    private func persist() {
        UserDefaults.standard.set(alerted, forKey: Self.storageKey)
    }

    private func scheduleSync() {
        needsSync = true
        syncTask?.cancel()
        syncTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(400))
            guard !Task.isCancelled else { return }
            await self?.sync()
        }
    }

    private func sync() async {
        needsSync = true
        guard let deviceToken, let install = InstallSecret.value() else { return }
        let nicknames = UserDefaults.standard.dictionary(forKey: Self.nicknameKey) as? [String: String] ?? [:]
        let traders = alerted.map { $0.lowercased() }
        var names: [String: String] = [:]
        for trader in traders {
            let name = nicknames[trader].flatMap { $0.isEmpty ? nil : $0 } ?? TrackedWallets.shared.wallet(for: trader)?.name
            if let name, !name.isEmpty { names[trader] = name }
        }
        let confirm = confirmOnSync
        let sentTargets = targets
        let sentMe = sendsDeposits ? me : nil
        let solana = solanaOwner
        let zone = TimeZone.current.identifier
        #if DEBUG
        let environment = "sandbox"
        #else
        let environment = "production"
        #endif
        var body: [String: Any] = [
            "install": install,
            "token": deviceToken,
            "environment": environment,
            "traders": traders,
            "names": names,
            "copying": copying,
            "wallets": TrackedWallets.shared.payload,
            "prices": priceAlerts,
            "priceMarkets": Self.watchlistSymbols,
            "targets": sentTargets.map { ["market": $0.market, "price": $0.price, "direction": $0.direction.rawValue] as [String: Any] },
            "holdings": holdingAlerts.map { ["chainIndex": $0.chainIndex, "contract": $0.contract, "symbol": $0.symbol, "anchor": $0.anchor, "step": $0.step, "up": $0.up, "down": $0.down] as [String: Any] },
            "confirm": confirm,
            "moves": 2,
            "perpAlerts": perpAlerts && permission == .allowed,
            "feedAlerts": feedAlerts && permission == .allowed,
            "tz": zone,
        ]
        if let sentMe { body["me"] = ["address": sentMe, "networks": ["mainnet", "testnet"]] }
        if let me { body["account"] = me }
        if let solana { body["solana"] = solana }
        var request = URLRequest(url: Self.endpoint)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        var answer: (Data, URLResponse)?
        for attempt in 0..<4 {
            if attempt > 0 { try? await Task.sleep(for: .seconds(attempt * 3)) }
            guard !Task.isCancelled else { return }
            answer = try? await URLSession.shared.data(for: request)
            // 429 means a first registration is still confirming; it settles within seconds.
            if let (_, response) = answer, (response as? HTTPURLResponse)?.statusCode == 429, attempt < 3 { continue }
            if answer != nil { break }
        }
        guard let (data, response) = answer else { return }
        guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            if let reason = (try? JSONDecoder().decode(ServerError.self, from: data))?.error { problem = reason }
            return
        }
        if confirm { confirmOnSync = false }
        let kept = (try? JSONDecoder().decode(SyncAnswer.self, from: data))?.targets ?? []
        let fired = sentTargets.filter { !kept.contains($0) }
        if !fired.isEmpty { targets.removeAll { fired.contains($0) }; persistTargets() }
        needsSync = false
        problem = nil
        UserDefaults.standard.set(sentMe != nil, forKey: Self.sentMeKey)
        UserDefaults.standard.set(solana, forKey: Self.sentSolanaKey)
        UserDefaults.standard.set(zone, forKey: Self.sentZoneKey)
        lastSyncedAt = .now
        UserDefaults.standard.set(lastSyncedAt, forKey: Self.lastSyncKey)
    }

    private struct ServerError: Decodable { let error: String }
    private struct SyncAnswer: Decodable { let targets: [PriceTarget]? }
}

struct PriceTarget: Codable, Hashable, Identifiable {
    enum Side: String, Codable { case above, below }
    var market: String
    var price: Double
    var direction: Side
    var id: String { "\(market)-\(price)-\(direction.rawValue)" }
}

/// Proves to Desk's server that a subscription belongs to this install. Random, kept in the
/// keychain on this device only, and never derived from the wallet or the device token.
enum InstallSecret {
    private static let service = "com.opia.desk.alerts-install"

    static func value() -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: CFTypeRef?
        if SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
           let data = result as? Data, let text = String(data: data, encoding: .utf8), text.count == 64 {
            return text
        }
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { return nil }
        let text = bytes.map { String(format: "%02x", $0) }.joined()
        let item: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecValueData as String: Data(text.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        return SecItemAdd(item as CFDictionary, nil) == errSecSuccess ? text : nil
    }
}

final class DeskAppDelegate: NSObject, UIApplicationDelegate, @preconcurrency UNUserNotificationCenterDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        TradeAlerts.registerCategories()
        Task { await TradeAlerts.shared.resume() }
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-ask-notifications") {
            Task { _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) }
        }
        Self.debugTap()
        #endif
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        TradeAlerts.shared.didRegister(deviceToken: deviceToken)
    }

    func application(_ application: UIApplication, supportedInterfaceOrientationsFor window: UIWindow?) -> UIInterfaceOrientationMask {
        OrientationLock.mask
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {
        TradeAlerts.shared.didFailToRegister()
    }

    func application(
        _ application: UIApplication, didReceiveRemoteNotification userInfo: [AnyHashable: Any]
    ) async -> UIBackgroundFetchResult {
        guard let desk = userInfo["desk"] as? [String: Any], desk["type"] as? String == "wake",
              let trader = desk["trader"] as? String else { return .noData }
        // The push is a hint, not an instruction: the loop runs only for a trader this phone
        // still copies, and only while away copying is on.
        guard await MainActor.run(body: { AutoCopyAway.isOn && CopyTrader.current?.isCopying(trader) == true }) else { return .noData }
        let copier = await MainActor.run { CopyTrader.current }
        return await copier?.wake() == true ? .newData : .noData
    }

    // Both delegate methods stay on the main actor: UIKit's completion handler, which Swift
    // calls when they return, updates the app snapshot and asserts it is on the main thread.
    // Marked nonisolated, they returned on a background thread and the app aborted on every tap.
    func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        await Self.noteFiredTarget(notification.request.content.userInfo)
        return [.banner, .list, .sound]
    }

    private static func noteFiredTarget(_ userInfo: [AnyHashable: Any]) async {
        guard let desk = userInfo["desk"] as? [String: Any], desk["type"] as? String == "price",
              desk["kind"] as? String == "target", let market = desk["market"] as? String,
              let level = (desk["level"] as? NSNumber)?.doubleValue else { return }
        await MainActor.run { TradeAlerts.shared.targetFired(market: market, level: level) }
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse
    ) async {
        await Self.handleTap(userInfo: response.notification.request.content.userInfo, action: response.actionIdentifier)
    }

    #if DEBUG
    /// `-tap-notification trade|summary|wallet|wallet-buy|price|holding|perp|perp-phoenix|feed` runs the tap handler at launch
    /// with the payload the server sends for that alert, the way a cold-start tap would;
    /// `wallet-buy` presses the notification's Buy the Same.
    static func debugTap() {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "-tap-notification"), index + 1 < arguments.count else { return }
        let payloads: [String: [String: Any]] = [
            "trade": ["type": "trade", "event": "opened", "trader": "0x03508bb71268bba25ecacc8f620e01866650532c", "market": "BTC", "side": "long", "leverage": 5, "entry": "82100", "value": "500", "observedAt": 1791504000000],
            "summary": ["type": "trade", "event": "summary", "trader": "0x95D2602d30DA1179fd13274839e60345857ca648"],
            "wallet": ["type": "wallet", "wallet": "0xd8da6bf26964af9d7eed9e03e53415d37aa96045", "token": "0x527d86b0820a72f7dfb937fe1da0c649019b7777", "symbol": "GOCHI", "chainIndex": "143"],
            "wallet-buy": ["type": "wallet", "event": "buy", "wallet": "0xd8da6bf26964af9d7eed9e03e53415d37aa96045", "token": "0x527d86b0820a72f7dfb937fe1da0c649019b7777", "symbol": "GOCHI", "chainIndex": "143"],
            "price": ["type": "price", "kind": "target", "market": "BTC", "level": 82000.0, "direction": "up", "mark": 82010.5],
            "holding": ["type": "holding", "chainIndex": "143", "token": "0x3bd359c1119da7da1d913d1c4d2b7c461115433a", "symbol": "MON", "direction": "down", "percent": -7.0, "price": 0.0186],
            "perp": ["type": "perp", "event": "step", "venue": "jupiter", "market": "SOL", "side": "long", "entry": 140.2, "mark": 143.6],
            "perp-phoenix": ["type": "perp", "event": "warning", "venue": "phoenix", "market": "ETH", "side": "short", "entry": 3000, "mark": 3540],
            "feed": ["type": "feed", "post": "kol:debug", "owner": "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", "kind": "buy", "symbol": "SOL"],
        ]
        guard let desk = payloads[arguments[index + 1]], let data = try? JSONSerialization.data(withJSONObject: desk) else { return }
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(2))
            // Re-read from JSON inside the task: a `[String: Any]` cannot cross into it.
            guard let desk = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return }
            let pressed = arguments[index + 1] == "wallet-buy" ? TradeAlerts.buySameAction : UNNotificationDefaultActionIdentifier
            await handleTap(userInfo: ["desk": desk], action: pressed)
            // The follow guards stop here on a phone that follows nobody; the screens a real tap
            // reaches are opened anyway, so they get exercised too.
            switch desk["type"] as? String {
            case "wallet": TokenOpenRequest.shared.open(.init(chainIndex: "143", contract: desk["token"] as? String ?? "", symbol: desk["symbol"] as? String, opensBuy: pressed == TradeAlerts.buySameAction))
            case "holding": TokenOpenRequest.shared.open(.init(chainIndex: desk["chainIndex"] as? String ?? "143", contract: desk["token"] as? String ?? "", symbol: desk["symbol"] as? String, opensBuy: false))
            case "trade" where desk["event"] as? String == "summary": TradeAlerts.shared.openedTrader = desk["trader"] as? String
            case "trade": TradeAlerts.shared.opened = TradeAlert(userInfo: ["desk": desk])
            default: break
            }
        }
    }
    #endif

    /// What a tap on a notification does, by the payload's type: opens the market, the token,
    /// the profile, the trader or the trade itself.
    static func handleTap(userInfo: [AnyHashable: Any], action: String) async {
        await Self.noteFiredTarget(userInfo)
        if let desk = userInfo["desk"] as? [String: Any], desk["type"] as? String == "dm", let from = desk["from"] as? String {
            await MainActor.run { MessagesOpenRequest.shared.peer = from }
            return
        }
        if let desk = userInfo["desk"] as? [String: Any], desk["type"] as? String == "holding", let token = desk["token"] as? String {
            TokenOpenRequest.shared.open(.init(chainIndex: desk["chainIndex"] as? String ?? "143", contract: token, symbol: desk["symbol"] as? String, opensBuy: false))
            return
        }
        if let desk = userInfo["desk"] as? [String: Any], desk["type"] as? String == "price",
           let market = desk["market"] as? String {
            await MainActor.run { MarketOpenRequest.shared.open(market) }
            return
        }
        if let desk = userInfo["desk"] as? [String: Any], desk["type"] as? String == "perp",
           let market = desk["market"] as? String, let venue = desk["venue"] as? String, ["jupiter", "phoenix"].contains(venue) {
            await MainActor.run { MarketOpenRequest.shared.open(market, venue: venue) }
            return
        }
        if let desk = userInfo["desk"] as? [String: Any], desk["type"] as? String == "feed",
           let owner = desk["owner"] as? String, !owner.isEmpty {
            await MainActor.run { FeedOpenRequest.shared.open(owner: owner) }
            return
        }
        if let desk = userInfo["desk"] as? [String: Any], desk["type"] as? String == "wallet",
           let token = desk["token"] as? String {
            let wallet = desk["wallet"] as? String ?? ""
            let chainIndex = desk["chainIndex"] as? String ?? "143"
            guard await TrackedWallets.shared.isTracking(wallet) else { return }
            let symbol = desk["symbol"] as? String
            let buys = action == TradeAlerts.buySameAction
            await MainActor.run { TokenOpenRequest.shared.open(.init(chainIndex: chainIndex, contract: token, symbol: symbol, opensBuy: buys)) }
            return
        }
        if let desk = userInfo["desk"] as? [String: Any], desk["type"] as? String == "receipt" {
            await MainActor.run {
                guard TradeAlerts.shared.me != nil else { return }
                TradeAlerts.shared.opensProfile = true
            }
            return
        }
        if let desk = userInfo["desk"] as? [String: Any], desk["type"] as? String == "trade",
           desk["event"] as? String == "summary" {
            guard let trader = desk["trader"] as? String, !trader.isEmpty,
                  await TradeAlerts.shared.isOn(for: trader) else { return }
            if action == TradeAlerts.muteAction {
                await TradeAlerts.shared.mute(trader)
            } else {
                await MainActor.run { TradeAlerts.shared.openedTrader = trader }
            }
            return
        }
        guard let alert = TradeAlert(userInfo: userInfo) else { return }
        // A trader this phone does not follow came from no subscription it made; showing it
        // would put a stranger's position beside a Copy button.
        guard await TradeAlerts.shared.isOn(for: alert.trader) else { return }
        if action == TradeAlerts.muteAction {
            await TradeAlerts.shared.mute(alert.trader)
            return
        }
        await MainActor.run {
            TradeAlerts.shared.openedToCopy = action == TradeAlerts.copyAction && alert.canCopy
            TradeAlerts.shared.opened = alert
        }
    }
}

/// A token someone holds and wants to hear about: every `step` (5, 10 or 20%) from `anchor`,
/// the price when they bought or turned this on, upward and/or downward.
struct HoldingAlert: Codable, Hashable, Sendable {
    let chainIndex: String
    let contract: String
    let symbol: String
    let anchor: Double
    var step: Double
    var up: Bool
    var down: Bool

    var stepPercent: Int { Int((step * 100).rounded()) }
    var directions: String { up && down ? "up or down" : up ? "up" : "down" }
}
