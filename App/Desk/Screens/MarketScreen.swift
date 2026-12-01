import DeskPerpl
import DeskMoney
import DeskUI
import SwiftUI

struct MarketScreen: View {
    let model: AppModel
    let market: MarketModel
    let session: TradingSession
    let copier: CopyTrader
    let onOrderFilled: (Direction, String) -> Void
    var onOpenTraders: () -> Void = {}
    var onOpenTopTraders: () -> Void = {}
    var onFund: () -> Void = {}
    var onOpenPerps: () -> Void = {}

    @State fileprivate var showsMarket = false
    @State private var openPhoenix: String?
    @State private var openJupiter: String?
    @State private var board = BoardModel()
    @State private var openEvent: BoardEvent?
    /// The whole board, opened as a sheet, narrowed to where the person came from.
    @State private var boardSheet: BoardEntry?
    @State private var boardPick: BoardScreen.Pick?
    @State private var showsUpDown = false
    @State private var selectedTrader: TraderSnapshot?
    @State private var openToken: TokenOpenRequest.Target?
    /// A top trader who isn't on Perpl, opened as a wallet profile.
    @State private var openWallet: String?
    @State private var directory = TraderDirectory()
    @State private var spot = SpotHoldingsModel()

    /// Bumped by the -explore-scrolled launch flag, to bring the perps cards into view for screenshots.
    @State private var jumpToExplore = 0

    var body: some View {
        NavigationStack {
            ZStack(alignment: .top) {
                Color.black.ignoresSafeArea()
                DeskAurora().ignoresSafeArea()

                // Each section pads itself so the card strips can run edge to edge;
                // a negative padding would widen the page and let it drag sideways.
                ScrollViewReader { reader in
                ScrollView(showsIndicators: false) {
                    VStack(alignment: .leading, spacing: 10) {
                        header.padding(.horizontal, 16)
                        // Kept short on purpose: coins, the full lists, the watchlist and top
                        // traders each have their own tab.
                        if !Self.tradersOnly {
                            hotPredictions.padding(.top, 14)
                            HomePerpsShelf(market: market, onSeeAll: onOpenPerps, onOpen: open(listing:))
                                .padding(.top, 28).id("explore")
                        }
                        liveTrades.padding(.top, 32).padding(.horizontal, 16)
                    }
                    .padding(.top, 8)
                    .padding(.bottom, 116)
                    // Pinned to the scroll view's own width: a child a third of a point wider
                    // (a price that rounds up, a strip that measures early) would otherwise widen
                    // the page and let the whole thing be dragged sideways now and then.
                    .containerRelativeFrame(.horizontal)
                    #if DEBUG
                    .onGeometryChange(for: CGFloat.self, of: { $0.size.width }) { width in
                        if ProcessInfo.processInfo.arguments.contains("-width-probe") { print("home-content-width \(width) screen \(UIScreen.main.bounds.width)") }
                    }
                    #endif
                }
                .refreshable {
                    async let markets: Void = market.refreshNow()
                    async let top: Void = directory.refreshTop()
                    async let perps: Void = PerpsAll.shared.load()
                    _ = await (markets, top, perps)
                }
                .onChange(of: jumpToExplore) { reader.scrollTo("explore", anchor: .top) }
                }
            }
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(isPresented: $showsMarket) {
                PerpDetailScreen(
                    model: model, market: market, session: session,
                    onOrderFilled: { side, symbol in
                        showsMarket = false
                        onOrderFilled(side, symbol)
                    })
                    .toolbar(.hidden, for: .tabBar)
            }
            .sheet(item: $selectedTrader) { trader in
                TraderProfileScreen(initial: trader, directory: directory, copier: copier, asSheet: true) { position in
                    selectedTrader = nil
                    // The sheet has to be gone before the market can be pushed under it.
                    Task { try? await Task.sleep(for: .milliseconds(550)); open(symbol: position.market) }
                }
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
            }
            .navigationDestination(item: $openToken) { target in
                SpotTokenPage(target: target, model: model)
                    .toolbar(.hidden, for: .tabBar)
            }
            .navigationDestination(item: $openEvent) { event in BoardEventScreen(summary: event, app: model) }
            .sheet(item: $boardSheet) { entry in
                BoardScreen(app: model, board: board, filter: entry.filter)
                    .presentationDetents([.large])
                    .presentationDragIndicator(.visible)
            }
            .sheet(item: $boardPick) { pick in
                BetTicketSheet(app: model, ticket: BetTicket(event: pick.event, option: pick.option), first: pick.option.side == 0)
                    .presentationDragIndicator(.visible)
            }
            .navigationDestination(item: $openWallet) { address in
                TrackedWalletProfile(address: address, model: model)
                    .toolbar(.hidden, for: .tabBar)
            }
            .navigationDestination(isPresented: $showsUpDown) { UpDownScreen(app: model) }
            .navigationDestination(item: $openPhoenix) { symbol in PhoenixPerpScreen(app: model, symbol: symbol) }
            .navigationDestination(item: $openJupiter) { symbol in SolanaPerpDetailScreen(app: model, symbol: symbol) }
            .task {
                await board.loadTop()
                while !Task.isCancelled {
                    await board.load(BoardFilter())
                    try? await Task.sleep(for: .seconds(30))
                }
            }
            .task(id: model.address) { await PredictionsAccount.shared.keepFresh(wallet: model.address?.checksummed, model: model) }
            .task { await directory.run() }
            .task(id: model.address) { if Showcase.spotTrading { await spot.run(for: model.address) } }
            .task { await openRequestedMarket() }
            .onChange(of: MarketOpenRequest.shared.pending) { _, symbol in if symbol != nil { Task { await openRequestedMarket() } } }
            #if DEBUG
            .task { if ProcessInfo.processInfo.arguments.contains("-price-demo") { MarketOpenRequest.shared.open("ETH") } }
            .task {
                let arguments = ProcessInfo.processInfo.arguments
                if let index = arguments.firstIndex(of: "-open-market"), index + 1 < arguments.count { MarketOpenRequest.shared.open(arguments[index + 1]) }
                if let index = arguments.firstIndex(of: "-open-token"), index + 2 < arguments.count {
                    TokenOpenRequest.shared.open(.init(chainIndex: arguments[index + 1], contract: arguments[index + 2]))
                }
            }
            .task { if ProcessInfo.processInfo.arguments.contains("-crowd-demo") { directory.seedCrowdForReview() } }
            .task {
                let arguments = ProcessInfo.processInfo.arguments
                if let index = arguments.firstIndex(of: "-open-wallet"), index + 1 < arguments.count { openWallet = arguments[index + 1] }
            }
            .task {
                let arguments = ProcessInfo.processInfo.arguments
                if arguments.contains("-explore-scrolled") {
                    try? await Task.sleep(for: .seconds(6))
                    jumpToExplore += 1
                }
                // The perps cards' two taps, for checking where they land.
                if arguments.contains("-home-perps-all") {
                    try? await Task.sleep(for: .seconds(4))
                    onOpenPerps()
                }
                if let index = arguments.firstIndex(of: "-home-perps-open"), index + 1 < arguments.count {
                    while PerpsAll.shared.listings.isEmpty { try? await Task.sleep(for: .milliseconds(300)) }
                    if let listing = PerpsAll.shared.listing(arguments[index + 1]) { open(listing: listing) }
                }
                if arguments.contains("-open-updown") { showsUpDown = true }
                if arguments.contains("-open-board") {
                    var filter = BoardFilter()
                    if arguments.contains("-board-sports") { filter.category = "sports" }
                    if let index = arguments.firstIndex(of: "-board-sport"), index + 1 < arguments.count { filter.category = "sports"; filter.sport = arguments[index + 1] }
                    if arguments.contains("-board-live") { filter.liveOnly = true }
                    boardSheet = BoardEntry(filter: filter)
                }
                guard arguments.contains("-open-prediction") else { return }
                while board.pages[BoardFilter()] == nil { try? await Task.sleep(for: .milliseconds(300)) }
                let events = board.pages[BoardFilter()]?.events ?? []
                openEvent = arguments.contains("-prediction-question") ? events.first { !$0.isGame } : events.first { $0.isGame } ?? events.first
            }
            .task {
                let arguments = ProcessInfo.processInfo.arguments
                guard arguments.contains("-open-ticket") || arguments.contains("-open-studio") || arguments.contains("-open-detail") else { return }
                while market.allMarkets.isEmpty { try? await Task.sleep(for: .milliseconds(300)) }
                guard let first = market.allMarkets.first else { return }
                market.select(first)
                await session.selectMarket(first)
                showsMarket = true
            }
            #endif
        }
    }

    private static var tradersOnly: Bool {
        #if DEBUG
        ProcessInfo.processInfo.arguments.contains("-trade-traders")
        #else
        false
        #endif
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 14) {
            DeskBrandMark(size: 28)
                .frame(height: 36, alignment: .leading)
            HStack(alignment: .top, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    if model.hasTradingAccount {
                        HStack(alignment: .center, spacing: 9) {
                            TokenLogo(asset: .ausd, size: 30)
                            AmountText(everything.map { DisplayCurrency.shared.format($0) } ?? model.collateral.value?.display() ?? Unavailable.text, size: 38)
                        }
                        .frame(height: 44)
                        HStack(spacing: 6) {
                            if let pnl = openPnL {
                                Text((pnl < 0 ? "▼ −" : "▲ +") + DisplayCurrency.shared.format(abs(pnl)))
                                    .font(.system(size: 13, weight: .bold, design: .rounded).monospacedDigit())
                                    .foregroundStyle((pnl < 0 ? DeskColor.fall : DeskColor.rise).color)
                                Text("open ·")
                                    .font(.system(size: 13, weight: .medium, design: .rounded))
                                    .foregroundStyle(DeskColor.nightMuted.color)
                            }
                            Text("\(model.collateral.value?.display() ?? Unavailable.text) available to trade")
                                .font(.system(size: 13, weight: .medium, design: .rounded).monospacedDigit())
                                .foregroundStyle(DeskColor.nightMuted.color)
                                .lineLimit(1)
                                .minimumScaleFactor(0.8)
                        }
                    } else {
                        HStack(alignment: .center, spacing: 9) {
                            TokenLogo(asset: .ausd, size: 30)
                            AmountText(model.walletAUSD.value?.display() ?? "0.00", size: 38)
                        }
                        .frame(height: 44)
                        Text(walletCaption)
                            .font(.system(size: 13, weight: .medium, design: .rounded).monospacedDigit())
                            .foregroundStyle(DeskColor.nightMuted.color)
                    }
                }
                Spacer(minLength: 8)
                Button(action: onFund) {
                    Text("Add money")
                        .font(.system(size: 14, weight: .bold, design: .rounded))
                        .foregroundStyle(DeskColor.night.color)
                        .padding(.horizontal, 16)
                        .frame(height: 38)
                        .background(DeskColor.nightText.color, in: Capsule())
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .frame(height: 44)
            }
        }
    }

    /// Everything the wallet is worth through Desk: the desk, the AUSD beside it, the tokens
    /// bought here, and what the open perps are up or down right now.
    private var everything: Double? {
        let tokens = spot.holdings.compactMap(\.value).reduce(0, +)
        return PositionContext.worth(model: model, market: market, tokensUSD: tokens).map { Double($0.raw) / 1_000_000 }
    }

    /// Open perps' unrealised PnL plus what the tokens have done since they were bought.
    private var openPnL: Double? {
        let perps = PositionContext.totalPnL(PositionContext.all(model: model, market: market)).map { Double($0.raw) / 1_000_000 }
        let tokens = spot.holdings.compactMap { holding -> Double? in
            guard let value = holding.value, let paid = holding.purchase.paidUSD else { return nil }
            return value - paid
        }
        guard perps != nil || !tokens.isEmpty else { return nil }
        return (perps ?? 0) + tokens.reduce(0, +)
    }

    private var walletCaption: String {
        if model.hasDesk.value == true { return "In wallet · reconnect your desk to trade" }
        if let short = model.ausdShortfall {
            return short == model.minimumToOpenDesk
                ? "In wallet · $\(model.minimumToOpenDesk.display(fractionDigits: 0)) opens a desk"
                : "In wallet · \(short.display()) more opens a desk"
        }
        return "In wallet · ready to open your desk"
    }

    /// What people are betting on today, as a strip of cards.
    private var hotPredictions: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button { boardSheet = BoardEntry(filter: BoardFilter()) } label: {
                HStack(alignment: .firstTextBaseline) {
                    VStack(alignment: .leading, spacing: 1) {
                        sectionTitle("Predictions")
                        Text("Sports, crypto, politics: most traded today")
                            .font(.system(size: 13, weight: .medium, design: .rounded))
                            .foregroundStyle(DeskColor.nightMuted.color)
                    }
                    Spacer()
                    Image(systemName: "chevron.right")
                        .font(.system(size: 14, weight: .bold))
                        .foregroundStyle(DeskColor.nightMuted.color)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.horizontal, 16)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 10) {
                    Button { showsUpDown = true } label: { UpDownEntryCard() }
                        .buttonStyle(.plain)
                    if let events = board.pages[BoardFilter()]?.events, !events.isEmpty {
                        ForEach(events.prefix(8)) { event in
                            Button { openEvent = event } label: { BoardHotCard(event: event) }
                                .buttonStyle(.plain)
                        }
                    } else {
                        ForEach(0..<2, id: \.self) { _ in hotPlaceholder }
                    }
                }
                .padding(.horizontal, 16)
            }
            if !board.top.isEmpty {
                BoardTopCategories(ranks: board.top) { rank in
                    boardSheet = BoardEntry(filter: BoardFilter(category: rank?.id ?? "all"))
                }
                .padding(.horizontal, 16)
            }
        }
    }

    private var hotPlaceholder: some View {
        RoundedRectangle(cornerRadius: 22, style: .continuous)
            .fill(Color.white.opacity(0.05))
            .frame(width: 262, height: 108)
    }

    private func placeholderRows(_ count: Int) -> some View {
        VStack(spacing: 8) {
            ForEach(0..<count, id: \.self) { _ in
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .fill(Color.white.opacity(0.05))
                    .frame(height: 54)
            }
        }
    }

    private var liveRows: [(trader: TraderSnapshot, position: TraderPosition)] {
        directory.top.compactMap { trader in
            trader.positions.max { (Double($0.value) ?? 0) < (Double($1.value) ?? 0) }.map { (trader, $0) }
        }
        .prefix(5).map { $0 }
    }

    private var liveTrades: some View {
        VStack(alignment: .leading, spacing: 4) {
            sectionLink("Live Trades", action: onOpenTraders)
            Text("Top traders' open positions")
                .font(.system(size: 13, weight: .medium, design: .rounded))
                .foregroundStyle(DeskColor.nightMuted.color)
            if liveRows.isEmpty {
                placeholderRows(3).padding(.top, 10)
            } else {
                VStack(spacing: 0) {
                    ForEach(Array(liveRows.enumerated()), id: \.element.trader.id) { index, row in
                        Button { selectedTrader = row.trader } label: {
                            LiveTradeRow(trader: row.trader, position: row.position,
                                         name: directory.name(for: row.trader.address),
                                         record: directory.records[row.trader.id],
                                         isLast: index == liveRows.count - 1)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.top, 4)
            }
        }
    }

    private func sectionTitle(_ text: String) -> some View {
        Text(text)
            .font(.system(size: 20, weight: .bold, design: .rounded))
            .foregroundStyle(DeskColor.nightText.color)
    }

    private func sectionLink(_ text: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 6) {
                sectionTitle(text)
                Image(systemName: "chevron.right")
                    .font(.system(size: 13, weight: .bold))
                    .foregroundStyle(DeskColor.nightMuted.color)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func open(listing: PerpListing) {
        switch listing.venue {
        case .jupiter: openJupiter = listing.venueSymbol
        case .phoenix: openPhoenix = listing.venueSymbol
        case .perpl:
            if let item = market.allMarkets.first(where: { $0.symbol.uppercased() == listing.venueSymbol.uppercased() }) { open(item) }
        }
    }

    private func open(_ item: Market) {
        market.select(item)
        Task {
            await session.selectMarket(item)
            showsMarket = true
        }
    }

    private func open(symbol: String) {
        guard let found = market.allMarkets.first(where: { $0.symbol.caseInsensitiveCompare(symbol) == .orderedSame }) else { return }
        open(found)
    }
}

private struct HotMarketCard: View {
    let crowd: MarketCrowd
    let market: Market
    let model: MarketModel

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                MarketTokenLogo(symbol: market.symbol, size: 34)
                VStack(alignment: .leading, spacing: 1) {
                    Text(market.symbol)
                        .font(.system(size: 16, weight: .bold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                    Text("\(TraderFormat.compact(crowd.total)) open")
                        .font(.system(size: 13, weight: .medium, design: .rounded).monospacedDigit())
                        .foregroundStyle(DeskColor.nightMuted.color)
                }
                Spacer(minLength: 8)
                if let change = model.changePercent(for: market) {
                    Text(String(format: "%+.2f%%", change))
                        .font(.system(size: 12, weight: .bold, design: .rounded).monospacedDigit())
                        .foregroundStyle(change >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
                        .padding(.horizontal, 8)
                        .frame(height: 24)
                        .background((change >= 0 ? DeskColor.rise : DeskColor.fall).color.opacity(0.14), in: Capsule())
                }
            }
            Rectangle().fill(Color.white.opacity(0.08)).frame(height: 0.5).padding(.vertical, 10)
            HStack(spacing: 6) {
                Circle().fill(DeskColor.rise.color).frame(width: 5, height: 5)
                Text("**\(crowd.traders)** \(crowd.traders == 1 ? "trader" : "traders")")
                    .font(.system(size: 13, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
                if let share = crowd.longShare {
                    let percent = Int((max(share, 1 - share) * 100).rounded())
                    Text(percent == 50 ? "· split evenly" : "· \(percent)% \(share >= 0.5 ? "long" : "short")")
                        .font(.system(size: 13, weight: .medium, design: .rounded))
                        .foregroundStyle(DeskColor.nightMuted.color)
                }
                Spacer(minLength: 4)
                if let biggest = crowd.biggest?.address {
                    TraderAvatar(address: biggest, size: 22)
                }
            }
        }
        .padding(14)
        .frame(width: 262)
        .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 22, style: .continuous).stroke(Color.white.opacity(0.07), lineWidth: 0.5))
        .contentShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
    }
}

struct PerpMarketRow: View {
    let market: Market
    let model: MarketModel

    private var volume: String {
        let value = Double(market.state.dailyVolumeRaw) / 1_000_000
        return value > 0 ? "\(TraderFormat.compact(value)) Vol" : "—"
    }

    var body: some View {
        HStack(spacing: 12) {
            MarketTokenLogo(symbol: market.symbol, size: 38, venue: true)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(market.symbol)
                        .font(.system(size: 16, weight: .bold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                    Text("\(market.config.maxLeverage)x")
                        .font(.system(size: 11, weight: .bold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Color.white.opacity(0.1), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                Text(volume)
                    .font(.system(size: 13, weight: .medium, design: .rounded).monospacedDigit())
                    .foregroundStyle(DeskColor.nightMuted.color)
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 3) {
                let price = model.liveText(for: market)
                TickText(text: price == "—" ? "—" : "$" + price, value: model.liveValue(for: market),
                         font: .system(size: 16, weight: .bold, design: .rounded).monospacedDigit())
                let change = model.changePercent(for: market)
                Text(change.map { String(format: "%+.2f%%", $0) } ?? "—")
                    .font(.system(size: 13, weight: .semibold, design: .rounded).monospacedDigit())
                    .foregroundStyle((change ?? 0) >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
            }
        }
        .frame(height: 60)
        .contentShape(Rectangle())
    }
}

private struct LiveTradeRow: View {
    let trader: TraderSnapshot
    let position: TraderPosition
    let name: String
    let record: TraderRecord?
    let isLast: Bool

    var body: some View {
        HStack(spacing: 12) {
            TraderAvatar(address: trader.address, size: 36)
                .overlay(alignment: .bottomTrailing) {
                    MarketTokenLogo(symbol: position.market, size: 16)
                        .overlay(Circle().stroke(Color.black, lineWidth: 2))
                        .offset(x: 3, y: 3)
                }
            VStack(alignment: .leading, spacing: 3) {
                Text(name)
                    .font(.system(size: 16, weight: .bold, design: .rounded))
                    .foregroundStyle(DeskColor.nightText.color)
                    .lineLimit(1)
                HStack(spacing: 5) {
                    Text(position.market)
                        .foregroundStyle(DeskColor.nightText.color.opacity(0.85))
                    Text("\(TraderFormat.leverage(position.leverage)) \(position.isLong ? "Long" : "Short") · \(TraderFormat.compact(Double(position.value)))")
                        .foregroundStyle(DeskColor.nightMuted.color)
                }
                .font(.system(size: 13, weight: .medium, design: .rounded).monospacedDigit())
                .lineLimit(1)
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 2) {
                if let rate = record?.winRate {
                    Text("\(Int((rate * 100).rounded()))%")
                        .font(.system(size: 16, weight: .bold, design: .rounded).monospacedDigit())
                        .foregroundStyle(rate >= 0.6 ? DeskColor.rise.color : DeskColor.nightText.color)
                    Text("Win rate")
                        .font(.system(size: 11, weight: .medium, design: .rounded))
                        .foregroundStyle(DeskColor.nightMuted.color)
                } else {
                    Text(TraderFormat.compact(Double(position.pnl), signed: true))
                        .font(.system(size: 16, weight: .bold, design: .rounded).monospacedDigit())
                        .foregroundStyle((position.isProfit ? DeskColor.rise : DeskColor.fall).color)
                    Text("Open PnL")
                        .font(.system(size: 11, weight: .medium, design: .rounded))
                        .foregroundStyle(DeskColor.nightMuted.color)
                }
            }
        }
        .padding(.vertical, 9)
        .overlay(alignment: .bottom) {
            if !isLast { Rectangle().fill(Color.white.opacity(0.07)).frame(height: 0.5).padding(.leading, 48) }
        }
        .contentShape(Rectangle())
    }
}

private struct TopTraderRow: View {
    let trader: TraderSnapshot
    let rank: Int
    let name: String
    let record: TraderRecord?
    let isFollowed: Bool
    let isLast: Bool
    /// Said in place of the score and positions, for a trader Desk reads elsewhere.
    var caption: String? = nil

    private var detail: String {
        if let caption { return caption }
        var parts: [String] = []
        if let score = record?.score { parts.append("Score \(score)") }
        let count = trader.positions.count
        parts.append("\(count) \(count == 1 ? "position" : "positions")")
        return parts.joined(separator: " · ")
    }

    private var returnText: String? {
        guard let pnl = trader.pnl.flatMap(Double.init), let portfolio = trader.portfolio, portfolio - pnl > 0 else { return nil }
        return String(format: "%+.0f%%", pnl / (portfolio - pnl) * 100)
    }

    var body: some View {
        HStack(spacing: 12) {
            TraderAvatar(address: trader.address, size: 36)
                .overlay(alignment: .bottomTrailing) {
                    if rank <= 3 {
                        Text("\(rank)")
                            .font(.system(size: 9, weight: .heavy, design: .rounded))
                            .foregroundStyle(DeskColor.night.color)
                            .frame(width: 15, height: 15)
                            .background(DeskColor.action.color, in: Circle())
                            .overlay(Circle().stroke(Color.black, lineWidth: 2))
                            .offset(x: 3, y: 3)
                    }
                }
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(name)
                        .font(.system(size: 16, weight: .bold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                        .lineLimit(1)
                    if isFollowed {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.system(size: 12))
                            .foregroundStyle(DeskColor.nightMuted.color)
                    }
                }
                Text(detail)
                    .font(.system(size: 13, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 2) {
                Text(TraderFormat.compact(trader.pnl.flatMap(Double.init), signed: true))
                    .font(.system(size: 16, weight: .bold, design: .rounded).monospacedDigit())
                    .foregroundStyle((trader.isProfit ? DeskColor.rise : DeskColor.fall).color)
                if let returnText {
                    Text(returnText)
                        .font(.system(size: 11, weight: .medium, design: .rounded).monospacedDigit())
                        .foregroundStyle(DeskColor.nightMuted.color)
                }
            }
        }
        .padding(.vertical, 9)
        .overlay(alignment: .bottom) {
            if !isLast { Rectangle().fill(Color.white.opacity(0.07)).frame(height: 0.5).padding(.leading, 48) }
        }
        .contentShape(Rectangle())
    }
}

struct PerpDetailScreen: View {
    let model: AppModel
    let market: MarketModel
    /// Handed down rather than rebuilt: an order outlives the sheet that sent it, and a
    /// session created per presentation would lose the answer.
    let session: TradingSession
    let onOrderFilled: (Direction, String) -> Void

    private enum Tab: String, CaseIterable { case book = "Book", holders = "Holders", about = "About" }

    @Environment(\.dismiss) private var dismiss
    @State private var ticket: Direction?
    @State private var showsSetup = false
    @State private var pendingSide: Direction?
    @State private var tab: Tab = .book
    @State private var holders = MarketHoldersModel()
    @State private var directory = TraderDirectory()
    @State private var openHolder: MarketHolder?
    @State private var chat = MarketChatModel()
    @State private var showsChat = false
    @State private var showsStudio = false
    @State private var ticketPreset: TicketPreset?
    @State private var scrolledPastHeader = false
    @State private var scrollPosition = ScrollPosition(edge: .top)
    @State private var showsPortfolio = false
    @State private var selectedPosition: PerplPosition?
    @State private var tickTint: DeskRGB?
    @State private var tickFade: Task<Void, Never>?
    @State private var scrubbing = false
    @State private var readout = ChartReadout()
    @AppStorage("desk.watchlist") private var savedIDs = ""
    @Environment(\.duoPosture) private var duoPosture

    /// Seated, the chart page is the top half and gets a shorter chart.
    private var duoPage: DuoPage { duoPosture == .seated ? .stacked : .side }

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()

            DuoPages {
                // iPhone Duo, first page: the market and a chart tall enough to read.
                ScrollView(showsIndicators: false) {
                    VStack(alignment: .leading, spacing: 0) {
                        detailHeader
                        priceRow.padding(.top, 22)
                        chart(height: duoPage == .stacked ? 190 : 400).padding(.top, 18)
                        if let held = heldHere { yourPosition(held).padding(.top, 22) }
                    }
                    .padding(.horizontal, 20)
                    .padding(.top, 8)
                    .padding(.bottom, 24)
                }
            } second: {
                // Second page: the book and the crowd, with the trade bar at its foot.
                ScrollView(showsIndicators: false) {
                    VStack(alignment: .leading, spacing: 0) {
                        if Showcase.marketChat {
                            MarketChatPreview(chat: chat) { showsChat = true }.padding(.bottom, 22)
                        }
                        tabs
                        tabContent
                    }
                    .padding(.horizontal, 20)
                    .padding(.top, 16)
                    .padding(.bottom, 24)
                }
                .safeAreaInset(edge: .bottom, spacing: 0) { tradeBar }
            } compact: {
                ScrollView(showsIndicators: false) {
                    VStack(alignment: .leading, spacing: 0) {
                        detailHeader
                        priceRow.padding(.top, 26)
                        chart(height: 250).padding(.top, 20)
                        if let held = heldHere { yourPosition(held).padding(.top, 22) }
                        if Showcase.marketChat {
                            MarketChatPreview(chat: chat) { showsChat = true }.padding(.top, 26)
                        }
                        tabs.padding(.top, 26)
                        tabContent
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 8)
                    .padding(.bottom, 24)
                }
                .refreshable { await market.refreshNow(); await holders.load(symbol: market.symbol) }
                .scrollPosition($scrollPosition)
                .onScrollGeometryChange(for: Bool.self, of: { $0.contentOffset.y > 150 }) { _, past in
                    withAnimation(.snappy(duration: 0.22)) { scrolledPastHeader = past }
                }
                .safeAreaInset(edge: .bottom, spacing: 0) { tradeBar }
            }
        }
        .overlay(alignment: .top) {
            if scrolledPastHeader {
                compactHeader.transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .toolbar(.hidden, for: .navigationBar)
        .perpsIntro()
        .statusBarHidden(scrubbing)
        .task(id: market.symbol) { await holders.run(symbol: market.symbol) }
        .task(id: market.symbol) { await chat.run(symbol: market.symbol) }
        .onAppear { market.watchBook(true) }
        .onDisappear { market.watchBook(false) }
        .task { await directory.refreshFollowing() }
        .task {
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("-open-ticket") { ticket = .up }
            if ProcessInfo.processInfo.arguments.contains("-open-chat") { showsChat = true }
            if ProcessInfo.processInfo.arguments.contains("-open-studio") { showsStudio = true }
            if ProcessInfo.processInfo.arguments.contains("-open-portfolio") { showsPortfolio = true }
            if ProcessInfo.processInfo.arguments.contains("-detail-scrolled") { scrolledPastHeader = true }
            if ProcessInfo.processInfo.arguments.contains("-detail-about") { tab = .about }
            if ProcessInfo.processInfo.arguments.contains("-detail-bottom") {
                try? await Task.sleep(for: .seconds(7))
                withAnimation { scrollPosition.scrollTo(edge: .bottom) }
            }
            #endif
        }
        .fullScreenCover(isPresented: $showsStudio) {
            ChartStudio(market: market, network: model.network.name, onTrade: { side, preset in
                showsStudio = false
                // The cover has to be gone before a sheet can come up.
                Task { try? await Task.sleep(for: .milliseconds(550)); open(side, preset: preset) }
            }, onClose: { showsStudio = false })
        }
        .sheet(isPresented: $showsChat) {
            MarketChatSheet(chat: chat, market: market, holders: holders, model: model) { showsChat = false }
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
                .onAppear { chat.isLive = true }
                .onDisappear { chat.isLive = false }
        }
        .sheet(isPresented: $showsSetup) { AddFundsSheet(model: model) }
        .sheet(item: $ticket) { side in
            TicketSheet(
                side: side, market: market.market, mark: market.mark.value, session: session,
                isPriceFresh: !market.freshness.freezesDigits,
                preset: ticketPreset,
                book: market.book
            ) {
                session.clear()
                ticket = nil
                ticketPreset = nil
                dismiss()
                onOrderFilled(side, market.symbol)
            }
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        }
        .sheet(item: $pendingSide) { side in
            LeverageExplainer(
                onAgree: {
                    model.hasSeenLeverageExplainer = true
                    pendingSide = nil
                    ticket = side
                },
                onBack: { pendingSide = nil })
        }
        .sheet(item: $openHolder) { holder in
            HolderPositionSheet(holder: holder, market: market, directory: directory)
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showsPortfolio) {
            PortfolioSheet(model: model, market: market)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
        .sheet(item: $selectedPosition) { held in
            PositionScreen(position: held, market: market, session: session, model: model)
                .presentationDetents([.large])
        }
    }

    /// The desk's own position on this market, figured from the mark on screen.
    private var heldHere: PositionContext? {
        guard let listed = market.market,
              let held = model.openPositions.first(where: { $0.marketID == listed.id }),
              let mark = market.price(for: listed),
              let figures = PositionFigures(position: held, market: listed.config, mark: mark)
        else { return nil }
        return PositionContext(held: held, market: listed, figures: figures)
    }

    private func yourPosition(_ position: PositionContext) -> some View {
        Button { selectedPosition = position.held } label: {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("Your position")
                        .font(.system(size: 11, weight: .bold, design: .rounded))
                        .foregroundStyle(DeskColor.nightMuted.color)
                        .textCase(.uppercase)
                    Text("\(position.figures.side == .long ? "Long" : "Short") \(position.market.symbol) · \(position.figures.leverageHundredths / 100)×")
                        .font(.system(size: 15, weight: .semibold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                    Text(PortfolioSheet.liquidationLine(position.figures))
                        .font(.system(size: 12, weight: .medium, design: .rounded).monospacedDigit())
                        .foregroundStyle(DeskColor.nightMuted.color)
                }
                Spacer(minLength: 8)
                VStack(alignment: .trailing, spacing: 3) {
                    Text(position.figures.unrealisedPnL.signedDollars)
                        .font(.system(size: 15, weight: .semibold, design: .rounded).monospacedDigit())
                        .foregroundStyle((position.figures.isProfit ? DeskColor.rise : DeskColor.fall).color)
                    Text(Percent.micros(position.figures.returnOnMarginMicros) + " on margin")
                        .font(.system(size: 12, weight: .medium, design: .rounded).monospacedDigit())
                        .foregroundStyle(DeskColor.nightMuted.color)
                }
                Image(systemName: "chevron.right")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(DeskColor.nightMuted.color)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
            .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        }
        .buttonStyle(DeskPressStyle())
    }

    private var portfolioButton: some View {
        let count = model.openPositions.count
        return Button { showsPortfolio = true } label: {
            ZStack(alignment: .topTrailing) {
                Image(systemName: "briefcase.fill")
                    .font(.system(size: 18, weight: .semibold))
                    .foregroundStyle(DeskColor.nightText.color)
                    .frame(width: 52, height: 52)
                if count > 0 {
                    Text("\(count)")
                        .font(.system(size: 11, weight: .bold, design: .rounded).monospacedDigit())
                        .foregroundStyle(.black)
                        .padding(.horizontal, 5)
                        .frame(minWidth: 18, minHeight: 18)
                        .background(Color.white, in: Capsule())
                        .offset(x: -3, y: 5)
                }
            }
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .perpGlass(interactive: true, in: Circle())
        .accessibilityLabel(count > 0 ? "Your desk, \(count) open" : "Your desk")
    }

    private var isSaved: Bool {
        guard let id = market.market?.id else { return false }
        return savedIDs.split(separator: ",").compactMap { UInt32($0) }.contains(id)
    }

    private func toggleSaved() {
        guard let id = market.market?.id else { return }
        var ids = savedIDs.split(separator: ",").compactMap { UInt32($0) }
        if let index = ids.firstIndex(of: id) { ids.remove(at: index) } else { ids.append(id) }
        savedIDs = ids.map(String.init).joined(separator: ",")
        TradeAlerts.shared.watchlistChanged()
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
    }

    private var compactHeader: some View {
        HStack(spacing: 10) {
            Button { dismiss() } label: {
                Image(systemName: "chevron.left")
                    .font(.system(size: 15, weight: .bold))
                    .frame(width: 28, height: 36)
                    .contentShape(Rectangle())
            }
            .buttonStyle(DeskPressStyle())
            .foregroundStyle(DeskColor.nightMuted.color)

            MarketTokenLogo(symbol: market.symbol, size: 30, venue: true)
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 6) {
                    Text(market.symbol)
                        .font(.system(size: 16, weight: .bold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                    if let leverage = market.market?.config.maxLeverage, leverage > 0 {
                        Text("\(leverage)x")
                            .font(.system(size: 10, weight: .bold, design: .rounded))
                            .foregroundStyle(DeskColor.nightText.color)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 2)
                            .background(Color.white.opacity(0.1), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                    }
                }
                Text(TraderFormat.assetName(market.symbol))
                    .font(.system(size: 12, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 1) {
                TickText(text: market.liveText == "—" ? "—" : "$" + market.liveText, value: market.liveValue,
                         font: .system(size: 17, weight: .bold, design: .rounded).monospacedDigit())
                if let percent = market.changePercentText {
                    HStack(spacing: 3) {
                        Image(systemName: (change?.up ?? true) ? "arrowtriangle.up.fill" : "arrowtriangle.down.fill")
                            .font(.system(size: 8, weight: .bold))
                        Text(percent)
                    }
                    .font(.system(size: 12, weight: .bold, design: .rounded).monospacedDigit())
                    .foregroundStyle(market.trend.color)
                }
            }
        }
        .padding(.horizontal, 16)
        .frame(height: 56)
        .background(Color.black.ignoresSafeArea(edges: .top))
        .overlay(alignment: .bottom) { Rectangle().fill(Color.white.opacity(0.08)).frame(height: 0.5) }
    }

    private var tradeBar: some View {
        HStack(spacing: 10) {
            portfolioButton
            tradeButton(.down, title: "Short")
            tradeButton(.up, title: "Long")
        }
        .padding(.horizontal, 20)
        .padding(.top, 12)
        .padding(.bottom, 10)
        .background {
            Color.black
                .overlay(alignment: .top) {
                    LinearGradient(colors: [.black.opacity(0), .black], startPoint: .top, endPoint: .bottom)
                        .frame(height: 30)
                        .offset(y: -30)
                }
                .ignoresSafeArea()
        }
    }

    private var detailHeader: some View {
        HStack(spacing: 12) {
            Button { dismiss() } label: {
                Image(systemName: "chevron.left")
                    .font(.system(size: 17, weight: .bold))
                    .frame(width: 32, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(DeskPressStyle())
            .foregroundStyle(DeskColor.nightMuted.color)

            MarketTokenLogo(symbol: market.symbol, size: 46, venue: true)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 8) {
                    Text(market.symbol)
                        .font(.system(size: 22, weight: .bold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                    if let leverage = market.market?.config.maxLeverage, leverage > 0 {
                        Text("\(leverage)x")
                            .font(.system(size: 12, weight: .bold, design: .rounded))
                            .foregroundStyle(DeskColor.nightText.color)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(Color.white.opacity(0.1), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    }
                }
                Text(TraderFormat.assetName(market.symbol))
                    .font(.system(size: 15, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
            }
            Spacer()
            Button(action: toggleSaved) {
                Image(systemName: isSaved ? "star.fill" : "star")
                    .font(.system(size: 19, weight: .semibold))
                    .frame(width: 40, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(DeskPressStyle(haptic: false))
            .foregroundStyle(isSaved ? DeskColor.action.color : DeskColor.nightMuted.color)
            ShareLink(item: URL(string: "https://trydesk.trade/app/trade/\(market.symbol)")!) {
                Image(systemName: "square.and.arrow.up")
                    .font(.system(size: 18, weight: .semibold))
                    .frame(width: 36, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(DeskPressStyle())
            .foregroundStyle(DeskColor.nightMuted.color)
        }
    }

    private var change: (text: String, up: Bool)? {
        guard let listed = market.market, let mark = market.mark.value else { return nil }
        let scale = pow(10.0, Double(listed.config.priceDecimals))
        let previous = Double(listed.state.previousRaw) / scale
        let now = Double(mark.raw) / scale
        guard previous > 0 else { return nil }
        let difference = now - previous
        let percent = abs(difference / previous * 100)
        return ("\(TraderFormat.dollars(String(abs(difference)), signed: false)) (\(String(format: "%.2f", percent))%)", difference >= 0)
    }

    private var openInterestText: String? {
        guard let listed = market.market, listed.state.openInterestRaw > 0, let mark = market.mark.value else { return nil }
        let size = Double(listed.state.openInterestRaw) / pow(10.0, Double(listed.config.sizeDecimals))
        let price = Double(mark.raw) / pow(10.0, Double(listed.config.priceDecimals))
        return TraderFormat.compact(size * price)
    }

    private var priceRow: some View {
        HStack(alignment: .top) {
            ChartHeadline(readout: readout) {
            VStack(alignment: .leading, spacing: 6) {
                AmountText(market.liveText == "—" ? "—" : "$" + market.liveText, size: 40, colour: tickTint ?? DeskColor.nightText)
                    .contentTransition(.numericText())
                    .animation(.snappy(duration: 0.25), value: market.liveText)
                    .onChange(of: market.liveValue) { old, new in
                        guard let old, let new, old != new else { return }
                        tickFade?.cancel()
                        withAnimation(.easeOut(duration: 0.12)) { tickTint = new > old ? DeskColor.rise : DeskColor.fall }
                        tickFade = Task {
                            try? await Task.sleep(for: .milliseconds(450))
                            guard !Task.isCancelled else { return }
                            withAnimation(.easeInOut(duration: 0.5)) { tickTint = nil }
                        }
                    }
                HStack(spacing: 6) {
                    if let change {
                        Image(systemName: change.up ? "arrowtriangle.up.fill" : "arrowtriangle.down.fill")
                            .font(.system(size: 9, weight: .bold))
                        Text(change.text)
                            .font(.system(size: 16, weight: .bold, design: .rounded).monospacedDigit())
                    } else {
                        Text(market.changePercentText ?? "—")
                            .font(.system(size: 15, weight: .bold, design: .rounded))
                    }
                    Text("24h")
                        .font(.system(size: 14, weight: .medium, design: .rounded))
                        .foregroundStyle(DeskColor.nightMuted.color)
                    if market.hasLivePrice, market.markText != "—" {
                        Text("· Mark $" + market.markText)
                            .font(.system(size: 14, weight: .medium, design: .rounded).monospacedDigit())
                            .foregroundStyle(DeskColor.nightMuted.color)
                            .contentTransition(.numericText())
                    }
                }
                .foregroundStyle(market.trend.color)
            }
            }
            Spacer()
            if let openInterestText {
                VStack(alignment: .trailing, spacing: 4) {
                    HStack(spacing: 6) {
                        Image(systemName: "arrow.left.arrow.right")
                            .font(.system(size: 12, weight: .bold))
                            .foregroundStyle(DeskColor.nightMuted.color)
                        Text(openInterestText)
                            .font(.system(size: 20, weight: .bold, design: .rounded).monospacedDigit())
                            .foregroundStyle(DeskColor.nightText.color)
                    }
                    Text("Open interest")
                        .font(.system(size: 13, weight: .medium, design: .rounded))
                        .foregroundStyle(DeskColor.nightMuted.color)
                }
                .padding(.top, 8)
            }
        }
    }

    @ViewBuilder private var tabContent: some View {
        switch tab {
        case .book:
            OrderBookView(market: market).padding(.top, 14)
        case .holders:
            MarketHoldersList(model: holders, directory: directory) { openHolder = $0 }
        case .about:
            VStack(spacing: 12) {
                about
                FundingHistoryView(market: market)
            }
            .padding(.top, 16)
        }
    }

    private func chart(height: CGFloat) -> some View {
        PerplChartSection(market: market, height: height, readout: readout,
                          onScrub: { active in withAnimation(.easeOut(duration: 0.2)) { scrubbing = active } },
                          onExpand: { showsStudio = true })
    }

    private var tabs: some View {
        HStack(spacing: 0) {
            ForEach(Tab.allCases, id: \.self) { item in
                Button { withAnimation(.snappy(duration: 0.22)) { tab = item } } label: {
                    VStack(spacing: 10) {
                        Text(item.rawValue)
                            .font(.system(size: 15, weight: tab == item ? .bold : .medium, design: .rounded))
                            .foregroundStyle(tab == item ? .white : Color.white.opacity(0.45))
                        Rectangle().fill(tab == item ? Color.white : .clear).frame(height: 2)
                    }
                    .frame(maxWidth: .infinity)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .overlay(alignment: .bottom) { Rectangle().fill(Color.white.opacity(0.08)).frame(height: 0.5) }
    }

    private var about: some View {
        VStack(alignment: .leading, spacing: 12) {
            ValueRow(label: "Market", value: "\(market.symbol)-PERP")
            ValueRow(label: "Maximum leverage", value: "\(market.market?.config.maxLeverage ?? 0)×")
            if let openInterestText { ValueRow(label: "Open interest", value: openInterestText) }
            if holders.loaded { ValueRow(label: "Open positions", value: "\(holders.count)") }
            if holders.longValue + holders.shortValue > 0 {
                let share = holders.longValue / (holders.longValue + holders.shortValue)
                VStack(alignment: .leading, spacing: 8) {
                    GeometryReader { proxy in
                        HStack(spacing: 3) {
                            Capsule().fill(DeskColor.rise.color).frame(width: max(0, proxy.size.width - 3) * share)
                            Capsule().fill(DeskColor.fall.color)
                        }
                    }
                    .frame(height: 8)
                    HStack {
                        Text("\(Int((share * 100).rounded()))% long · \(TraderFormat.compact(holders.longValue))")
                            .foregroundStyle(DeskColor.rise.color)
                        Spacer()
                        Text("\(Int(((1 - share) * 100).rounded()))% short · \(TraderFormat.compact(holders.shortValue))")
                            .foregroundStyle(DeskColor.fall.color)
                    }
                    .font(.system(size: 13, weight: .semibold, design: .rounded).monospacedDigit())
                }
                .padding(.top, 4)
            }
            ValueRow(label: "Data", value: market.freshness == .live ? "Live" : "Last known")
        }
        .padding(16)
        .perpGlass(in: RoundedRectangle(cornerRadius: 22, style: .continuous))
    }

    private func open(_ side: Direction, preset: TicketPreset? = nil) {
        ticketPreset = preset
        if !model.hasTradingAccount {
            showsSetup = true
        } else {
            ticket = side
        }
    }

    private func tradeButton(_ side: Direction, title: String) -> some View {
        Button { open(side) } label: {
            Text(title)
                .font(.system(size: 17, weight: .bold, design: .rounded))
                .foregroundStyle(side.color.color)
                .frame(maxWidth: .infinity)
                .frame(height: 52)
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .perpGlass(interactive: true, in: Capsule())
    }
}

extension Direction: @retroactive Identifiable {
    public var id: String { rawValue }
}

private extension View {
    @ViewBuilder
    func perpGlass<S: Shape>(interactive: Bool = false, in shape: S) -> some View {
        if #available(iOS 26.0, *) {
            glassEffect(.regular.interactive(interactive), in: shape)
        } else {
            background(.ultraThinMaterial, in: shape)
        }
    }
}

extension MarketScreen {
    fileprivate func openRequestedMarket() async {
        guard let symbol = MarketOpenRequest.shared.take() else { return }
        for _ in 0..<40 where market.allMarkets.isEmpty { try? await Task.sleep(for: .milliseconds(250)) }
        guard let found = market.allMarkets.first(where: { $0.symbol.caseInsensitiveCompare(symbol) == .orderedSame }) else { return }
        market.select(found)
        await session.selectMarket(found)
        showsMarket = true
    }
}

/// The lists behind Explore's Tokens chips, from /api/token-discovery. Each loads when first
/// picked (Crypto on appear) and refreshes each time it's picked again.
@MainActor @Observable final class TokenShelves {
    enum Kind: String, CaseIterable, Hashable {
        case crypto = "Crypto", trending = "Trending", mostHeld = "Most held"
        /// Crypto: the curated coins. Trending: what's moving wherever Desk can buy it, Solana's
        /// memecoins and pump.fun launches among them, with no chain to pick. Most held: Monad's
        /// by holders.
        var query: URLQueryItem {
            switch self {
            case .crypto: URLQueryItem(name: "sort", value: "crypto")
            case .trending: URLQueryItem(name: "sort", value: "trending")
            case .mostHeld: URLQueryItem(name: "sort", value: "holders")
            }
        }
    }

    private struct Response: Decodable { let tokens: [TrendingSpotToken] }
    private(set) var lists: [Kind: [TrendingSpotToken]] = [:]
    private(set) var failed: Set<Kind> = []

    private static var endpoint: String {
        #if DEBUG
        let arguments = ProcessInfo.processInfo.arguments
        if let index = arguments.firstIndex(of: "-api-base"), index + 1 < arguments.count { return arguments[index + 1] + "/api/token-discovery" }
        #endif
        return "https://web-lovat-nine-49.vercel.app/api/token-discovery"
    }

    func load(_ kind: Kind) async {
        var components = URLComponents(string: Self.endpoint)!
        components.queryItems = [kind.query]
        let url = components.url!
        do {
            for try await data in ResponseCache.shared.updates(url) {
                guard let tokens = try? JSONDecoder().decode(Response.self, from: data).tokens else { continue }
                // Solana's own lists trade from the Solana side; elsewhere its tokens can't be bought.
                lists[kind] = kind == .trending ? tokens : tokens.filter { $0.chainIndex != "501" }
                failed.remove(kind)
            }
        } catch {
            if lists[kind]?.isEmpty ?? true { failed.insert(kind) }
        }
    }
}

/// A coin in Explore's token lists, laid out like the perp rows: logo, symbol and market cap,
/// then price and the day's move. The Crypto list marks its coins as the established ones.
struct CoinRow: View {
    let token: TrendingSpotToken
    var verified = false
    /// The token's picture as a rounded square with its chain's badge in the corner.
    var tile = false

    var body: some View {
        HStack(spacing: 13) {
            if tile {
                TokenTile(symbol: token.symbol, artwork: token.artworkURL, chainIndex: token.chainIndex, size: 44)
            } else {
            MarketTokenLogo(symbol: token.symbol, size: 42, remoteURL: token.artworkURL)
                .overlay(alignment: .bottomTrailing) {
                    if verified {
                        Image(systemName: "checkmark.seal.fill")
                            .font(.system(size: 13, weight: .bold))
                            .symbolRenderingMode(.palette)
                            .foregroundStyle(.white, DeskColor.action.color)
                            .background(Circle().fill(Color.black).padding(1))
                            .offset(x: 3, y: 3)
                    }
                }
            }
            VStack(alignment: .leading, spacing: 3) {
                Text(token.symbol)
                    .font(.system(size: 16, weight: .bold, design: .rounded))
                    .foregroundStyle(DeskColor.nightText.color)
                    .lineLimit(1)
                Text(token.marketCap.map { "\(Self.compact($0)) MC" } ?? token.name)
                    .font(.system(size: 13, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
                    .lineLimit(1)
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 3) {
                Text(token.price.map(spotPrice) ?? "$—")
                    .font(.system(size: 16, weight: .bold, design: .rounded).monospacedDigit())
                    .foregroundStyle(DeskColor.nightText.color)
                    .lineLimit(1)
                if let change = token.change {
                    HStack(spacing: 3) {
                        Image(systemName: change >= 0 ? "arrowtriangle.up.fill" : "arrowtriangle.down.fill")
                            .font(.system(size: 8, weight: .bold))
                        Text(String(format: "%.2f%%", abs(change)))
                            .font(.system(size: 13, weight: .semibold, design: .rounded).monospacedDigit())
                    }
                    .foregroundStyle(change >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
                    .lineLimit(1)
                }
            }
        }
        .padding(.vertical, 10)
        .contentShape(Rectangle())
    }

    /// $1.61T, $293.6B, $9.28M: three significant figures, as market caps read.
    static func compact(_ value: Double) -> String {
        let units: [(Double, String)] = [(1e12, "T"), (1e9, "B"), (1e6, "M"), (1e3, "K")]
        for (size, suffix) in units where value >= size {
            let scaled = value / size
            let digits = scaled >= 100 ? 1 : scaled >= 10 ? 1 : 2
            return "$" + String(format: "%.\(digits)f", scaled).replacingOccurrences(of: #"\.?0+$"#, with: "", options: .regularExpression) + suffix
        }
        return "$" + String(format: "%.0f", value)
    }
}

/// A price that lights up the way it moved for a moment after each tick, the way a terminal does.
/// A price that flashes green when it ticks up and red when it ticks down, then settles.
struct TickText: View {
    let text: String
    let value: Double?
    let font: Font
    @State private var tint: Color?
    @State private var fade: Task<Void, Never>?

    var body: some View {
        Text(text)
            .font(font)
            .foregroundStyle(tint ?? DeskColor.nightText.color)
            .contentTransition(.numericText())
            .animation(.snappy(duration: 0.25), value: text)
            .onChange(of: value) { old, new in
                guard let old, let new, old != new else { return }
                fade?.cancel()
                withAnimation(.easeOut(duration: 0.12)) { tint = new > old ? DeskColor.rise.color : DeskColor.fall.color }
                fade = Task {
                    try? await Task.sleep(for: .milliseconds(450))
                    guard !Task.isCancelled else { return }
                    withAnimation(.easeInOut(duration: 0.5)) { tint = nil }
                }
            }
    }
}
