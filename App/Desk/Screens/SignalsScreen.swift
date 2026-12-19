import DeskMoney
import DeskPerpl
import DeskUI
import SwiftUI

struct SignalsScreen: View {
    let model: AppModel
    let market: MarketModel
    let session: TradingSession
    let copier: CopyTrader
    let onOrderFilled: (Direction, String) -> Void
    @Binding var opensTop: Bool

    private enum Section: String, CaseIterable, Identifiable {
        case feed = "Feed", traders = "Following", smart = "Smart Money", top = "Top traders", watchlist = "Watchlist", market = "Market"
        var id: String { rawValue }
        /// Watchlist lives on Home's Explore Markets; Signals is people and the market's mood.
        /// Smart Money's buys are in the Feed, between everyone else's moves. Signals is people;
        /// the market's readings left the picker (24 Nov 2026) and open with -signals-market.
        static var shown: [Section] { [.feed, .traders, .top] }
    }

    @State private var section: Section = .feed
    @State private var pulse = PulseModel()
    @State private var openEvent: BoardEvent?
    @State private var openNews: NewsItem?
    @State private var peekTrader: PeekTrader?
    @State private var peekPost: PulsePost?
    /// A trader shown in half a screen first; `perpl` when their full profile is Perpl's.
    private struct PeekTrader: Identifiable { let address: String; var perpl: TraderSnapshot? = nil; var id: String { address } }
    private struct PeekPosition: Hashable { let address: String; let name: String; let row: TraderPositionRow }
    @State private var peekPosition: PeekPosition?
    @State private var showsMarket = false
    @State private var directory = TraderDirectory()
    @State private var selectedTrader: TraderSnapshot?
    @State private var selectedTrackedWallet: TrackedWallet?
    @State private var copyOrder: CopyIntent?
    @State private var pendingCopy: CopyIntent?
    @State private var unlistedMarket: String?
    @State private var unlistedIsCopy = true
    @State private var tradeAlert: TradeAlert?
    @State private var showsCopying = false
    @State private var afterAlert: (() -> Void)?
    @State private var smartFeed = SmartMoneyFeedModel()
    @State private var followingFeed = FollowingFeedModel()
    @Namespace private var pickerSpace
    @State private var trackedEditing: TrackedWallet?
    @State private var showsTrackNew = false
    @State private var openToken: TokenOpenRequest.Target?
    @State private var selectedFollowingTrade: FollowingTrade?
    @State private var smartWallet: SmartWallet?
    private struct SmartWallet: Identifiable { let address: String; var id: String { address } }
    #if DEBUG
    @State private var debugPrimer: TraderSnapshot?
    @State private var debugAutoCopy: TraderSnapshot?
    #endif

    private var signals: MarketSignals? {
        market.market.map {
            MarketSignals(
                state: $0.state,
                priceDecimals: $0.config.priceDecimals,
                sizeDecimals: $0.config.sizeDecimals)
        }
    }

    var body: some View {
        NavigationStack {
            ZStack {
                DeskBackground()

                ScrollView(showsIndicators: false) {
                    VStack(alignment: .leading, spacing: 0) {
                        Text("Signals")
                            .font(.system(size: 30, weight: .heavy, design: .rounded))
                            .foregroundStyle(DeskColor.nightText.color)
                            .padding(.top, 10)

                        sectionPicker.padding(.top, 14)

                        switch section {
                        case .feed:
                            PulseFeed(model: pulse, app: model, onOpenWallet: { peekTrader = PeekTrader(address: $0) }, onAct: act, onOpenNews: { openNews = $0 })
                                .padding(.top, 18)
                                .padding(.bottom, 130)
                                .task { await pulse.run() }
                        case .traders:
                            TradersFeed(content: .following, directory: directory, copier: copier, onOpenCopying: { showsCopying = true },
                                        onSelect: { peekTrader = PeekTrader(address: $0.address, perpl: $0) },
                                        onOpenTracked: { peekTrader = PeekTrader(address: $0.address) },
                                        onEditTracked: { trackedEditing = $0 }, onAdd: { showsTrackNew = true })
                                .padding(.top, 20)
                            FollowingFeed(model: followingFeed,
                                          addresses: TrackedWallets.shared.list.map(\.address),
                                          name: followingName,
                                          onAdd: { showsTrackNew = true },
                                          onOpen: { selectedFollowingTrade = $0 },
                                          onOpenPerp: { openPerpMarket($0.market) })
                                .padding(.bottom, 130)
                        case .smart:
                            SmartMoneyFeedView(feed: smartFeed, onOpen: { trade in
                                openToken = .init(chainIndex: trade.chainIndex, contract: trade.token, symbol: trade.symbol)
                            }, onOpenWallet: { wallet in
                                smartWallet = SmartWallet(address: wallet)
                            })
                            .padding(.top, 16)
                            .padding(.bottom, 130)
                            .task { await smartFeed.run() }
                        case .top:
                            TradersFeed(content: .top, directory: directory, copier: copier, onOpenCopying: { showsCopying = true },
                                        onSelect: { peekTrader = PeekTrader(address: $0.address, perpl: $0) },
                                        onOpenTracked: { peekTrader = PeekTrader(address: $0.address) },
                                        onEditTracked: { trackedEditing = $0 }, onAdd: { showsTrackNew = true },
                                        onOpenWallet: { peekTrader = PeekTrader(address: $0) })
                                .padding(.top, 26)
                                .padding(.bottom, 130)
                        case .watchlist:
                            WatchlistSection(
                                market: market,
                                onOpenMarket: { entry in
                                    market.select(entry)
                                    Task {
                                        await session.selectMarket(entry)
                                        showsMarket = true
                                    }
                                },
                                onOpenSpot: { token in
                                    openToken = .init(chainIndex: token.chainIndex, contract: token.contract, symbol: token.symbol)
                                })
                                .padding(.top, 20)
                                .padding(.bottom, 130)
                        case .market:
                            marketReadings
                        }
                    }
                    .padding(.horizontal, 20)
                }
                .refreshable {
                    async let feed: Void = pulse.load()
                    async let top: Void = directory.refreshTop()
                    async let following: Void = directory.refreshFollowing()
                    async let activity: Void = followingFeed.load(addresses: TrackedWallets.shared.list.map(\.address))
                    async let smart: Void = smartFeed.load()
                    _ = await (feed, top, following, activity, smart)
                }
            }
            .toolbar(.hidden, for: .navigationBar)
            .onChange(of: opensTop, initial: true) { _, open in
                guard open else { return }
                section = .top
                opensTop = false
            }
            .onChange(of: DeskMenuLinks.shared.opensFollowing, initial: true) { _, open in
                guard open else { return }
                DeskMenuLinks.shared.opensFollowing = false
                section = .traders
            }
            .onChange(of: FeedOpenRequest.shared.pending, initial: true) { _, owner in
                guard owner != nil, let owner = FeedOpenRequest.shared.take() else { return }
                section = .feed
                peekTrader = PeekTrader(address: owner)
            }
            #if DEBUG
            .task {
                let arguments = ProcessInfo.processInfo.arguments
                if arguments.contains("-track-demo"), TrackedWallets.shared.list.isEmpty {
                    TrackedWallets.shared.track("0x52ac212e7187a799a7382c7a768cb35b72a3e20a", name: "moncat degen")
                }
                if arguments.contains("-smart-money") { section = .smart }
                if arguments.contains("watchlist") { section = .watchlist }
                if arguments.contains("-smart-feed") { section = .smart }
                if arguments.contains("-top-traders") { section = .top }
            }
            #endif
            .sheet(item: $trackedEditing) { wallet in
                TrackWalletSheet(existing: wallet, directory: directory).fittedSheet().presentationDragIndicator(.visible)
            }
            .sheet(isPresented: $showsTrackNew) {
                TrackWalletSheet(existing: nil, directory: directory).fittedSheet().presentationDragIndicator(.visible)
            }
            .fullScreenCover(item: $smartWallet) { wallet in
                WalletProfileCover(address: wallet.address, model: model) { smartWallet = nil }
            }
            #if DEBUG
            .task {
                // -open-movement shows a trade's sheet without a followed wallet having traded.
                guard ProcessInfo.processInfo.arguments.contains("-open-movement") else { return }
                try? await Task.sleep(for: .seconds(2))
                selectedFollowingTrade = FollowingTrade(
                    wallet: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", chainIndex: "501", time: (Date.now.timeIntervalSince1970 - 3 * 3_600) * 1_000,
                    hash: "42KYnnyQ3vF8mT7cWq1ZpR5sLx9aB2dE6gH4jK6bsQg", token: "6AJcP7wuLwmRYLBNbi825wgguaPsWzPBEHcHndpRpump", symbol: "VINE",
                    side: ProcessInfo.processInfo.arguments.contains("-movement-buy") ? "buy" : "sell", amount: 148_000, value: 1_312.40, gain: 214.75)
            }
            #endif
            .sheet(item: $selectedFollowingTrade) { trade in
                FollowingTradeDetailSheet(
                    trade: trade,
                    walletName: followingName(trade.wallet),
                    onViewWallet: {
                        openAfterMovementSheet {
                            selectedTrackedWallet = TrackedWallets.shared.wallet(for: trade.wallet)
                                ?? TrackedWallet(address: trade.wallet, name: "", minUsd: 250, firstBuysOnly: false)
                        }
                    },
                    onViewToken: {
                        openAfterMovementSheet {
                            openToken = .init(chainIndex: trade.chainIndex, contract: trade.token, symbol: trade.symbol)
                        }
                    })
            }
            .sheet(item: $selectedTrader) { trader in
                TraderProfileScreen(initial: trader, directory: directory, copier: copier, asSheet: true) { position in
                    selectedTrader = nil
                    // The copy ticket is a sheet too; it waits for this one to leave.
                    Task {
                        try? await Task.sleep(for: .milliseconds(550))
                        copy(market: position.market, isLong: position.isLong, leverage: position.leverage,
                             trader: trader.address, entry: position.entry, pnlPercent: position.pnlPercent)
                    }
                }
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
            }
            .navigationDestination(isPresented: $showsMarket) {
                PerpDetailScreen(
                    model: model, market: market, session: session,
                    onOrderFilled: { side, symbol in
                        showsMarket = false
                        onOrderFilled(side, symbol)
                    })
                    .toolbar(.hidden, for: .tabBar)
            }
            .navigationDestination(item: $openToken) { target in
                SpotTokenPage(target: target, model: model)
                    .toolbar(.hidden, for: .tabBar)
            }
            .navigationDestination(item: $selectedTrackedWallet) { wallet in
                TrackedWalletProfile(address: wallet.address, model: model)
                    .toolbar(.hidden, for: .tabBar)
            }
            .navigationDestination(item: $openEvent) { event in
                BoardEventScreen(summary: event, app: model)
                    .toolbar(.hidden, for: .tabBar)
            }
            .navigationDestination(item: $openNews) { item in
                NewsArticleScreen(item: item, market: market)
                    .toolbar(.hidden, for: .tabBar)
            }
            .sheet(item: $peekTrader) { peek in
                TraderPeekSheet(address: peek.address, perpl: peek.perpl, posts: pulse.posts.filter { $0.owner == peek.address },
                                onOpenProfile: { if let perpl = peek.perpl { selectedTrader = perpl } else { openWallet(peek.address) } },
                                onOpenPosition: { row, name in peekPosition = PeekPosition(address: peek.address, name: name, row: row) },
                                // The market's sheet waits for this one to leave.
                                onOpenPost: { post in
                                    Task {
                                        try? await Task.sleep(for: .milliseconds(550))
                                        peekPost = post
                                    }
                                })
            }
            .navigationDestination(item: $peekPosition) { position in
                TraderPositionScreen(address: position.address, traderName: position.name, row: position.row, model: model)
                    .toolbar(.hidden, for: .tabBar)
            }
            .sheet(item: $peekPost) { post in PulseMarketSheet(post: post, app: model) }
            .navigationDestination(isPresented: $showsCopying) {
                CopyActivityScreen(model: model, copier: copier, directory: directory)
                    .toolbar(.hidden, for: .tabBar)
            }
        }
        .task { await directory.run() }
        .task { await TradeAlerts.shared.refreshPermission() }
        .task(id: model.address?.checksummed) {
            // Spot (token) copies are server-side; without this the Following tab only knew perps copies.
            SpotCopier.shared.bind(address: model.address?.checksummed)
            await SolanaCopier.shared.check()
            while !Task.isCancelled {
                await SpotCopier.shared.refresh()
                if SolanaCopier.shared.isOn { await SolanaCopier.shared.refresh() }
                try? await Task.sleep(for: .seconds(45))
            }
        }
        .task(id: TrackedWallets.shared.list.map(\.id).joined(separator: ",")) {
            let addresses = TrackedWallets.shared.list.map(\.address)
            await followingFeed.run(addresses: addresses)
        }
        .task(id: TrackedWallets.shared.list.map(\.id).joined(separator: ",")) {
            if directory.reloadFollowed() { await directory.refreshFollowing() }
            await IdentityDirectory.shared.resolve(TrackedWallets.shared.list.map(\.address))
        }
        #if DEBUG
        .task { if ProcessInfo.processInfo.arguments.contains("-copy-activity") { showsCopying = true } }
        .task {
            let arguments = ProcessInfo.processInfo.arguments
            if let index = arguments.firstIndex(of: "-peek-trader"), index + 1 < arguments.count {
                try? await Task.sleep(for: .seconds(1))
                peekTrader = PeekTrader(address: arguments[index + 1])
            }
            if arguments.contains("-peek-perpl") {
                for _ in 0..<40 where directory.top.isEmpty { try? await Task.sleep(for: .milliseconds(500)) }
                if let first = directory.top.first { peekTrader = PeekTrader(address: first.address, perpl: first) }
            }
            guard arguments.contains("-pulse-peek-trader") || arguments.contains("-pulse-peek-bet") || arguments.contains("-pulse-peek-token") || arguments.contains("-pulse-peek-perp") else { return }
            for _ in 0..<30 where pulse.posts.isEmpty { try? await Task.sleep(for: .seconds(1)) }
            if arguments.contains("-pulse-peek-trader"), section == .feed, let owner = pulse.posts.first(where: { $0.owner != nil && $0.isBet })?.owner { peekTrader = PeekTrader(address: owner) }
            if arguments.contains("-pulse-peek-bet"), let post = pulse.posts.first(where: { $0.kind == "bet" && $0.event != nil }) { peekPost = post }
            if arguments.contains("-pulse-peek-token"), let post = pulse.posts.first(where: { $0.isToken && $0.token != nil }) { peekPost = post }
            if arguments.contains("-pulse-peek-perp"), let post = pulse.posts.first(where: { $0.isPerp }) { peekPost = post }
        }
        .task {
            guard ProcessInfo.processInfo.arguments.contains("-crowd-demo") else { return }
            section = .market
            directory.seedCrowdForReview()
        }
        #endif
        #if DEBUG
        .task {
            guard ProcessInfo.processInfo.arguments.contains("-alerts-primer") else { return }
            while directory.top.isEmpty { try? await Task.sleep(for: .milliseconds(300)) }
            debugPrimer = directory.top.first
        }
        .task {
            let arguments = ProcessInfo.processInfo.arguments
            guard let flag = arguments.firstIndex(of: "-trader-profile") else { return }
            if arguments.indices.contains(flag + 1), arguments[flag + 1].hasPrefix("0x") {
                selectedTrader = TraderSnapshot(accountId: nil, address: arguments[flag + 1], pnl: nil, balance: nil, positions: [])
                return
            }
            while directory.top.isEmpty { try? await Task.sleep(for: .milliseconds(300)) }
            selectedTrader = directory.top.first
        }
        .task {
            guard ProcessInfo.processInfo.arguments.contains("-auto-copy-sheet") else { return }
            while directory.top.isEmpty { try? await Task.sleep(for: .milliseconds(300)) }
            debugAutoCopy = directory.top.first
        }
        .sheet(item: $debugAutoCopy) { trader in
            AutoCopySheet(address: trader.address, name: directory.name(for: trader.address), copier: copier)
        }
        .sheet(item: $debugPrimer) { trader in
            AlertsPrimerSheet(trader: trader, name: directory.name(for: trader.address), onEnable: {}, onLater: {})
                .fittedSheet()
        }
        #endif
        .onChange(of: TradeAlerts.shared.opened, initial: true) { _, opened in
            guard let opened else { return }
            let straightToCopy = TradeAlerts.shared.openedToCopy
            TradeAlerts.shared.opened = nil
            TradeAlerts.shared.openedToCopy = false
            section = .traders
            copyOrder = nil
            pendingCopy = nil
            // Lets any sheet the tap interrupted finish leaving before this one arrives.
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(450))
                if straightToCopy {
                    for _ in 0..<50 where market.allMarkets.isEmpty { try? await Task.sleep(for: .milliseconds(200)) }
                    copy(market: opened.market, isLong: opened.isLong, leverage: opened.leverage, trader: opened.trader, entry: opened.entry)
                } else {
                    tradeAlert = opened
                }
            }
        }
        .onChange(of: TradeAlerts.shared.openedTrader, initial: true) { _, opened in
            guard let opened else { return }
            TradeAlerts.shared.openedTrader = nil
            section = .traders
            tradeAlert = nil
            copyOrder = nil
            pendingCopy = nil
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(450))
                selectedTrader = directory.following.first { $0.id == opened.lowercased() }
                    ?? TraderSnapshot(accountId: nil, address: opened, pnl: nil, balance: nil, positions: [])
            }
        }
        .sheet(item: $tradeAlert, onDismiss: {
            afterAlert?()
            afterAlert = nil
        }) { alert in
            TradeAlertSheet(
                alert: alert, directory: directory,
                onCopy: { alert in
                    afterAlert = { copy(market: alert.market, isLong: alert.isLong, leverage: alert.leverage, trader: alert.trader, entry: alert.entry) }
                    tradeAlert = nil
                },
                onViewTrader: { address in
                    afterAlert = {
                        selectedTrader = directory.following.first { $0.id == address.lowercased() }
                            ?? TraderSnapshot(accountId: nil, address: address, pnl: nil, balance: nil, positions: [])
                    }
                    tradeAlert = nil
                })
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        }
        .sheet(item: $copyOrder) { intent in
            CopyTradeSheet(
                intent: intent, name: directory.name(for: intent.trader), model: model, market: market, session: session,
                onFilled: { side, symbol in
                    session.clear()
                    copyOrder = nil
                    onOrderFilled(side, symbol)
                },
                onDismiss: {
                    session.clear()
                    copyOrder = nil
                })
        }
        .sheet(item: $pendingCopy) { order in
            LeverageExplainer(
                onAgree: {
                    model.hasSeenLeverageExplainer = true
                    pendingCopy = nil
                    copyOrder = order
                },
                onBack: { pendingCopy = nil })
        }
        #if DEBUG
        .task { await openDemoCopy() }
        #endif
        .alert("Not on Desk yet", isPresented: Binding(
            get: { unlistedMarket != nil },
            set: { if !$0 { unlistedMarket = nil } }
        )) {
            Button("OK", role: .cancel) {}
        } message: {
            Text("\(unlistedMarket ?? "This market") isn't listed on Perpl \(model.network.shortName.lowercased())"
                 + (unlistedIsCopy ? ", so it can't be copied here." : "."))
        }
    }

    private func openWallet(_ address: String) {
        selectedTrackedWallet = TrackedWallets.shared.wallet(for: address)
            ?? TrackedWallet(address: address, name: "", minUsd: 250, firstBuysOnly: false)
    }

    /// A post's attached market: its own page, opening at half height.
    private func act(_ post: PulsePost) {
        if PulseMarketSheet.opens(post) { peekPost = post }
    }

    private func copy(_ position: TraderPosition) {
        copy(market: position.market, isLong: position.isLong, leverage: position.leverage,
             trader: selectedTrader?.address ?? "", entry: position.entry, pnlPercent: position.pnlPercent)
    }

    private func openPerpMarket(_ symbol: String) {
        Task { @MainActor in
            for _ in 0..<40 where market.allMarkets.isEmpty { try? await Task.sleep(for: .milliseconds(250)) }
            guard let entry = market.allMarkets.first(where: { $0.symbol.caseInsensitiveCompare(symbol) == .orderedSame }) else {
                unlistedIsCopy = false
                unlistedMarket = symbol
                return
            }
            market.select(entry)
            await session.selectMarket(entry)
            showsMarket = true
        }
    }

    private func followingName(_ address: String) -> String {
        let tracked = TrackedWallets.shared.wallet(for: address)
        return tracked?.name.isEmpty == false ? tracked!.name
            : (IdentityDirectory.shared.name(for: address) ?? tracked?.shortAddress ?? address)
    }

    private func openAfterMovementSheet(_ action: @escaping @MainActor () -> Void) {
        selectedFollowingTrade = nil
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(350))
            action()
        }
    }

    private func copy(market symbol: String, isLong: Bool, leverage: Double?, trader: String, entry: String? = nil, pnlPercent: Double? = nil) {
        guard let target = market.allMarkets.first(where: {
            $0.symbol.caseInsensitiveCompare(symbol) == .orderedSame
        }) else {
            unlistedIsCopy = true
            unlistedMarket = symbol
            return
        }
        market.select(target)
        // The desk signs against one market at a time; it is pointed at theirs before the sheet asks.
        Task { await session.selectMarket(target) }
        let intent = CopyIntent(
            trader: trader, market: target.symbol, side: isLong ? .up : .down,
            leverage: max(1, Int((leverage ?? 1).rounded())), entry: entry, pnlPercent: pnlPercent)
        selectedTrader = nil
        copyOrder = intent
    }

    #if DEBUG
    private func openDemoCopy() async {
        guard ProcessInfo.processInfo.arguments.contains("-open-copy") else { return }
        for _ in 0..<50 where market.allMarkets.isEmpty { try? await Task.sleep(for: .milliseconds(200)) }
        model.hasSeenLeverageExplainer = true
        copy(market: "BTC", isLong: true, leverage: 10, trader: "0x52AC212e7187a799a7382C7A768cb35B72A3E20A", entry: "84120.5", pnlPercent: 12.4)
    }
    #endif

    @ViewBuilder private var sectionPicker: some View {
        if #available(iOS 26.0, *) {
            GlassEffectContainer(spacing: 0) {
                HStack(spacing: 0) {
                    ForEach(Section.shown) { item in
                        Button { select(item) } label: {
                            sectionLabel(item)
                        }
                        .buttonStyle(.plain)
                        // The glass carries the label: a container composites glass above
                        // its other children, so glass behind the text would blur it.
                        .modifier(SectionGlass(selected: section == item, space: pickerSpace))
                    }
                }
                .padding(3)
                .background(Color.white.opacity(0.06), in: Capsule())
                .overlay(Capsule().stroke(Color.white.opacity(0.08), lineWidth: 0.6))
            }
        } else {
            HStack(spacing: 0) {
                ForEach(Section.shown) { item in
                    Button { select(item) } label: {
                        sectionLabel(item)
                            .background(section == item ? Color.white.opacity(0.24) : .clear, in: Capsule())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(3)
            .background(.ultraThinMaterial, in: Capsule())
            .overlay(Capsule().stroke(Color.white.opacity(0.12), lineWidth: 0.6))
        }
    }

    @available(iOS 26.0, *)
    private struct SectionGlass: ViewModifier {
        let selected: Bool
        let space: Namespace.ID

        func body(content: Content) -> some View {
            if selected {
                content
                    .glassEffect(.regular.tint(Color.white.opacity(0.16)).interactive(), in: Capsule())
                    .glassEffectID("section", in: space)
            } else {
                content
            }
        }
    }

    private func sectionLabel(_ item: Section) -> some View {
        Text(item.rawValue)
            .font(.system(size: 13, weight: section == item ? .bold : .medium, design: .rounded))
            .foregroundStyle(DeskColor.nightText.color)
            .lineLimit(1)
            .minimumScaleFactor(0.72)
            .frame(maxWidth: .infinity)
            .frame(height: 36)
            .contentShape(Capsule())
    }

    private func select(_ item: Section) {
        guard section != item else { return }
        Haptics.selection()
        withAnimation(.snappy(duration: 0.28)) { section = item }
    }

    @ViewBuilder
    private var marketReadings: some View {
        MarketCrowdFeed(crowd: directory.crowd, name: directory.name) { address in
            selectedTrader = directory.top.first { $0.id == address.lowercased() }
                ?? TraderSnapshot(accountId: nil, address: address, pnl: nil, balance: nil, positions: [])
        }

        Text("\(market.symbol)-PERP, read live from Perpl")
            .font(DeskType.caption)
            .foregroundStyle(DeskColor.nightMuted.color)
            .padding(.top, 34)

        if let signals, !signals.isEmpty {
            premium(signals).padding(.top, 22)

            VStack(spacing: 10) {
                spread(signals)
                flow(signals)
                interest(signals)
            }
            .padding(.top, 12)
        } else {
            waiting.padding(.top, 30)
        }

        Text("These come from the venue's own figures — the mark against the "
             + "index, the bid against the ask, the last trade against the "
             + "middle. They describe the market, not what you should do.")
            .font(.system(size: 12, weight: .medium, design: .rounded))
            .foregroundStyle(DeskColor.nightMuted.color.opacity(0.8))
            .fixedSize(horizontal: false, vertical: true)
            .padding(.top, 26)
            .padding(.bottom, 130)
    }

    private func premium(_ signals: MarketSignals) -> some View {
        let micros = signals.premiumMicros ?? 0
        let above = micros > 0
        let tint: DeskRGB = !signals.premiumIsNotable ? DeskColor.nightMuted
            : (above ? DeskColor.rise : DeskColor.fall)

        return VStack(alignment: .leading, spacing: 0) {
            Text(signals.premiumIsNotable
                 ? (above ? "Buyers are paying above spot" : "Sellers are pushing below spot")
                 : "The perp is tracking spot")
                .font(.system(size: 20, weight: .bold, design: .rounded))
                .foregroundStyle(DeskColor.nightText.color)
                .fixedSize(horizontal: false, vertical: true)

            Text(signals.premiumIsNotable
                 ? "Holding a long here costs funding. Shorts are being paid it."
                 : "Neither side is paying much to hold a position.")
                .font(DeskType.caption)
                .foregroundStyle(DeskColor.nightMuted.color)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, 6)

            premiumBar(micros: micros, tint: tint)
                .padding(.top, 20)

            HStack {
                Text("Index")
                    .font(.system(size: 11, weight: .bold, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
                Spacer()
                Text(Self.percent(micros))
                    .font(.system(size: 15, weight: .bold, design: .rounded).monospacedDigit())
                    .foregroundStyle(tint.color)
                    .contentTransition(.numericText())
            }
            .padding(.top, 10)
        }
        .padding(18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(DeskColor.nightChip.color.opacity(0.6),
                    in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .stroke(DeskColor.nightLine.color, lineWidth: 0.5))
        .animation(.snappy(duration: 0.3), value: micros)
    }

    /// The index sits at the centre; the perp sits off it. Clamped at half a percent,
    /// which is already a large premium on a liquid market.
    private func premiumBar(micros: Int, tint: DeskRGB) -> some View {
        GeometryReader { proxy in
            let limit = 5_000.0
            let offset = max(-1, min(1, Double(micros) / limit))
            let centre = proxy.size.width / 2

            ZStack(alignment: .leading) {
                Capsule()
                    .fill(DeskColor.nightLine.color)
                    .frame(height: 3)
                    .frame(maxHeight: .infinity, alignment: .center)

                Circle()
                    .strokeBorder(DeskColor.nightMuted.color, lineWidth: 2)
                    .frame(width: 11, height: 11)
                    .position(x: centre, y: proxy.size.height / 2)

                Circle()
                    .fill(tint.color)
                    .frame(width: 13, height: 13)
                    .shadow(color: tint.color.opacity(0.8), radius: 6)
                    .position(x: centre + offset * (centre - 10), y: proxy.size.height / 2)
            }
        }
        .frame(height: 18)
        .accessibilityElement()
        .accessibilityLabel("Premium over index")
        .accessibilityValue(Self.percent(micros))
    }

    private func spread(_ signals: MarketSignals) -> some View {
        row(symbol: "arrow.left.and.right",
            title: "Spread",
            detail: signals.spreadMicros.map {
                $0 < 500 ? "Tight — cheap to get in and out" : "Wide — getting out will cost you"
            } ?? "No book to read",
            value: signals.spreadMicros.map(Self.percentUnsigned) ?? Unavailable.text,
            tint: signals.spreadMicros.map { $0 < 500 ? DeskColor.rise : DeskColor.action }
                ?? DeskColor.nightMuted)
    }

    private func flow(_ signals: MarketSignals) -> some View {
        let (detail, value, tint): (String, String, DeskRGB) = switch signals.lean {
        case .buyers: ("The last trade lifted the ask", "Buying", DeskColor.rise)
        case .sellers: ("The last trade hit the bid", "Selling", DeskColor.fall)
        case .balanced: ("Nothing decisive either way", "Balanced", DeskColor.nightMuted)
        }
        return row(symbol: "arrow.up.arrow.down", title: "Last trade",
                   detail: detail, value: value, tint: tint)
    }

    private func interest(_ signals: MarketSignals) -> some View {
        row(symbol: "chart.bar.fill",
            title: "Open interest",
            detail: signals.openInterest.map {
                $0.display(fractionDigits: 2) + " \(market.symbol) held across all positions"
            } ?? "Nothing open in this market",
            value: signals.openInterestNotional.map { "$" + $0.display(fractionDigits: 0) }
                ?? Unavailable.text,
            tint: DeskColor.nightText)
    }

    private func row(
        symbol: String, title: String, detail: String, value: String, tint: DeskRGB
    ) -> some View {
        HStack(spacing: 13) {
            Image(systemName: symbol)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(DeskColor.nightMuted.color)
                .frame(width: 34, height: 34)
                .background(Color.white.opacity(0.05), in: Circle())

            VStack(alignment: .leading, spacing: 3) {
                Text(title)
                    .font(.system(size: 15, weight: .bold, design: .rounded))
                    .foregroundStyle(DeskColor.nightText.color)
                Text(detail)
                    .font(.system(size: 12, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
                    .fixedSize(horizontal: false, vertical: true)
            }

            Spacer(minLength: 8)

            Text(value)
                .font(.system(size: 14, weight: .bold, design: .rounded).monospacedDigit())
                .foregroundStyle(tint.color)
                .contentTransition(.numericText())
        }
        .padding(14)
        .background(DeskColor.nightChip.color.opacity(0.45),
                    in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .stroke(DeskColor.nightLine.color, lineWidth: 0.5))
        .accessibilityElement(children: .combine)
    }

    private var waiting: some View {
        VStack(alignment: .leading, spacing: 14) {
            ForEach(0..<4, id: \.self) { index in
                SkeletonRow(widthFraction: [0.9, 0.55, 0.75, 0.45][index])
            }
        }
        .padding(18)
        .background(DeskColor.nightChip.color.opacity(0.45),
                    in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    }

    static func percent(_ micros: Int) -> String {
        let sign = micros < 0 ? Direction.minus : "+"
        return sign + percentUnsigned(abs(micros))
    }

    static func percentUnsigned(_ micros: Int) -> String {
        "\(abs(micros) / 10_000).\(String(format: "%02d", (abs(micros) % 10_000) / 100))%"
    }
}
