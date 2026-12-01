import DeskPerpl
import DeskUI
import SwiftUI

/// The Markets tab: everything Desk trades, each kind with its own full list. Home shows a
/// taste of each; this is where a person goes to look properly. The balance, Add funds and the
/// person's own face sit on top, so money is one tap away from any market.
struct MarketsScreen: View {
    enum Segment: String, CaseIterable, Identifiable {
        case coins = "Coins", perps = "Perps", predict = "Predict", stocks = "Stocks"
        var id: String { rawValue }
    }
    /// What Predict is narrowed to: everything (live rounds first, then each category), only
    /// what's being played now, or one category.
    enum PredictPick: String, CaseIterable, Identifiable, Hashable {
        case all = "All", live = "Live", sports = "Sports", crypto = "Crypto", politics = "Politics", esports = "Esports"
        case culture = "Culture", economics = "Economics", tech = "Tech", finance = "Finance"
        var id: String { rawValue }
        var filter: BoardFilter {
            switch self {
            case .all: BoardFilter()
            case .live: BoardFilter(liveOnly: true)
            default: BoardFilter(category: rawValue.lowercased())
            }
        }
        var shelf: BoardShelf? { BoardShelf(rawValue: rawValue) }
    }
    /// The categories shown as sections under the live rounds, in this order.
    static let sections: [PredictPick] = [.sports, .crypto, .politics, .esports, .culture]
    private struct RoundPick: Identifiable { let round: UpDownRound; let isUp: Bool; var id: String { round.id + (isUp ? "U" : "D") } }
    private struct UpDownTarget: Hashable { let coin: UpDownCoin }

    enum PerpSort: String, CaseIterable, Identifiable {
        case volume = "Volume", gainers = "Gainers", losers = "Losers", name = "Name"
        var id: String { rawValue }
    }

    let model: AppModel
    let market: MarketModel
    let session: TradingSession
    let onOrderFilled: (Direction, String) -> Void
    var onFund: () -> Void = {}
    var onProfile: () -> Void = {}

    @State private var segment: Segment = .coins
    @AppStorage(MarketsDisplay.orderKey) private var segmentOrder = MarketsDisplay.defaultOrder
    @AppStorage(MarketsDisplay.hiddenKey) private var hiddenSegments = ""
    @State private var showsDisplay = false
    /// Set once the tab has picked where to open, so a link from elsewhere isn't overridden.
    @State private var placed = false
    @State private var coinShelf: TokenShelves.Kind = .trending
    @State private var tokens = TokenShelves()
    @State private var stocks = StocksModel()
    @State private var board = BoardModel()
    @State private var predictPick: PredictPick = .all
    @State private var roundPick: RoundPick?
    @State private var openUpDown: UpDownTarget?
    @State private var perpSort: PerpSort = .volume
    @State private var openToken: TokenOpenRequest.Target?
    @State private var openEvent: BoardEvent?
    @State private var boardPick: BoardScreen.Pick?
    @State private var showsMarket = false
    @State private var openPhoenix: PhoenixMarket?
    @State private var openJupiter: String?
    @State private var perpKind: PhoenixMarket.Kind?
    @State private var showsAllPerps = false

    private var balance: Double { model.spendableDollars + SolanaPerpsAccount.shared.usdc }

    var body: some View {
        NavigationStack {
            ZStack {
                DeskBackground()
                ScrollView(showsIndicators: false) {
                    VStack(alignment: .leading, spacing: 16) {
                        header
                        picker
                        switch segment {
                        case .coins: coins
                        case .perps: perps
                        case .predict: predict
                        case .stocks: stockList
                        }
                    }
                    .padding(.horizontal, 20)
                    .padding(.top, 8)
                    .padding(.bottom, 130)
                }
                .refreshable { await refresh() }
            }
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(item: $openToken) { target in
                SpotTokenPage(target: target, model: model).toolbar(.hidden, for: .tabBar)
            }
            .navigationDestination(item: $openUpDown) { target in UpDownScreen(app: model, coin: target.coin) }
            .navigationDestination(item: $openPhoenix) { picked in PerpMarketHost(app: model, venue: .phoenix, symbol: picked.symbol, elsewhere: openFromPerp) }
            .navigationDestination(item: $openJupiter) { symbol in PerpMarketHost(app: model, venue: .jupiter, symbol: symbol, elsewhere: openFromPerp) }
            .navigationDestination(isPresented: $showsMarket) {
                PerpDetailScreen(model: model, market: market, session: session, onOrderFilled: { side, symbol in
                    showsMarket = false
                    onOrderFilled(side, symbol)
                })
                .toolbar(.hidden, for: .tabBar)
            }
            // An event opens as its own full page; half-height previews belong to the Signals feed.
            .navigationDestination(item: $openEvent) { event in
                BoardEventScreen(summary: event, app: model).toolbar(.hidden, for: .tabBar)
            }
            .sheet(isPresented: $showsDisplay) {
                MarketsDisplaySheet(order: $segmentOrder, hidden: $hiddenSegments)
                    .presentationDetents([.medium, .large])
                    .presentationDragIndicator(.visible)
            }
            .sheet(item: $roundPick) { pick in
                BetTicketSheet(app: model, ticket: BetTicket(round: pick.round), first: pick.isUp)
                    .presentationDragIndicator(.visible)
            }
            .sheet(item: $boardPick) { pick in
                BetTicketSheet(app: model, ticket: BetTicket(event: pick.event, option: pick.option), first: pick.option.side == 0)
                    .presentationDragIndicator(.visible)
            }
        }
        .task(id: coinShelf) { if segment == .coins { await tokens.load(coinShelf) } }
        .task(id: segment) { await load(segment) }
        .onAppear {
            let first = MarketsDisplay.order(segmentOrder).first { !MarketsDisplay.hidden(hiddenSegments).contains($0) }
            if !placed, let first { segment = first }
            placed = true
            if MarketsDisplay.hidden(hiddenSegments).contains(segment), let first { segment = first }
        }
        .onChange(of: hiddenSegments) { _, hidden in
            let first = MarketsDisplay.order(segmentOrder).first { !MarketsDisplay.hidden(hidden).contains($0) }
            if MarketsDisplay.hidden(hidden).contains(segment), let first { segment = first }
        }
        .onChange(of: MarketsSegmentRequest.shared.pending, initial: true) { _, asked in
            guard let asked else { return }
            MarketsSegmentRequest.shared.pending = nil
            placed = true
            segment = asked
        }
        .task(id: predictPick) { if segment == .predict { await loadPredict() } }
        #if DEBUG
        .task {
            let arguments = ProcessInfo.processInfo.arguments
            if let index = arguments.firstIndex(of: "-markets-segment"), index + 1 < arguments.count,
               let picked = Segment(rawValue: arguments[index + 1].capitalized) { segment = picked }
            if let index = arguments.firstIndex(of: "-markets-predict"), index + 1 < arguments.count,
               let picked = PredictPick(rawValue: arguments[index + 1].capitalized) { predictPick = picked }
            if arguments.contains("-markets-display") { showsDisplay = true }
            if let index = arguments.firstIndex(of: "-perps-kind"), index + 1 < arguments.count {
                perpKind = PhoenixMarket.Kind(rawValue: arguments[index + 1])
            }
            if let index = arguments.firstIndex(of: "-perps-open"), index + 1 < arguments.count {
                segment = .perps
                await PerpsAll.shared.load()
                if let listing = PerpsAll.shared.listing(arguments[index + 1]) { open(listing) }
            }
            if let index = arguments.firstIndex(of: "-phoenix-open"), index + 1 < arguments.count {
                segment = .perps
                await PhoenixPerps.shared.loadMarkets()
                openPhoenix = PhoenixPerps.shared.market(arguments[index + 1])
            }
        }
        #endif
    }

    // MARK: Header

    private var header: some View {
        HStack(alignment: .center, spacing: 10) {
            Text("Markets")
                .font(.system(size: 30, weight: .heavy, design: .rounded))
                .foregroundStyle(DeskColor.nightText.color)
                .lineLimit(1)
                .layoutPriority(1)
            Spacer(minLength: 8)
            Button(action: onFund) {
                HStack(spacing: 6) {
                    Text(DisplayCurrency.shared.format(balance)).monospacedDigit()
                        .lineLimit(1)
                        .minimumScaleFactor(0.7)
                    Image(systemName: "plus.circle.fill").foregroundStyle(DeskColor.action.color)
                }
                .font(.system(size: 15, weight: .bold, design: .rounded))
                .foregroundStyle(DeskColor.nightText.color)
                .padding(.horizontal, 12)
                .frame(height: 36)
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .deskGlass(interactive: true, in: Capsule())
            .accessibilityLabel("Balance \(DisplayCurrency.shared.format(balance)). Add funds")
            Button { showsDisplay = true } label: {
                Image(systemName: "slider.horizontal.3")
                    .font(.system(size: 15, weight: .bold))
                    .foregroundStyle(DeskColor.nightText.color)
                    .frame(width: 36, height: 36)
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .deskGlass(interactive: true, in: Circle())
            .accessibilityLabel("Display settings")
            Button(action: onProfile) {
                TraderAvatar(address: model.address?.checksummed ?? "", size: 36)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Your profile")
        }
        .padding(.top, 10)
    }

    /// The segments in the person's order, without the ones they switched off; one opened from
    /// elsewhere is shown while it's the one on screen.
    private var shownSegments: [Segment] {
        let shown = MarketsDisplay.order(segmentOrder).filter { !MarketsDisplay.hidden(hiddenSegments).contains($0) }
        return shown.contains(segment) ? shown : shown + [segment]
    }

    private var picker: some View {
        HStack(spacing: 6) {
            ForEach(shownSegments) { item in
                Button {
                    UISelectionFeedbackGenerator().selectionChanged()
                    withAnimation(.snappy(duration: 0.2)) { segment = item }
                } label: {
                    Text(item.rawValue)
                        .font(.system(size: 15, weight: .semibold, design: .rounded))
                        .foregroundStyle(segment == item ? DeskColor.nightText.color : DeskColor.nightMuted.color)
                        .frame(maxWidth: .infinity)
                        .frame(height: 38)
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .deskGlass(interactive: true, tint: segment == item ? Color.white.opacity(0.14) : nil, in: Capsule())
            }
        }
    }

    // MARK: Coins

    @ViewBuilder private var coins: some View {
        chips([TokenShelves.Kind.trending, .crypto, .mostHeld], selected: coinShelf) { coinShelf = $0 }
        let list = tokens.lists[coinShelf] ?? []
        if list.isEmpty {
            if tokens.failed.contains(coinShelf) { empty("This list couldn't load. Pull down to try again.") } else { placeholders }
        } else {
            LazyVStack(spacing: 0) {
                ForEach(list) { token in
                    Button { openToken = .init(chainIndex: token.chainIndex, contract: token.contract, symbol: token.symbol) } label: {
                        CoinRow(token: token, verified: coinShelf == .crypto, tile: true)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    // MARK: Perps

    private var sortedPerps: [Market] {
        let all = market.allMarkets
        switch perpSort {
        case .volume: return all.sorted { $0.state.dailyVolumeRaw > $1.state.dailyVolumeRaw }
        case .gainers: return all.sorted { (market.changePercent(for: $0) ?? -.infinity) > (market.changePercent(for: $1) ?? -.infinity) }
        case .losers: return all.sorted { (market.changePercent(for: $0) ?? .infinity) < (market.changePercent(for: $1) ?? .infinity) }
        case .name: return all.sorted { $0.symbol < $1.symbol }
        }
    }

    @ViewBuilder private var perps: some View {
        if PerpsAll.shared.listings.isEmpty && PerpsAll.shared.failed {
            perVenue
        } else {
            onePerAsset
        }
    }

    private var shownListings: [PerpListing] {
        let all = PerpsAll.shared.listings.filter { perpKind == nil || $0.kind == perpKind }
        switch perpSort {
        case .volume: return all
        case .gainers: return all.sorted { ($0.change ?? -.infinity) > ($1.change ?? -.infinity) }
        case .losers: return all.sorted { ($0.change ?? .infinity) < ($1.change ?? .infinity) }
        case .name: return all.sorted { $0.symbol < $1.symbol }
        }
    }

    /// Every perp once, on the venue that trades it most. Open positions stay with the venue
    /// they were opened on, whatever the list says now.
    @ViewBuilder private var onePerAsset: some View {
        SolanaPerpsShelf(app: model, showsMarkets: false)
        ForEach(PhoenixPerps.shared.positions) { position in
            if let picked = PhoenixPerps.shared.market(position.symbol) {
                Button { openPhoenix = picked } label: { PhoenixPositionRow(position: position, market: picked) }
                    .buttonStyle(.plain)
            }
        }
        ForEach(model.openPositions, id: \.positionID) { position in
            if let item = market.allMarkets.first(where: { $0.id == position.marketID }) {
                Button { open(item) } label: { PerplPositionLine(position: position, symbol: item.symbol) }
                    .buttonStyle(.plain)
            }
        }
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                perpChip("All", selected: perpKind == nil) { perpKind = nil }
                ForEach(PhoenixMarket.Kind.allCases, id: \.self) { kind in
                    perpChip(kind == .fx ? "FX" : kind == .stock ? "Stocks" : kind == .commodity ? "Commodities" : "Crypto", selected: perpKind == kind) { perpKind = kind }
                }
            }
        }
        .padding(.top, 4)
        HStack {
            Text(PerpsAll.shared.listings.isEmpty ? "" : "\(shownListings.count) markets")
                .font(.system(size: 13, weight: .medium, design: .rounded).monospacedDigit())
                .foregroundStyle(DeskColor.nightMuted.color)
            Spacer()
            Menu {
                Picker("Sort", selection: $perpSort.animation(.snappy)) {
                    ForEach(PerpSort.allCases) { Text($0.rawValue).tag($0) }
                }
            } label: {
                HStack(spacing: 4) {
                    Text(perpSort.rawValue)
                    Image(systemName: "chevron.up.chevron.down").font(.system(size: 10, weight: .bold))
                }
                .font(.system(size: 13, weight: .medium, design: .rounded))
                .foregroundStyle(DeskColor.nightMuted.color)
            }
        }
        if PerpsAll.shared.listings.isEmpty {
            placeholders
        } else {
            let shown = shownListings
            LazyVStack(spacing: 0) {
                ForEach(showsAllPerps ? shown : Array(shown.prefix(25))) { listing in
                    Button { open(listing) } label: { listingRow(listing) }
                        .buttonStyle(.plain)
                }
            }
            .task { await PhoenixLive.shared.watch() }
            .task { await SolanaPerpLive.shared.watch() }
            if shown.count > 25 {
                Button { withAnimation(.snappy) { showsAllPerps.toggle() } } label: {
                    Text(showsAllPerps ? "Show fewer" : "Show all \(shown.count)")
                        .font(.system(size: 14, weight: .semibold, design: .rounded))
                        .frame(maxWidth: .infinity)
                        .frame(height: 40)
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .foregroundStyle(DeskColor.nightText.color)
                .deskGlass(interactive: true, in: Capsule())
            }
        }
    }

    /// The venue's own row where its live data is in, so prices tick the way they do on its page.
    @ViewBuilder private func listingRow(_ listing: PerpListing) -> some View {
        switch listing.venue {
        case .jupiter:
            if let live = SolanaPerpsAccount.shared.markets.first(where: { $0.symbol == listing.venueSymbol }) {
                SolanaPerpMarketRow(market: live, maxLeverage: SolanaPerpsAccount.shared.maxLeverage)
            } else {
                PerpListingRow(listing: listing)
            }
        case .phoenix:
            if let live = PhoenixPerps.shared.market(listing.venueSymbol) { PhoenixMarketRow(market: live) } else { PerpListingRow(listing: listing) }
        case .perpl:
            if let live = market.allMarkets.first(where: { $0.symbol.uppercased() == listing.venueSymbol.uppercased() }) {
                PerpMarketRow(market: live, model: market)
            } else {
                PerpListingRow(listing: listing)
            }
        }
    }

    /// A market the perp page can't show in place: back out of it, then open it here.
    private func openFromPerp(_ listing: PerpListing) {
        openPhoenix = nil
        openJupiter = nil
        Task {
            try? await Task.sleep(for: .milliseconds(450))
            open(listing)
        }
    }

    private func open(_ listing: PerpListing) {
        switch listing.venue {
        case .jupiter: openJupiter = listing.venueSymbol
        case .phoenix:
            if let picked = PhoenixPerps.shared.market(listing.venueSymbol) {
                openPhoenix = picked
            } else {
                Task {
                    await PhoenixPerps.shared.loadMarkets()
                    openPhoenix = PhoenixPerps.shared.market(listing.venueSymbol)
                }
            }
        case .perpl:
            if let item = market.allMarkets.first(where: { $0.symbol.uppercased() == listing.venueSymbol.uppercased() }) { open(item) }
        }
    }

    private func perpChip(_ title: String, selected: Bool, _ pick: @escaping () -> Void) -> some View {
        Button {
            Haptics.selection()
            withAnimation(.snappy(duration: 0.2)) { pick(); showsAllPerps = false }
        } label: {
            Text(title)
                .font(.system(size: 14, weight: .semibold, design: .rounded))
                .foregroundStyle(selected ? DeskColor.nightText.color : DeskColor.nightMuted.color)
                .padding(.horizontal, 14)
                .frame(height: 32)
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .deskGlass(interactive: true, tint: selected ? Color.white.opacity(0.14) : nil, in: Capsule())
    }

    /// Each venue's own list, as before: only while the combined list can't be read.
    @ViewBuilder private var perVenue: some View {
        SolanaPerpsShelf(app: model)
        PhoenixPerpsSection { openPhoenix = $0 }
            .padding(.top, 6)
        HStack {
            subtitle("On Monad · Perpl")
            Spacer()
            Menu {
                Picker("Sort", selection: $perpSort.animation(.snappy)) {
                    ForEach(PerpSort.allCases) { Text($0.rawValue).tag($0) }
                }
            } label: {
                HStack(spacing: 4) {
                    Text(perpSort.rawValue)
                    Image(systemName: "chevron.up.chevron.down").font(.system(size: 10, weight: .bold))
                }
                .font(.system(size: 13, weight: .medium, design: .rounded))
                .foregroundStyle(DeskColor.nightMuted.color)
            }
        }
        .padding(.top, 6)
        if market.allMarkets.isEmpty {
            placeholders
        } else {
            LazyVStack(spacing: 0) {
                ForEach(sortedPerps, id: \.id) { item in
                    Button { open(item) } label: { PerpMarketRow(market: item, model: market) }
                        .buttonStyle(.plain)
                }
            }
        }
    }

    private func open(_ item: Market) {
        market.select(item)
        Task {
            await session.selectMarket(item)
            showsMarket = true
        }
    }

    // MARK: Predict

    @ViewBuilder private var predict: some View {
        chips(PredictPick.allCases, selected: predictPick) { predictPick = $0 }
        if predictPick == .all {
            UpDownCarousel(onOpen: { openUpDown = UpDownTarget(coin: $0) }, onPick: { roundPick = RoundPick(round: $0, isUp: $1) })
            ForEach(Self.sections) { pick in
                if let shelf = pick.shelf, let events = board.pages[pick.filter]?.events, !events.isEmpty {
                    PredictCategorySection(shelf: shelf, events: events,
                                           onFilter: { withAnimation(.snappy(duration: 0.2)) { predictPick = pick } },
                                           onOpen: { openEvent = $0 },
                                           onPick: { boardPick = .init(event: $0, option: $1) })
                        .padding(.top, 8)
                }
            }
            if Self.sections.allSatisfy({ board.pages[$0.filter] == nil }) { placeholders }
        } else {
            let filter = predictPick.filter
            if let page = board.pages[filter], !page.events.isEmpty {
                LazyVStack(spacing: 12) {
                    ForEach(page.events) { event in
                        Group {
                            if event.isGame && event.teams.count == 2 {
                                BoardGameCard(event: event, open: { openEvent = event }, pick: { boardPick = .init(event: event, option: $0) })
                            } else {
                                BoardQuestionCard(event: event, open: { openEvent = event }, pick: { boardPick = .init(event: event, option: $0) })
                            }
                        }
                        .onAppear { if event.id == page.events.last?.id { Task { await board.loadMore(filter) } } }
                    }
                }
            } else if board.failed.contains(filter) {
                empty("Predictions couldn't load. Pull down to try again.")
            } else if board.pages[filter] != nil {
                empty(predictPick == .live ? "Nothing is being played right now." : "Nothing to bet on here right now.")
            } else {
                placeholders
            }
        }
    }

    /// The lists Predict shows now: each section's when it's everything, else the one picked.
    private func loadPredict() async {
        if predictPick == .all {
            await withTaskGroup(of: Void.self) { group in
                for pick in Self.sections { group.addTask { await board.load(pick.filter) } }
            }
        } else {
            await board.load(predictPick.filter)
        }
    }

    // MARK: Stocks

    @ViewBuilder private var stockList: some View {
        if stocks.list.isEmpty {
            if stocks.failed { empty("Stocks couldn't load. Pull down to try again.") } else { placeholders }
        } else {
            LazyVStack(spacing: 0) {
                ForEach(stocks.list) { token in
                    Button { openToken = .init(chainIndex: token.chainIndex, contract: token.contract, symbol: token.symbol) } label: {
                        CoinRow(token: token, tile: true)
                    }
                    .buttonStyle(.plain)
                }
            }
            Text("Tokenized stocks by xStocks, each backed one to one by the share it tracks, traded on Solana. Not available to US persons. Prices move with the market and can trade outside its hours.")
                .font(.system(size: 12, weight: .medium, design: .rounded))
                .foregroundStyle(DeskColor.nightMuted.color.opacity(0.75))
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, 8)
        }
    }

    // MARK: Loading

    private func load(_ segment: Segment) async {
        switch segment {
        case .coins: await tokens.load(coinShelf)
        case .perps:
            PredictionsAccount.shared.bind(wallet: model.address?.checksummed)
            async let all: Void = PerpsAll.shared.load()
            async let jupiter: Void = SolanaPerpsAccount.shared.refresh()
            async let phoenix: Void = PhoenixPerps.shared.refresh()
            _ = await (all, jupiter, phoenix)
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(20))
                async let all: Void = PerpsAll.shared.load()
                async let phoenix: Void = PhoenixPerps.shared.refresh()
                _ = await (all, phoenix)
            }
        case .predict:
            while !Task.isCancelled {
                await loadPredict()
                try? await Task.sleep(for: .seconds(20))
            }
        case .stocks:
            while !Task.isCancelled {
                await stocks.load()
                try? await Task.sleep(for: .seconds(60))
            }
        }
    }

    private func refresh() async {
        switch segment {
        case .coins: await tokens.load(coinShelf)
        case .perps:
            async let all: Void = PerpsAll.shared.load()
            async let jupiter: Void = SolanaPerpsAccount.shared.refresh()
            async let phoenix: Void = PhoenixPerps.shared.refresh()
            _ = await (all, jupiter, phoenix)
        case .predict: await loadPredict()
        case .stocks: await stocks.load()
        }
    }

    // MARK: Pieces

    private func chips<Item: RawRepresentable & Hashable>(_ items: [Item], selected: Item, select: @escaping (Item) -> Void) -> some View where Item.RawValue == String {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(items, id: \.self) { item in
                    Button {
                        UISelectionFeedbackGenerator().selectionChanged()
                        withAnimation(.snappy(duration: 0.2)) { select(item) }
                    } label: {
                        Text(item.rawValue)
                            .font(.system(size: 13, weight: .semibold, design: .rounded))
                            .foregroundStyle(selected == item ? DeskColor.nightText.color : DeskColor.nightMuted.color)
                            .padding(.horizontal, 12)
                            .frame(height: 30)
                            .background(selected == item ? Color.white.opacity(0.10) : Color.clear, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(Color.white.opacity(selected == item ? 0.18 : 0.10), lineWidth: 1))
                            .contentShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .scrollClipDisabled()
    }

    private func subtitle(_ text: String) -> some View {
        Text(text)
            .font(.system(size: 13, weight: .bold, design: .rounded))
            .foregroundStyle(DeskColor.nightMuted.color)
            .textCase(.uppercase)
    }

    private func empty(_ text: String) -> some View {
        Text(text)
            .font(.system(size: 14, weight: .medium, design: .rounded))
            .foregroundStyle(DeskColor.nightMuted.color)
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity, minHeight: 88)
    }

    private var placeholders: some View {
        VStack(spacing: 8) {
            ForEach(0..<4, id: \.self) { _ in
                RoundedRectangle(cornerRadius: 16, style: .continuous).fill(Color.white.opacity(0.05)).frame(height: 56)
            }
        }
    }
}

/// Tokenized stocks Desk can trade (token-discovery sort=stocks), as the app's token rows.
@MainActor @Observable
final class StocksModel {
    private struct Response: Decodable { let tokens: [TrendingSpotToken] }
    private(set) var list: [TrendingSpotToken] = []
    private(set) var failed = false

    func load() async {
        var components = URLComponents(string: "https://web-lovat-nine-49.vercel.app/api/token-discovery")!
        components.queryItems = [URLQueryItem(name: "sort", value: "stocks")]
        guard let url = components.url,
              let (data, response) = try? await URLSession.shared.data(from: url),
              (response as? HTTPURLResponse)?.statusCode == 200,
              let body = try? JSONDecoder().decode(Response.self, from: data), !body.tokens.isEmpty else {
            failed = list.isEmpty
            return
        }
        list = body.tokens
        failed = false
    }
}
