import DeskChain
import DeskMoney
import DeskPerpl
import DeskUI
import SwiftUI
import UIKit

struct HomeScreen: View {
    private enum Book: String, CaseIterable { case open = "Open", closed = "Closed" }
    private enum Chevron { case up, down }
    private enum Filter: String, CaseIterable, Identifiable {
        case all = "All", perps = "Perps", tokens = "Tokens"
        var id: String { rawValue }
    }
    private enum Range: String, CaseIterable, Identifiable {
        case day = "24h", week = "7d", month = "30d", all = "All"
        var id: String { rawValue }
        var seconds: TimeInterval? {
            switch self { case .day: 86_400; case .week: 7 * 86_400; case .month: 30 * 86_400; case .all: nil }
        }
        var caption: String { self == .all ? "all time" : rawValue }
    }
    /// P&L is Perpl's record of closed trades plus what is open now, so a deposit never reads as a
    /// gain; Balance is the account's value as this phone sampled it.
    private enum ChartMode: String, CaseIterable, Identifiable {
        case pnl = "P&L", balance = "Balance"
        var id: String { rawValue }
    }

    let model: AppModel
    let market: MarketModel
    let onTrade: () -> Void
    let onFund: () -> Void
    var onSetup: () -> Void = {}
    var onWithdraw: () -> Void = {}
    var onReceive: () -> Void = {}
    var onNetwork: () -> Void = {}
    var onFollowing: () -> Void = {}
    var onActivity: () -> Void = {}
    var onSpot: () -> Void = {}
    var onSwap: () -> Void = {}
    let onAccount: () -> Void
    var isActive: Bool = true

    @AppStorage("desk.hidesBalance") private var hidesBalance = false
    @AppStorage("desk.firstOpened") private var firstOpened: Double = 0
    @State private var spot = SpotHoldingsModel()
    @State private var openToken: TokenOpenRequest.Target?
    /// A Solana perp's market, pushed from its row.
    @State private var openSolanaPerp: String?
    @State private var openPhoenixPerp: String?
    /// Everything this screen presents as a sheet goes through one slot: separate `.sheet`
    /// modifiers on one view leave the next one unable to open until something redraws.
    @State private var overlay: Overlay?
    @State private var claimsTag = false
    @State private var checkedTag = false
    @State private var book: Book = .open
    @State private var filter: Filter = .all
    @AppStorage("desk.portfolio.range") private var range: Range = .month
    @AppStorage("desk.portfolio.mode") private var chartMode: ChartMode = .pnl
    @State private var scrubbed: PortfolioChartPoint?
    @State private var equity: [EquityLog.Point] = []
    @State private var copiedTag = false
    @State private var followLists: FollowListsScreen.Tab?
    @State private var showsPortfolioReplay = false
    @State private var expandedTrade: Int64?

    private var collateralInCurrency: String {
        model.collateral.value.map { DisplayCurrency.shared.format($0) } ?? Unavailable.text
    }

    private var walletInCurrency: String {
        model.walletAUSD.value.map { DisplayCurrency.shared.format($0) } ?? Unavailable.text
    }

    private var total: Money? {
        let tokens = Showcase.spotTrading ? spot.holdings.compactMap(\.value).reduce(0, +) : 0
        return PositionContext.worth(model: model, market: market, tokensUSD: tokens)
    }

    /// Dollars a trade can spend now: the Solana balance, plus anything left on the Monad side.
    private var readyToTrade: Double {
        let monad = (model.collateral.value ?? .zero) + (model.walletAUSD.value ?? .zero)
        return PredictionsAccount.shared.dollars + Double(monad.raw) / 1_000_000
    }

    private var totalInCurrency: String {
        total.map { DisplayCurrency.shared.format($0) } ?? Unavailable.text
    }

    private var totalPrimary: String {
        guard let total, DisplayCurrency.shared.code != "USD" else { return totalInCurrency }
        return total.dollars
    }

    private var totalLocal: String? {
        guard total != nil, DisplayCurrency.shared.code != "USD" else { return nil }
        return "≈ " + totalInCurrency
    }

    /// Money anywhere in the account: Desk offers Withdraw beside Add funds; with none, Receive.
    private var funded: Bool {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-home-unfunded") { return false }
        #endif
        return canWithdraw || (total.map { !$0.isZero } ?? false)
    }

    private var canWithdraw: Bool {
        !(model.collateral.value?.isZero ?? true) || !(model.walletAUSD.value?.isZero ?? true)
    }

    /// Derived here, at the point of display, so every figure in the row descends from the
    /// one mark that was current when it was drawn.
    private var positionContexts: [PositionContext] { PositionContext.all(model: model, market: market) }

    private var totalPositionPnL: Money? { PositionContext.totalPnL(positionContexts) }

    /// The share card is a record, not merely a snapshot of currently open positions.
    /// Keep realised results visible after the position has closed, then add any live P&L.
    private var totalTradingPnL: Money? {
        let realisedRaw = model.closedTrades.compactMap(\.realisedPnLRaw).reduce(Int64(0), +)
        let hasRealised = model.closedTrades.contains { $0.realisedPnLRaw != nil }
        guard hasRealised || totalPositionPnL != nil else { return nil }
        return Money(raw: realisedRaw).map { $0 + (totalPositionPnL ?? .zero) }
    }

    private var ownName: String? {
        model.address.flatMap { IdentityDirectory.shared.name(for: $0.checksummed) }
    }

    private var ownHandle: String? {
        model.address.flatMap { IdentityDirectory.shared.identity(for: $0.checksummed)?.handle }
    }

    private enum Overlay: Identifiable {
        case holding(SpotHolding), position(PerplPosition), editor
        var id: String {
            switch self {
            case .holding(let holding): "holding-\(holding.id)"
            case .position(let position): "position-\(position.hashValue)"
            case .editor: "editor"
            }
        }
    }

    /// Nobody finds the pencil on the avatar: until a tag is claimed, the profile asks for one itself.
    private var needsTag: Bool {
        guard checkedTag, let address = model.address?.checksummed else { return false }
        return IdentityDirectory.shared.identity(for: address)?.tag == nil
    }

    private var followingCount: Int {
        let traders = UserDefaults.standard.stringArray(forKey: TraderDirectory.storageKey) ?? []
        let tracked = Set(traders.map { $0.lowercased() }).union(TrackedWallets.shared.list.map(\.id)).count
        // People followed on Desk who aren't also followed as traders.
        return tracked + max(0, (ownGraph?.following ?? 0) - tracked)
    }

    private var ownGraph: SocialAPI.Graph? { model.address.flatMap { SocialGraph.shared.graph($0.checksummed) } }

    private var sinceText: String {
        guard firstOpened > 0 else { return "" }
        return "Desk since " + Date(timeIntervalSince1970: firstOpened).formatted(.dateTime.month(.abbreviated).year())
    }

    private var cutoff: Date? { range.seconds.map { Date.now.addingTimeInterval(-$0) } }

    /// Cumulative realised P&L at each close, then what is open now. The range starts from the
    /// running total at its cutoff, so the line shows what happened inside it.
    private var pnlSeries: (points: [PortfolioChartPoint], baseline: Double) {
        let trades = model.closedTrades.filter { $0.realisedPnLRaw != nil }.sorted { $0.closedAt < $1.closedAt }
        let open = Double(totalPositionPnL?.raw ?? 0) / 1_000_000
        guard !trades.isEmpty || totalPositionPnL != nil else { return ([], 0) }
        let value = { (trade: ClosedTrade) in Double(trade.realisedPnLRaw ?? 0) / 1_000_000 }
        var running = trades.filter { trade in cutoff.map { trade.closedAt < $0 } ?? false }.map(value).reduce(0, +)
        let start = cutoff ?? trades.first.map { $0.closedAt.addingTimeInterval(-3_600) } ?? Date.now.addingTimeInterval(-3_600)
        var points = [PortfolioChartPoint(id: 0, date: start, value: running)]
        let baseline = running
        for trade in trades where trade.closedAt >= start {
            running += value(trade)
            points.append(PortfolioChartPoint(id: points.count, date: trade.closedAt, value: running))
        }
        points.append(PortfolioChartPoint(id: points.count, date: .now, value: running + open))
        return (points, baseline)
    }

    /// The account's value as sampled on this phone, from the last sample before the range began.
    private var balanceSeries: (points: [PortfolioChartPoint], baseline: Double) {
        let samples = equity.map { (date: $0.at, value: Double($0.raw) / 1_000_000) }
        var points: [PortfolioChartPoint] = []
        if let cutoff {
            if let before = samples.last(where: { $0.date < cutoff }) {
                points.append(PortfolioChartPoint(id: 0, date: cutoff, value: before.value))
            }
            for sample in samples where sample.date >= cutoff {
                points.append(PortfolioChartPoint(id: points.count, date: sample.date, value: sample.value))
            }
        } else {
            points = samples.enumerated().map { PortfolioChartPoint(id: $0.offset, date: $0.element.date, value: $0.element.value) }
        }
        if let total {
            points.append(PortfolioChartPoint(id: points.count, date: .now, value: Double(total.raw) / 1_000_000))
        }
        return (points, points.first?.value ?? 0)
    }

    private var series: (points: [PortfolioChartPoint], baseline: Double) {
        chartMode == .pnl ? pnlSeries : balanceSeries
    }

    private static func money(_ value: Double) -> Money? { Money(raw: Int64((value * 1_000_000).rounded())) }

    var body: some View {
        ZStack {
            homeBackground

            ScrollView(showsIndicators: false) {
                VStack(alignment: .leading, spacing: 0) {
                    topBar
                    identity.padding(.top, 34)
                    if needsTag { tagCard.padding(.top, 18) }
                    hairline.padding(.top, 22)
                    portfolio.padding(.top, 20)
                    cashRow.padding(.top, 22)
                    if !model.hasTradingAccount { setupCard.padding(.top, 16) }
                    ledger.padding(.top, 30)
                    sessionRow.padding(.top, 26)
                }
                .padding(.horizontal, 16)
                .padding(.top, 4)
                .padding(.bottom, 116)
            }
            .refreshable {
                await model.refreshBalances(); await market.refreshNow(); await PredictionsAccount.shared.refresh()
                if Showcase.spotTrading { await spot.refresh() }
            }
        }
        #if DEBUG
        .task {
            let arguments = ProcessInfo.processInfo.arguments
            if arguments.contains("-open-share") || arguments.contains("-open-close") || arguments.contains("-open-position") {
                try? await Task.sleep(for: .seconds(2))
                while model.openPositions.isEmpty || market.market(id: model.openPositions[0].marketID) == nil {
                    try? await Task.sleep(for: .milliseconds(300))
                }
                let held = model.openPositions[0]
                if let listed = market.market(id: held.marketID) { market.select(listed) }
                overlay = .position(held)
            }
            if arguments.contains("-open-holding") {
                while spot.holdings.isEmpty { try? await Task.sleep(for: .milliseconds(300)) }
                overlay = spot.holdings.first.map(Overlay.holding)
            }
            if arguments.contains("-claim-tag") { claimsTag = true }
        }
        #endif
        .toolbar(.hidden, for: .navigationBar)
        .navigationDestination(item: $openToken) { target in
            SpotTokenPage(target: target, model: model)
                .toolbar(.hidden, for: .tabBar)
        }
        .navigationDestination(item: $openSolanaPerp) { symbol in
            PerpMarketHost(app: model, venue: .jupiter, symbol: symbol)
        }
        .navigationDestination(item: $openPhoenixPerp) { symbol in
            PerpMarketHost(app: model, venue: .phoenix, symbol: symbol)
        }
        .sheet(item: $overlay, onDismiss: { if Showcase.spotTrading { Task { await spot.refresh() } } }) { overlay in
            switch overlay {
            case .holding(let holding):
                TokenPositionSheet(holding: holding, model: model) { target in
                    // The sheet has to be gone before the page can be pushed under it.
                    Task { try? await Task.sleep(for: .milliseconds(450)); openToken = target }
                }
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
            case .position(let held):
                PositionScreen(position: held, market: market, session: model.trading, model: model)
                    .presentationDetents([.large])
            case .editor:
                ProfileEditorSheet(model: model) { self.overlay = nil }
            }
        }
        .fullScreenCover(isPresented: $claimsTag) {
            ClaimTagScreen(model: model) { claimsTag = false }
        }
        .task(id: model.address?.checksummed) {
            guard let address = model.address?.checksummed else { return }
            await IdentityDirectory.shared.refresh(address)
            checkedTag = true
        }
        .fullScreenCover(isPresented: $showsPortfolioReplay) {
            PortfolioReplaySheet(
                points: equity,
                currentTotal: total,
                currentPnL: totalTradingPnL,
                displayName: ownName ?? ownHandle ?? "Desk",
                address: ownHandle ?? "",
                network: model.network.name,
                openPositions: model.openPositions.count,
                closedTrades: model.closedTrades)
        }
        #if DEBUG
        .task {
            if ProcessInfo.processInfo.arguments.contains("-open-profile-editor") { overlay = .editor }
            if ProcessInfo.processInfo.arguments.contains("-closed-book") { book = .closed }
            if ProcessInfo.processInfo.arguments.contains("-expand-closed") {
                book = .closed
                expandedTrade = model.closedTrades.first?.id
            }
            if ProcessInfo.processInfo.arguments.contains("-open-portfolio-replay") {
                try? await Task.sleep(for: .seconds(1.2))
                showsPortfolioReplay = true
            }
        }
        #endif
        .task(id: model.address) { if Showcase.spotTrading { await spot.run(for: model.address) } }
        .task(id: model.address) {
            if let me = model.address?.checksummed { await SocialGraph.shared.load(me, viewer: nil) }
        }
        .sheet(item: $followLists) { tab in
            if let me = model.address?.checksummed {
                FollowListsScreen(address: me, model: model, tab: tab, onTraders: onFollowing)
            }
        }
        .socialNotice()
        .task(id: model.address) { await PredictionsAccount.shared.keepFresh(wallet: model.address?.checksummed, model: model) }
        .task(id: "\(PredictionsAccount.shared.owner ?? "")|\(PredictionsAccount.shared.bets.map(\.id).joined())") {
            await BetHistoryStore.shared.load(owner: PredictionsAccount.shared.owner)
        }
        .task(id: model.address) { await SolanaPerpsAccount.shared.keepFresh(wallet: model.address?.checksummed, every: 15) }
        // Live marks only while there's a Solana position to mark.
        .task(id: solanaPerps.isEmpty) { if !solanaPerps.isEmpty { await SolanaPerpLive.shared.watch() } }
        .task(id: model.address) { await SolanaTokensAccount.shared.keepFresh(wallet: model.address?.checksummed) }
        .task(id: model.address) { await PhoenixPerps.shared.keepAccountFresh(wallet: model.address?.checksummed) }
        .task(id: model.address) {
            if let address = model.address { await IdentityDirectory.shared.resolve([address.checksummed]) }
        }
        .onAppear { if firstOpened == 0 { firstOpened = Date.now.timeIntervalSince1970 } }
        .task(id: "\(model.address?.checksummed ?? "")|\(total?.raw ?? -1)|\(totalPositionPnL?.raw ?? 0)") {
            guard let address = model.address, let total else { return }
            EquityLog.record(
                total,
                pnl: totalPositionPnL,
                network: model.network.rawValue,
                address: address.checksummed)
            equity = EquityLog.points(network: model.network.rawValue, address: address.checksummed)
        }
    }

    private var homeBackground: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            DeskAurora()
        }
    }

    private var hairline: some View {
        Rectangle().fill(Color.white.opacity(0.08)).frame(height: 0.5)
    }

    /// Three columns, the outer two the same width, so the account pill stays centred and only
    /// ever gets the room between the buttons. Laid over them instead, the testnet pill ran into
    /// the share button.
    private var topBar: some View {
        let side: CGFloat = 42 * 2 + 8
        return HStack(spacing: 8) {
            glassCircle(symbol: "gearshape.fill", label: "Account", action: onAccount)
                .frame(width: side, alignment: .leading)
            accountPill
                .frame(maxWidth: .infinity)
            HStack(spacing: 8) {
                glassCircle(
                    symbol: "square.and.arrow.up",
                    label: "Replay and share portfolio",
                    action: { showsPortfolioReplay = true })
                glassCircle(symbol: "clock.fill", label: "Activity", action: onActivity)
            }
            .frame(width: side, alignment: .trailing)
        }
    }

    private var accountPill: some View {
        Button(action: onAccount) {
            // Where the address and the testnet mark don't both fit, the mark stays: the address
            // is right below, under the name.
            ViewThatFits(in: .horizontal) {
                accountPillContent(showsAddress: true)
                accountPillContent(showsAddress: false)
            }
            .foregroundStyle(DeskColor.nightText.color)
            .padding(.horizontal, 14)
            .frame(height: 42)
            .contentShape(Capsule())
        }
        .buttonStyle(DeskPressStyle())
        .homeGlass(interactive: true, in: Capsule())
        .accessibilityLabel("Your account\(model.network.holdsRealFunds ? "" : ", testnet")")
    }

    private func accountPillContent(showsAddress: Bool) -> some View {
        HStack(spacing: 8) {
            TraderAvatar(address: model.address?.checksummed ?? "", size: 21)
                .grayscale(1)
            if showsAddress {
                Text(ownHandle ?? ownName ?? "Account")
                    .font(.system(size: 13, weight: .bold, design: .rounded))
                    .monospacedDigit()
                    .lineLimit(1)
                    .fixedSize()
            }
            // Mainnet is the normal state and carries no label; only testnet is marked.
            if !model.network.holdsRealFunds {
                Text("Testnet")
                    .font(.system(size: 10, weight: .heavy, design: .rounded))
                    .foregroundStyle(DeskColor.nightText.color)
                    .lineLimit(1)
                    .fixedSize()
                    .padding(.horizontal, 7)
                    .frame(height: 18)
                    .background(Color.white.opacity(0.14), in: Capsule())
            }
        }
        .fixedSize()
    }

    private func glassCircle(symbol: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 17, weight: .bold))
                .foregroundStyle(DeskColor.nightText.color)
                .frame(width: 42, height: 42)
                .contentShape(Circle())
        }
        .buttonStyle(DeskPressStyle())
        .homeGlass(interactive: true, in: Circle())
        .accessibilityLabel(label)
    }

    private var identity: some View {
        HStack(alignment: .top, spacing: 14) {
            Button { overlay = .editor } label: {
                TraderAvatar(address: model.address?.checksummed ?? "", size: 58)
                    .overlay(alignment: .bottomTrailing) {
                        Image(systemName: "pencil")
                            .font(.system(size: 9, weight: .heavy))
                            .foregroundStyle(DeskColor.night.color)
                            .frame(width: 18, height: 18)
                            .background(DeskColor.nightText.color, in: Circle())
                            .overlay(Circle().stroke(Color.black, lineWidth: 2))
                    }
                    .contentShape(Circle())
            }
            .buttonStyle(DeskPressStyle())
            .accessibilityLabel("Edit profile")

            VStack(alignment: .leading, spacing: 5) {
                // The tag is the title when it is the only name; otherwise it sits by the address.
                if let handle = ownHandle, ownName == handle {
                    tagButton(handle)
                        .font(.system(size: 22, weight: .bold, design: .rounded))
                        .foregroundStyle(copiedTag ? DeskColor.rise.color : DeskColor.nightText.color)
                } else {
                    Text(ownName ?? "Your account")
                        .font(.system(size: 22, weight: .bold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                        .lineLimit(1)
                }
                // The tag is who you are on Desk; chain addresses are plumbing, kept in Add funds.
                if let handle = ownHandle, ownName != handle {
                    tagButton(handle)
                        .foregroundStyle(copiedTag ? DeskColor.rise.color : DeskColor.nightMuted.color)
                        .font(.system(size: 13, weight: .medium, design: .rounded))
                }
                HStack(spacing: 12) {
                    Button { followLists = .followers } label: {
                        (Text("\(ownGraph?.followers ?? 0) ").bold() + Text(ownGraph?.followers == 1 ? "Follower" : "Followers"))
                    }
                    .buttonStyle(DeskPressStyle())
                    Button { followLists = .following } label: {
                        (Text("\(followingCount) ").bold() + Text("Following"))
                    }
                    .buttonStyle(DeskPressStyle())
                    (Text("\(model.closedTrades.count) ").bold() + Text(model.closedTrades.count == 1 ? "trade" : "trades"))
                    if !sinceText.isEmpty { Text(sinceText) }
                }
                .font(.system(size: 12, weight: .medium, design: .rounded))
                .foregroundStyle(DeskColor.nightMuted.color)
                .lineLimit(1)
                .padding(.top, 4)
            }
            Spacer(minLength: 0)
        }
    }

    private func tagButton(_ handle: String) -> some View {
        Button {
            UIPasteboard.general.string = handle
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            withAnimation(.snappy(duration: 0.2)) { copiedTag = true }
            Task { try? await Task.sleep(for: .seconds(1.4)); withAnimation { copiedTag = false } }
        } label: {
            Text(copiedTag ? "Tag copied" : handle)
                .lineLimit(1)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Copy tag \(handle)")
    }

    private var portfolio: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 5) {
                    Button { withAnimation(.snappy) { hidesBalance.toggle() } } label: {
                        if hidesBalance {
                            HStack(spacing: 8) { ForEach(0..<5, id: \.self) { _ in Circle().fill(Color.white).frame(width: 11, height: 11) } }
                                .frame(height: 40)
                        } else {
                            AmountText(scrubbedBalance ?? totalPrimary, size: 36).contentTransition(.numericText())
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Total balance")
                    if let totalLocal, !hidesBalance {
                        Text(totalLocal)
                            .font(.system(size: 13, weight: .semibold, design: .rounded).monospacedDigit())
                            .foregroundStyle(DeskColor.nightMuted.color)
                    }
                    portfolioCaption
                }
                Spacer(minLength: 0)
            }
            equityChart.padding(.top, 14)
            HStack {
                pills(ChartMode.allCases, selection: chartMode) { chartMode = $0 }
                Spacer(minLength: 8)
                pills(Range.allCases, selection: range) { range = $0 }
            }
            .padding(.top, 10)
        }
    }

    private func pills<Item: Identifiable & RawRepresentable & Equatable>(
        _ items: [Item], selection: Item, choose: @escaping (Item) -> Void
    ) -> some View where Item.RawValue == String {
        HStack(spacing: 2) {
            ForEach(items) { item in
                Button {
                    guard item != selection else { return }
                    Haptics.selection()
                    scrubbed = nil
                    withAnimation(.snappy(duration: 0.2)) { choose(item) }
                } label: {
                    Text(item.rawValue)
                        .font(.system(size: 12, weight: .bold, design: .rounded))
                        .foregroundStyle(item == selection ? DeskColor.nightText.color : DeskColor.nightMuted.color)
                        .padding(.horizontal, 10)
                        .frame(height: 28)
                        .background(item == selection ? Color.white.opacity(0.14) : .clear, in: Capsule())
                        .contentShape(Capsule())
                }
                .buttonStyle(DeskPressStyle(haptic: false))
            }
        }
        .padding(2)
        .background(Color.white.opacity(0.06), in: Capsule())
    }

    private var scrubbedBalance: String? {
        guard chartMode == .balance, let scrubbed, let money = Self.money(scrubbed.value) else { return nil }
        return DisplayCurrency.shared.code != "USD" ? money.dollars : DisplayCurrency.shared.format(money)
    }

    /// AUSD, like the total above it, unless the display currency is USD.
    private func captionMoney(_ money: Money) -> String {
        guard DisplayCurrency.shared.code != "USD" else { return DisplayCurrency.shared.format(money, signed: true) }
        return money.signedDollars
    }

    private var portfolioCaption: some View {
        let (points, baseline) = series
        return HStack(spacing: 6) {
            if hidesBalance {
                Text("Hidden").foregroundStyle(DeskColor.nightMuted.color)
            } else if let scrubbed {
                if chartMode == .pnl, let money = Self.money(scrubbed.value) {
                    Text(captionMoney(money)).foregroundStyle((money.isNegative ? DeskColor.fall : DeskColor.rise).color)
                    Text("P&L").foregroundStyle(DeskColor.nightMuted.color)
                }
                Text(scrubbed.date.formatted(.dateTime.day().month(.abbreviated).hour().minute()))
                    .foregroundStyle(DeskColor.nightMuted.color)
            } else if let last = points.last, points.count >= 2, let change = Self.money(last.value - baseline) {
                Text(captionMoney(change)).foregroundStyle((change.isZero ? DeskColor.nightMuted : change.isNegative ? DeskColor.fall : DeskColor.rise).color)
                Text(chartMode == .pnl ? "P&L · \(range.caption)" : "balance · \(range.caption)")
                    .foregroundStyle(DeskColor.nightMuted.color)
            } else {
                Text(model.network.holdsRealFunds ? "Dollars" : "Test dollars").foregroundStyle(DeskColor.nightMuted.color)
            }
        }
        .font(.system(size: 13, weight: .semibold, design: .rounded).monospacedDigit())
        .contentTransition(.numericText())
    }

    private var equityChart: some View {
        let (points, baseline) = series
        return ZStack {
            if points.count >= 2, !hidesBalance {
                PortfolioChart(points: points, baseline: baseline, selected: $scrubbed)
            } else {
                Rectangle()
                    .fill(Color.white.opacity(0.10))
                    .frame(height: 0.5)
                Text(hidesBalance ? "Hidden" : chartMode == .pnl ? "Your record starts with your first trade" : "No change yet")
                    .font(.system(size: 11, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color.opacity(0.75))
                    .padding(.horizontal, 8)
                    .background(Color.black.opacity(0.6), in: Capsule())
            }
        }
        .frame(height: 120)
        .frame(maxWidth: .infinity)
    }

    private var cashRow: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 12) {
                TokenLogo(asset: .ausd, size: 40)
                VStack(alignment: .leading, spacing: 3) {
                    Text("Available to trade")
                        .font(.system(size: 15, weight: .semibold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                    Text(hidesBalance ? "•••••" : "\(DisplayCurrency.shared.format(readyToTrade)) in your balance")
                        .font(.system(size: 12, weight: .medium, design: .rounded).monospacedDigit())
                        .foregroundStyle(DeskColor.nightMuted.color)
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)
                }
                Spacer(minLength: 0)
            }
            // The pair follows the money: nothing in yet, Add funds and Receive; some in, Add
            // funds and Withdraw (Receive stays inside Add funds, under Crypto).
            HStack(spacing: 10) {
                Button(action: onFund) {
                    Label("Add money", systemImage: "plus").frame(maxWidth: .infinity)
                }
                .deskGlassAction(height: 48)
                if funded {
                    Button(action: onWithdraw) {
                        Label("Withdraw", systemImage: "arrow.up").frame(maxWidth: .infinity)
                    }
                    .deskGlassAction(tint: DeskColor.nightText.color, height: 48)
                    .disabled(!canWithdraw)
                } else {
                    Button(action: onReceive) {
                        Label("Receive", systemImage: "qrcode").frame(maxWidth: .infinity)
                    }
                    .deskGlassAction(tint: DeskColor.nightText.color, height: 48)
                }
            }
            if !funded, total != nil {
                Text("Your balance is empty. Add funds from a wallet, an exchange or a card to make your first trade or bet.")
                    .font(.system(size: 12, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var setupCard: some View {
        let mainnet = model.network.holdsRealFunds
        let returning = model.hasDesk.value == true
        return Button(action: onSetup) {
            HStack(spacing: 12) {
                DeskBrandMark(size: 34)
                VStack(alignment: .leading, spacing: 2) {
                    Text(returning ? "Reconnect your desk on this iPhone" : mainnet ? "Open your perps account" : "Start trading on testnet")
                        .font(.system(size: 15, weight: .bold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                    Text(returning ? "Your Perpl account is still there. One Face ID adds a key for this phone."
                         : mainnet ? "Add dollars, then one Face ID opens it."
                         : "Get free test funds, then open your Perpl account.")
                        .font(.system(size: 12, weight: .medium, design: .rounded))
                        .foregroundStyle(DeskColor.nightMuted.color)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 8)
                Image(systemName: "arrow.right")
                    .font(.system(size: 13, weight: .bold))
                    .foregroundStyle(DeskColor.nightText.color)
            }
            .padding(14)
            .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous)
                .stroke(mainnet ? DeskColor.action.color.opacity(0.35) : Color.white.opacity(0.08), lineWidth: 0.75))
            .contentShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        }
        .buttonStyle(DeskPressStyle())
    }

    private var tagCard: some View {
        Button { claimsTag = true } label: {
            HStack(spacing: 12) {
                Text("@")
                    .font(.system(size: 20, weight: .heavy, design: .rounded))
                    .foregroundStyle(DeskColor.night.color)
                    .frame(width: 34, height: 34)
                    .background(DeskColor.action.color, in: Circle())
                VStack(alignment: .leading, spacing: 2) {
                    Text("Claim your free @tag")
                        .font(.system(size: 15, weight: .bold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                    Text("Friends find you by it and send to @you. One Face ID.")
                        .font(.system(size: 12, weight: .medium, design: .rounded))
                        .foregroundStyle(DeskColor.nightMuted.color)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 8)
                Image(systemName: "arrow.right")
                    .font(.system(size: 13, weight: .bold))
                    .foregroundStyle(DeskColor.nightText.color)
            }
            .padding(14)
            .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous)
                .stroke(DeskColor.action.color.opacity(0.35), lineWidth: 0.75))
            .contentShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        }
        .buttonStyle(DeskPressStyle())
        .accessibilityLabel("Claim your free tag")
    }

    private var ledger: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(book == .open ? "Positions (\(positionContexts.count + (Showcase.spotTrading ? spot.holdings.count : 0) + solanaPerps.count + phoenixPerps.count + openBets.count + solanaTokens.count))" : "Closed (\(model.closedTrades.count + (BetHistoryStore.shared.history?.rows.filter { $0.outcome != .open }.count ?? 0)))")
                    .font(.system(size: 17, weight: .bold, design: .rounded))
                    .foregroundStyle(DeskColor.nightText.color)
                Spacer()
                HStack(spacing: 2) {
                    ForEach(Book.allCases, id: \.self) { item in
                        Button {
                            guard book != item else { return }
                            Haptics.selection()
                            withAnimation(.snappy(duration: 0.2)) { book = item }
                        } label: {
                            Text(item.rawValue)
                                .font(.system(size: 12, weight: .bold, design: .rounded))
                                .foregroundStyle(book == item ? DeskColor.nightText.color : DeskColor.nightMuted.color)
                                .padding(.horizontal, 11)
                                .frame(height: 28)
                                .background(book == item ? Color.white.opacity(0.16) : .clear, in: Capsule())
                                .contentShape(Capsule())
                        }
                        .buttonStyle(DeskPressStyle(haptic: false))
                    }
                }
                .padding(2)
                .background(Color.white.opacity(0.07), in: Capsule())
            }
            if book == .open && Showcase.spotTrading {
                HStack(spacing: 8) {
                    ForEach(Filter.allCases) { item in
                        Button {
                            guard filter != item else { return }
                            Haptics.selection()
                            withAnimation(.snappy(duration: 0.2)) { filter = item }
                        } label: {
                            Text(item.rawValue)
                                .font(.system(size: 12, weight: .bold, design: .rounded))
                                .foregroundStyle(filter == item ? DeskColor.night.color : DeskColor.nightText.color)
                                .padding(.horizontal, 12)
                                .frame(height: 28)
                                .background(filter == item ? DeskColor.nightText.color : Color.white.opacity(0.08), in: Capsule())
                                .contentShape(Capsule())
                        }
                        .buttonStyle(DeskPressStyle(haptic: false))
                    }
                }
            }
            VStack(spacing: 0) {
                switch book {
                case .open: openRows
                case .closed: closedRows
                }
            }
        }
    }

    /// An account whose book hasn't been read is not one with no positions; this says why.
    private var unreadBookLine: String? {
        if !model.hasTradingAccount, model.hasDesk.value == true { return "Reconnect your desk to see your positions" }
        guard model.hasTradingAccount, model.trading.positions.value == nil else { return nil }
        if !model.isKeyUnlocked { return "Locked. Unlock to see your positions" }
        return model.trading.isConnecting ? "Reading your positions…" : "Can't reach Perpl. Retrying…"
    }

    private var unreadBookAction: () -> Void {
        if !model.hasTradingAccount, model.hasDesk.value == true { return onSetup }
        if model.hasTradingAccount, model.trading.positions.value == nil, !model.isKeyUnlocked {
            return { Task { _ = await model.unlock() } }
        }
        return onTrade
    }

    /// Solana tokens bought from the Solana side, memecoins included.
    private var solanaTokens: [SolanaHeldToken] { SolanaTokensAccount.shared.tokens }

    /// Perps on Solana, part of the same book as Perpl's.
    private var solanaPerps: [SolanaPerpPosition] { SolanaPerpsAccount.shared.positions }

    private var phoenixPerps: [PhoenixPosition] { PhoenixPerps.shared.positions }

    /// Bets still running or won and waiting, as Your bets lists them.
    private var openBets: [Bet] {
        PredictionsAccount.shared.bets.filter { !$0.claimed }
    }

    private func solanaSubtitle(_ position: SolanaPerpPosition) -> String {
        let liquidation = position.liquidation.map { "Liq. " + SolanaPerpFormat.price($0) } ?? "Liq. \(Unavailable.text)"
        return SolanaPerpsAccount.shared.cover(for: position) == nil ? liquidation + " · Solana" : liquidation + " · Protected"
    }

    @ViewBuilder
    private var openRows: some View {
        let perps = filter == .tokens ? [] : positionContexts
        let tokens = filter == .perps || !Showcase.spotTrading ? [] : spot.holdings
        let solana = filter == .tokens ? [] : solanaPerps
        let phoenix = filter == .tokens ? [] : phoenixPerps
        let bets = filter == .all ? openBets : []
        let memes = filter == .perps ? [] : solanaTokens
        if perps.isEmpty && tokens.isEmpty && solana.isEmpty && phoenix.isEmpty && bets.isEmpty && memes.isEmpty {
            emptyLine(filter == .tokens ? "No tokens bought through Desk yet" : unreadBookLine ?? "No open positions",
                      action: unreadBookAction)
        } else {
            ForEach(perps) { position in
                ledgerRow(
                    mark: { MarketTokenLogo(symbol: position.market.symbol, size: 40, venue: true) },
                    title: "\(position.figures.side == .long ? "Long" : "Short") \(position.market.symbol) · \(position.figures.leverageHundredths / 100)×",
                    subtitle: positionSubtitle(position.figures),
                    value: hidesBalance ? "•••••" : position.figures.unrealisedPnL.signedDollars,
                    detail: Self.percent(position.figures.returnOnMarginMicros) + " on margin",
                    tint: position.figures.isProfit ? DeskColor.rise : DeskColor.fall) {
                        market.select(position.market)
                        overlay = .position(position.held)
                        Task { await model.trading.selectMarket(position.market) }
                    }
            }
            ForEach(tokens) { holding in
                ledgerRow(
                    mark: { MarketTokenLogo(symbol: holding.purchase.symbol, size: 40, remoteURL: TokenArtwork.url(holding.purchase.logoURL)) },
                    title: holding.purchase.symbol,
                    subtitle: holding.balance.map { "\($0) on \(holding.purchase.chainName)" } ?? holding.purchase.chainName,
                    value: hidesBalance ? "•••••" : holding.value.map { DisplayCurrency.shared.format($0) } ?? Unavailable.text,
                    detail: holding.changeSincePaid.map { Self.percent(Int($0 * 1_000_000)) + " since buy" },
                    tint: (holding.changeSincePaid ?? 0) < 0 ? DeskColor.fall : DeskColor.rise) {
                        overlay = .holding(holding)
                    }
            }
            ForEach(solana) { position in
                ledgerRow(
                    mark: { MarketTokenLogo(symbol: position.market, size: 40, jupiter: true) },
                    title: "\(position.isLong ? "Long" : "Short") \(position.market) · \(Int(position.leverage.rounded()))×",
                    subtitle: solanaSubtitle(position),
                    value: hidesBalance ? "•••••" : signedDollarText(position.pnl),
                    detail: String(format: "%+.1f%% on margin", position.pnlPercent),
                    tint: position.pnl >= 0 ? DeskColor.rise : DeskColor.fall) {
                        openSolanaPerp = position.market
                    }
            }
            ForEach(phoenix) { position in
                ledgerRow(
                    mark: { MarketTokenLogo(symbol: position.symbol, size: 40, remoteURL: position.logo.flatMap(URL.init(string:))) },
                    title: "\(position.isLong ? "Long" : "Short") \(position.symbol)" + (position.leverage.map { " · \(Int($0.rounded()))×" } ?? ""),
                    subtitle: (position.liquidation.map { "Liq. " + SolanaPerpFormat.price($0) } ?? "Liq. \(Unavailable.text)") + " · Phoenix",
                    value: hidesBalance ? "•••••" : signedDollarText(position.pnl),
                    detail: position.pnlPercent.map { String(format: "%+.1f%% on margin", $0) },
                    tint: position.pnl >= 0 ? DeskColor.rise : DeskColor.fall) {
                        openPhoenixPerp = position.symbol
                    }
            }
            ForEach(memes) { held in
                ledgerRow(
                    mark: { MarketTokenLogo(symbol: held.token.symbol, size: 40, remoteURL: held.token.artworkURL) },
                    title: held.token.symbol,
                    subtitle: "\(SolanaTokenFormat.amount(held.amount)) on Solana",
                    value: hidesBalance ? "•••••" : held.value.map { DisplayCurrency.shared.format($0) } ?? Unavailable.text,
                    detail: held.token.change.map { String(format: "%+.1f%% today", $0) },
                    tint: (held.token.change ?? 0) < 0 ? DeskColor.fall : DeskColor.rise) {
                        openToken = .init(chainIndex: held.token.chainIndex, contract: held.token.contract, symbol: held.token.symbol)
                    }
            }
            if !bets.isEmpty {
                Text("Bets")
                    .font(.system(size: 12, weight: .bold, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
                    .textCase(.uppercase)
                    .padding(.top, 14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                YourBets(app: model, empty: nil)
                    .foregroundStyle(DeskColor.nightText.color)
            }
        }
    }

    @ViewBuilder
    private var closedRows: some View {
        let trades = model.closedTrades
        let betResults = (BetHistoryStore.shared.history?.rows ?? []).filter { $0.outcome != .open }
        if trades.isEmpty && betResults.isEmpty {
            emptyLine("Nothing closed yet", action: onTrade)
        } else {
            ForEach(trades.prefix(12)) { trade in
                let symbol = market.market(id: trade.marketID)?.symbol ?? "#\(trade.marketID)"
                let pnl = trade.realisedPnLRaw.flatMap { Money(raw: $0) }
                let expanded = expandedTrade == trade.id
                ledgerRow(
                    mark: { MarketTokenLogo(symbol: symbol, size: 40) },
                    title: "\(trade.isLong ? "Long" : "Short") \(symbol) · \(trade.leverageHundredths / 100)×",
                    subtitle: "Closed " + trade.closedAt.formatted(.dateTime.day().month(.abbreviated)),
                    value: hidesBalance ? "•••••" : pnl.map { $0.signedDollars } ?? Unavailable.text,
                    detail: nil,
                    tint: (pnl?.isNegative ?? false) ? DeskColor.fall : DeskColor.rise,
                    chevron: expanded ? .up : .down) {
                        Haptics.selection()
                        withAnimation(.snappy(duration: 0.28)) { expandedTrade = expanded ? nil : trade.id }
                    }
                if expanded && !hidesBalance {
                    ClosedTradeCard(trade: trade, symbol: symbol, market: market.market(id: trade.marketID))
                        .padding(.top, 2)
                        .padding(.bottom, 12)
                        .transition(.opacity.combined(with: .move(edge: .top)))
                }
            }
            if !betResults.isEmpty && !hidesBalance {
                RecentBetResults(limit: 6, heading: "Bets")
                    .foregroundStyle(DeskColor.nightText.color)
                    .padding(.top, trades.isEmpty ? 0 : 10)
            }
        }
    }

    private func emptyLine(_ text: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack {
                Text(text)
                    .font(.system(size: 13, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(DeskColor.nightMuted.color)
            }
            .frame(height: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(DeskPressStyle())
    }

    private func ledgerRow<Mark: View>(
        @ViewBuilder mark: @escaping () -> Mark, title: String, subtitle: String,
        value: String, detail: String?, tint: DeskRGB, chevron: Chevron? = nil, action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                mark()
                VStack(alignment: .leading, spacing: 3) {
                    Text(title)
                        .font(.system(size: 15, weight: .semibold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                        .lineLimit(1)
                    Text(subtitle)
                        .font(.system(size: 12, weight: .medium, design: .rounded).monospacedDigit())
                        .foregroundStyle(DeskColor.nightMuted.color)
                        .lineLimit(1)
                }
                Spacer(minLength: 8)
                VStack(alignment: .trailing, spacing: 3) {
                    Text(value)
                        .font(.system(size: 15, weight: .semibold, design: .rounded).monospacedDigit())
                        .foregroundStyle(tint.color)
                        .lineLimit(1)
                    if let detail {
                        Text(detail)
                            .font(.system(size: 12, weight: .medium, design: .rounded).monospacedDigit())
                            .foregroundStyle(DeskColor.nightMuted.color)
                            .lineLimit(1)
                    }
                }
                if let chevron {
                    Image(systemName: "chevron.down")
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(DeskColor.nightMuted.color)
                        .rotationEffect(.degrees(chevron == .up ? 180 : 0))
                }
            }
            .padding(.vertical, 11)
            .overlay(alignment: .bottom) { hairline.padding(.leading, 52) }
            .contentShape(Rectangle())
        }
        .buttonStyle(DeskPressStyle())
    }

    private func positionSubtitle(_ position: PositionFigures) -> String {
        guard let distance = position.liquidationDistanceMicros else { return "Liq. \(Unavailable.text)" }
        return distance == 0 ? "At liquidation" : "Liq. \(Self.percent(distance, signed: false)) away"
    }

    /// Micros to a percentage, truncated. A gain is never rounded up into one it is not.
    static func percent(_ micros: Int, signed: Bool = true) -> String {
        Percent.micros(micros, signed: signed)
    }

    private var sessionRow: some View {
        Button {
            Task { if model.isKeyUnlocked { await model.lockKeys() } else { _ = await model.unlock() } }
        } label: {
            HStack(spacing: 12) {
                MonochromeSymbolMark(symbol: model.isKeyUnlocked ? "faceid" : "lock.fill", size: 40)
                VStack(alignment: .leading, spacing: 3) {
                    Text("Face ID trading key")
                        .font(.system(size: 15, weight: .semibold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                    Text(model.isKeyUnlocked ? "Unlocked while Desk is open" : "Locked · sealed to your Face ID")
                        .font(.system(size: 12, weight: .medium, design: .rounded))
                        .foregroundStyle(DeskColor.nightMuted.color)
                }
                Spacer()
                Text(model.isKeyUnlocked ? "Lock" : "Unlock")
                    .font(.system(size: 13, weight: .bold, design: .rounded))
                    .foregroundStyle((model.isKeyUnlocked ? DeskColor.nightText : DeskColor.identity).color)
                    .contentTransition(.interpolate)
            }
            .frame(height: 52)
            .contentShape(Rectangle())
        }
        .buttonStyle(DeskPressStyle())
    }
}

private struct MonochromeSymbolMark: View {
    let symbol: String
    var size: CGFloat = 44

    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: size * 0.5, weight: .semibold))
            .foregroundStyle(DeskColor.nightText.color)
            .frame(width: size, height: size)
            .contentTransition(.symbolEffect(.replace))
            .accessibilityHidden(true)
    }
}

private extension View {
    @ViewBuilder
    func homeGlass<S: Shape>(
        tint: Color? = nil,
        interactive: Bool = false,
        in shape: S
    ) -> some View {
        if #available(iOS 26.0, *) {
            glassEffect(.regular.tint(tint).interactive(interactive), in: shape)
        } else {
            background(.ultraThinMaterial, in: shape)
                .overlay(shape.stroke(Color.white.opacity(0.12), lineWidth: 0.6))
        }
    }
}
