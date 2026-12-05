import DeskFlow
import DeskUI
import SwiftUI

struct TradingShell: View {
    let model: AppModel

    @State private var market: MarketModel
    @State private var copier: CopyTrader
    @State private var glances = HomeGlancePublisher()
    @State private var opensTopTraders = false
    /// The model's session, never a new one: `openDesk` gives the enrolled key to `model.trading`,
    /// and a session created here would never have been given a key.
    private var session: TradingSession { model.trading }
    @State private var tab: Destination
    @State private var showsAccount = false
    @State private var showsMenu = false
    @State private var showsFunding = false
    @State private var showsSetup = false
    @State private var showsWithdraw = false
    @State private var showsReceive = false
    @State private var showsNetwork = false
    @State private var showsSwap = false
    @State private var showsActivity = false
    @State private var fillConfirmation: String?
    @State private var profilePhoto: UIImage?

    enum Destination: Hashable {
        case home, signals, perps, markets, search
    }

    init(model: AppModel) {
        self.model = model
        _market = State(initialValue: MarketModel(network: model.network))
        _copier = State(initialValue: CopyTrader(network: model.network))
        _tab = State(initialValue: Self.startingTab())
    }

    private static func startingTab() -> Destination {
        #if DEBUG
        let arguments = ProcessInfo.processInfo.arguments
        if arguments.contains("signals") || arguments.contains("signal-detail") || arguments.contains("watchlist") { return .signals }
        if arguments.contains("search") { return .search }
        if arguments.contains("-open-markets") { return .markets }
        if arguments.contains("home") || arguments.contains("home-setup") { return .home }
        #endif
        return .perps
    }

    var body: some View {
        TabView(selection: $tab) {
            Tab("Home", image: TabGlyph.home.name(selected: tab == .perps), value: .perps) {
                MarketScreen(
                    model: model, market: market, session: session, copier: copier,
                    onOrderFilled: orderFilled,
                    onOpenTraders: { tab = .signals },
                    onOpenTopTraders: { opensTopTraders = true; tab = .signals },
                    onFund: { if model.hasTradingAccount { showsFunding = true } else { showsSetup = true } },
                    onOpenPerps: { MarketsSegmentRequest.shared.pending = .perps; tab = .markets },
                    onMenu: { showsMenu = true })
            }

            Tab("Markets", image: TabGlyph.markets.name(selected: tab == .markets), value: .markets) {
                MarketsScreen(
                    model: model, market: market, session: session,
                    onOrderFilled: orderFilled,
                    onFund: { if model.hasTradingAccount { showsFunding = true } else { showsSetup = true } },
                    onProfile: { tab = .home })
            }

            Tab("Signals", image: TabGlyph.signals.name(selected: tab == .signals), value: .signals) {
                SignalsScreen(
                    model: model, market: market, session: session, copier: copier,
                    onOrderFilled: orderFilled, opensTop: $opensTopTraders)
            }

            Tab(value: .home) {
                NavigationStack {
                HomeScreen(
                    model: model,
                    market: market,
                    onTrade: { tab = .perps },
                    onFund: { if model.hasTradingAccount { showsFunding = true } else { showsSetup = true } },
                    onSetup: { showsSetup = true },
                    onWithdraw: { showsWithdraw = true },
                    onReceive: { showsReceive = true },
                    onNetwork: { showsNetwork = true },
                    onFollowing: { tab = .signals },
                    onActivity: { showsActivity = true },
                    onSpot: { tab = .search },
                    onSwap: { showsSwap = true },
                    onAccount: { showsAccount = true },
                    isActive: tab == .home)
                }
            } label: {
                Label { Text("Profile") } icon: { profileIcon }
            }

            Tab("Search", image: TabGlyph.search.name(selected: tab == .search), value: .search, role: .search) {
                MarketSearchScreen(
                    model: model, market: market, session: session,
                    onOrderFilled: orderFilled,
                    onOpenTopTraders: { opensTopTraders = true; tab = .signals },
                    isActive: tab == .search)
            }
        }
        .modifier(SearchOpensOnSelection())
        .overlay { DeskMenuDrawer(model: model, isOpen: $showsMenu, onAction: menuAction) }
        .tint(.white)
        .onChange(of: tab) { _, _ in Haptics.selection() }
        .onChange(of: TokenOpenRequest.shared.pending) { _, target in if target != nil { tab = .search } }
        .onChange(of: MarketOpenRequest.shared.pending) { _, symbol in if symbol != nil { tab = .perps } }
        .onChange(of: FeedOpenRequest.shared.pending, initial: true) { _, owner in if owner != nil { tab = .signals } }
        .sheet(isPresented: $showsAccount) {
            AccountScreen(model: model)
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showsFunding) { AddFundsSheet(model: model) }
        .sheet(isPresented: $showsReceive) { AddFundsSheet(model: model, start: .receive) }
        .sheet(isPresented: $showsNetwork) {
            NetworkSheet(model: model)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
        #if DEBUG
        .task {
            let arguments = ProcessInfo.processInfo.arguments
            if arguments.contains("-open-activity") { showsActivity = true }
            if arguments.contains("-open-settings") { showsAccount = true }
            if arguments.contains("-open-menu") { showsMenu = true }
            if let index = arguments.firstIndex(of: "-menu-pick"), index + 1 < arguments.count {
                let picks: [String: DeskMenuAction] = ["profile": .profile, "top": .topTraders, "copy": .copyTrading, "perps": .perps,
                                                       "predictions": .predictions, "updown": .upDown, "activity": .activity, "settings": .settings]
                if let pick = picks[arguments[index + 1]] {
                    try? await Task.sleep(for: .seconds(3))
                    menuAction(pick)
                }
            }
            if arguments.contains("-open-withdraw") { showsWithdraw = true }
            if arguments.contains("-open-funds") { showsFunding = true }
            if arguments.contains("-open-receive") { showsReceive = true }
            if arguments.contains("-open-network") { showsNetwork = true }
            if arguments.contains("-open-swap") { showsSwap = true }
        }
        #endif
        .sheet(isPresented: $showsSwap) {
            SwapSheet(model: model) { showsSwap = false }
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showsActivity) {
            ActivityScreen(model: model)
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showsWithdraw) {
            SendSheet(model: model, title: "Withdraw") { showsWithdraw = false }
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showsSetup) { AddFundsSheet(model: model) }
        .task { market.start() }
        .task(id: model.address) { await TrackedSync.restore(model: model) }
        .modifier(SocialShellLinks(model: model) { closeSheets() })
        .task {
            // A bank transfer lands on its own time: followed here so it shows up with Add funds closed.
            BankDeposits.shared.onArrived = { transfer in
                toast("\(Naira.text(transfer.naira)) from your bank arrived")
            }
            await BankDeposits.shared.keepFollowing(model: model)
        }
        .task(id: IdentityDirectory.shared.identity(for: model.address?.checksummed ?? "")?.avatarURL) {
            let url = IdentityDirectory.shared.identity(for: model.address?.checksummed ?? "")?.avatarURL
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("-tab-persona") { return }
            #endif
            profilePhoto = if let url { await ImageStore.shared.image(for: url) } else { nil }
        }
        .task {
            while !Task.isCancelled {
                glances.publish(model: model, market: market)
                try? await Task.sleep(for: .seconds(5))
            }
        }
        .task {
            copier.onEvent = { message in toast(message) }
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("-copy-demo") { copier.seedForReview() }
            // End-to-end runs: follow one trader, live, with small rules, and nobody else.
            let arguments = ProcessInfo.processInfo.arguments
            if let index = arguments.firstIndex(of: "-copy-follow"), index + 1 < arguments.count {
                for trader in copier.traders { copier.stop(trader.address) }
                copier.start(arguments[index + 1], rules: CopyRules(mode: .live, marginPerTrade: 10, maxLeverage: 5, stopLossPercent: 25))
            }
            #endif
            await copier.run(model: model, market: market, session: session)
        }
        .onChange(of: TradeAlerts.shared.opened, initial: true) { _, opened in
            guard opened != nil else { return }
            closeSheets()
            tab = .signals
        }
        .onChange(of: TradeAlerts.shared.openedTrader, initial: true) { _, trader in
            guard trader != nil else { return }
            closeSheets()
            tab = .signals
        }
        .onChange(of: TradeAlerts.shared.opensProfile, initial: true) { _, opens in
            guard opens else { return }
            TradeAlerts.shared.opensProfile = false
            closeSheets()
            tab = .home
            Task { await model.refreshBalances() }
        }
        #if DEBUG
        .task {
            let arguments = ProcessInfo.processInfo.arguments
            guard arguments.contains("-alert-demo") || arguments.contains("-alert-copy-demo") else { return }
            try? await Task.sleep(for: .seconds(1))
            TradeAlerts.shared.openedToCopy = arguments.contains("-alert-copy-demo")
            TradeAlerts.shared.opened = TradeAlert(
                event: .opened, trader: "0x95D2602d30DA1179fd13274839e60345857ca648", market: "ETH", side: "long",
                leverage: 4, entry: "1847.99", value: "12236.1", observedAt: .now.addingTimeInterval(-95))
        }
        #endif
        .onAppear {
            let session = session
            let network = market.network
            market.onHeadBlock = { [weak session] block in
                guard let session, session.network == network else { return }
                session.noteHeadBlock(block)
            }
            if market.headBlock > 0, session.network == network { session.noteHeadBlock(market.headBlock) }
        }
        .onDisappear {
            market.onHeadBlock = nil
            market.stop()
        }
        .overlay(alignment: .top) {
            VStack(spacing: 8) {
                if !Connectivity.shared.isOnline {
                    Label("Offline · showing saved data", systemImage: "wifi.slash")
                        .font(.system(size: 12, weight: .bold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                        .padding(.horizontal, 14)
                        .frame(height: 36)
                        .background(.ultraThinMaterial, in: Capsule())
                        .overlay(Capsule().stroke(Color.white.opacity(0.12), lineWidth: 0.5))
                        .transition(.move(edge: .top).combined(with: .opacity))
                }
                if let fillConfirmation {
                    Label(fillConfirmation, systemImage: "checkmark.circle.fill")
                        .font(.system(size: 14, weight: .bold, design: .rounded))
                        .foregroundStyle(.black)
                        .padding(.horizontal, 16)
                        .frame(height: 44)
                        .background(DeskColor.rise.color, in: Capsule())
                        .shadow(color: .black.opacity(0.35), radius: 14, y: 6)
                        .transition(.move(edge: .top).combined(with: .opacity))
                }
            }
            .padding(.top, 8)
        }
        .animation(.snappy(duration: 0.28), value: fillConfirmation)
        .animation(.snappy(duration: 0.28), value: Connectivity.shared.isOnline)
    }

    private var profileIcon: Image {
        let address = model.address?.checksummed ?? ""
        if let face = ProfileTabFace.image(address: address, photo: profilePhoto, selected: tab == .home) {
            return Image(uiImage: face)
        }
        return Image(TabGlyph.person.name(selected: tab == .home))
    }

    private func menuAction(_ action: DeskMenuAction) {
        switch action {
        case .profile: tab = .home
        case .topTraders: opensTopTraders = true; tab = .signals
        case .copyTrading: DeskMenuLinks.shared.opensFollowing = true; tab = .signals
        case .perps: MarketsSegmentRequest.shared.pending = .perps; tab = .markets
        case .predictions: MarketsSegmentRequest.shared.pending = .predict; tab = .markets
        case .upDown: DeskMenuLinks.shared.opensUpDown = true; tab = .perps
        case .messages: DeskMenuLinks.shared.messages?()
        case .activity: showsActivity = true
        case .settings: showsAccount = true
        case .support:
            if let url = URL(string: "mailto:olien@frankolien.com") { UIApplication.shared.open(url) }
        }
    }

    private func closeSheets() {
        showsAccount = false
        showsFunding = false
        showsNetwork = false
        showsActivity = false
        showsWithdraw = false
    }

    private func orderFilled(_ side: Direction, _ symbol: String) {
        tab = .perps
        let said = session.lastFillSentence
        session.lastFillSentence = nil
        toast(said.flatMap { $0 == "Filled" ? nil : "\(side.word()) · \($0)" } ?? "\(side.word()) \(symbol) filled")
    }

    private func toast(_ message: String) {
        fillConfirmation = message
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(2.4))
            guard fillConfirmation == message else { return }
            fillConfirmation = nil
        }
    }
}

/// Since iOS 27 a search tab only stands apart from the others, as its own round button, when
/// choosing it opens straight into the search field; otherwise it sits in the bar as a fifth tab.
private struct SearchOpensOnSelection: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content.tabViewSearchActivation(.searchTabSelection)
        } else {
            content
        }
    }
}
