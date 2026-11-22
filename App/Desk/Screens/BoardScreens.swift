import DeskUI
import SwiftUI

/// The prediction board: everything that can be bet on, narrowed by category, and for sports
/// by sport, league, games or props, and what is being played right now.
struct BoardScreen: View {
    let app: AppModel
    let board: BoardModel
    @State var filter: BoardFilter
    @State private var openEvent: BoardEvent?
    @State private var pick: Pick?
    @Environment(\.dismiss) private var dismiss

    struct Pick: Identifiable { let event: BoardEvent; let option: BoardOption; var id: String { "\(event.id)|\(option.id)" } }

    init(app: AppModel, board: BoardModel, filter: BoardFilter = BoardFilter()) {
        self.app = app
        self.board = board
        _filter = State(initialValue: filter)
    }

    private static let sportSymbols: [String: String] = [
        "basketball": "basketball.fill", "soccer": "soccerball", "tennis": "tennisball.fill", "football": "football.fill", "hockey": "hockey.puck.fill",
        "cricket": "cricket.ball.fill", "mma": "figure.martial.arts", "table-tennis": "figure.table.tennis", "golf": "figure.golf", "racing": "flag.checkered",
    ]

    private var page: BoardModel.Page? { board.pages[filter] }
    private var categories: [BoardNamed] {
        board.categories.isEmpty ? [BoardNamed(id: "all", name: "All"), BoardNamed(id: "sports", name: "Sports"), BoardNamed(id: "crypto", name: "Crypto"), BoardNamed(id: "politics", name: "Politics")] : board.categories
    }
    private var categoryName: String { categories.first { $0.id == filter.category }?.name ?? "All" }
    /// The sports chips: from this list's own read, or any list of sports already read.
    private var sports: [BoardNamed] {
        if let sports = page?.sports, !sports.isEmpty { return sports }
        return board.pages.first { $0.key.isSports && !$0.value.sports.isEmpty }?.value.sports ?? []
    }

    var body: some View {
        NavigationStack {
            ZStack(alignment: .top) {
                Color.black.ignoresSafeArea()
                DeskAurora().ignoresSafeArea()
                ScrollView(showsIndicators: false) {
                    LazyVStack(alignment: .leading, spacing: 12, pinnedViews: []) {
                        controls.padding(.bottom, 4)
                        rows
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 18)
                    .padding(.bottom, 40)
                }
                .refreshable { await board.load(filter) }
            }
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(item: $openEvent) { event in BoardEventScreen(summary: event, app: app) }
            .sheet(item: $pick) { pick in
                // The list is read again while the sheet is up; the ticket follows its prices.
                let event = page?.events.first { $0.id == pick.event.id } ?? pick.event
                let option = event.options.first { $0.id == pick.option.id } ?? pick.option
                BetTicketSheet(app: app, ticket: BetTicket(event: event, option: option), first: option.side == 0)
                    .presentationDragIndicator(.visible)
            }
        }
        .task(id: filter) {
            // Read at once, then kept current: every few seconds while games are being played.
            while !Task.isCancelled {
                await board.load(filter)
                let playing = filter.liveOnly || (page?.events.contains { $0.live } ?? false)
                try? await Task.sleep(for: .seconds(playing ? 6 : 20))
            }
        }
        .task(id: app.address) { PredictionsAccount.shared.bind(wallet: app.address?.checksummed); await PredictionsAccount.shared.refresh() }
        #if DEBUG
        .task {
            let arguments = ProcessInfo.processInfo.arguments
            guard arguments.contains("-board-event") else { return }
            for _ in 0..<40 where page == nil { try? await Task.sleep(for: .milliseconds(300)) }
            let events = page?.events ?? []
            openEvent = events.first { $0.isGame && $0.live } ?? events.first { $0.isGame } ?? events.first
        }
        #endif
    }

    // MARK: Narrowing

    private var controls: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Menu {
                    Picker("Category", selection: Binding(get: { filter.category }, set: { choose(category: $0) })) {
                        ForEach(categories) { Text($0.name).tag($0.id) }
                    }
                } label: {
                    HStack(spacing: 8) {
                        Text(categoryName)
                        Image(systemName: "chevron.down").font(.system(size: 12, weight: .bold))
                    }
                    .font(.system(size: 16, weight: .semibold, design: .rounded))
                    .foregroundStyle(DeskColor.nightText.color)
                    .padding(.horizontal, 6)
                    .frame(height: 30)
                }
                .deskSecondaryButton()
                Spacer()
                Button {
                    UISelectionFeedbackGenerator().selectionChanged()
                    filter.liveOnly.toggle()
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: filter.liveOnly ? "checkmark.square.fill" : "square")
                            .font(.system(size: 19, weight: .medium))
                            .foregroundStyle(filter.liveOnly ? DeskColor.rise.color : DeskColor.nightMuted.color)
                            .contentTransition(.symbolEffect(.replace))
                        Text("Live only")
                            .font(.system(size: 15, weight: .medium, design: .rounded))
                            .foregroundStyle(DeskColor.nightText.color)
                    }
                    .frame(height: 42)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(filter.liveOnly ? .isSelected : [])
            }

            if filter.isSports, !sports.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        chip("All", symbol: nil, on: filter.sport == nil) { choose(sport: nil) }
                        ForEach(sports) { sport in
                            chip(sport.name, symbol: Self.sportSymbols[sport.id], on: filter.sport == sport.id) { choose(sport: sport.id) }
                        }
                    }
                    .padding(.horizontal, 16)
                }
                .padding(.horizontal, -16)
            }

            if filter.isSports, filter.sport != nil {
                HStack {
                    Menu {
                        Picker("League", selection: Binding(get: { filter.league ?? "" }, set: { filter.league = $0.isEmpty ? nil : $0 })) {
                            Text("All").tag("")
                            ForEach(leagues) { Text($0.name).tag($0.id) }
                        }
                    } label: {
                        HStack(spacing: 6) {
                            Text(leagues.first { $0.id == filter.league }?.name ?? "All").lineLimit(1)
                            Image(systemName: "arrowtriangle.down.fill").font(.system(size: 8))
                        }
                        .font(.system(size: 14, weight: .semibold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                        .padding(.horizontal, 2)
                    }
                    .deskSecondaryButton()
                    Spacer()
                    HStack(spacing: 6) {
                        ForEach(BoardFilter.Kind.allCases) { kind in
                            chip(kind.title, symbol: nil, on: filter.kind == kind) { filter.kind = kind }
                        }
                    }
                }
            }
        }
    }

    /// The leagues the menu offers: the ones this sport's unfiltered list was seen to have.
    private var leagues: [BoardNamed] {
        var all = filter
        all.league = nil
        let seen = (board.pages[all]?.leagues ?? []) + (page?.leagues ?? [])
        var ids = Set<String>()
        return seen.filter { ids.insert($0.id).inserted }
    }

    private func chip(_ title: String, symbol: String?, on: Bool, height: CGFloat = 32, action: @escaping () -> Void) -> some View {
        Button {
            UISelectionFeedbackGenerator().selectionChanged()
            action()
        } label: {
            HStack(spacing: 6) {
                if let symbol { Image(systemName: symbol).font(.system(size: 14, weight: .semibold)) }
                Text(title)
            }
            .font(.system(size: 14, weight: .semibold, design: .rounded))
            .foregroundStyle(on ? DeskColor.nightText.color : DeskColor.nightMuted.color)
            .padding(.horizontal, 12)
            .frame(height: height)
            .background(on ? Color.white.opacity(0.10) : Color.clear, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(Color.white.opacity(on ? 0.18 : 0.10), lineWidth: 1))
            .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
    }

    private func choose(category: String) {
        guard category != filter.category else { return }
        filter = BoardFilter(category: category, liveOnly: filter.liveOnly)
    }

    private func choose(sport: String?) {
        guard sport != filter.sport else { return }
        filter.sport = sport
        filter.league = nil
    }

    // MARK: The list

    @ViewBuilder private var rows: some View {
        if let page {
            if page.events.isEmpty {
                empty(filter.liveOnly ? "Nothing is being played right now." : "Nothing here at the moment.")
            } else {
                ForEach(page.events) { event in
                    Group {
                        if event.isGame && event.teams.count == 2 {
                            BoardGameCard(event: event, open: { openEvent = event }, pick: { choose($0, of: event) })
                        } else {
                            BoardQuestionCard(event: event, open: { openEvent = event }, pick: { choose($0, of: event) })
                        }
                    }
                    .task { if event.id == page.events.last?.id { await board.loadMore(filter) } }
                }
                if page.next != nil { ProgressView().frame(maxWidth: .infinity).padding(.vertical, 12) }
            }
        } else if board.failed.contains(filter) {
            empty("Markets couldn't load. Pull down to try again.")
        } else {
            ForEach(0..<4, id: \.self) { _ in
                RoundedRectangle(cornerRadius: 24, style: .continuous).fill(Color.white.opacity(0.05)).frame(height: 232)
            }
        }
    }

    private func empty(_ text: String) -> some View {
        Text(text)
            .font(.system(size: 15, weight: .medium, design: .rounded))
            .foregroundStyle(DeskColor.nightMuted.color)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 60)
    }

    private func choose(_ option: BoardOption, of event: BoardEvent) {
        UISelectionFeedbackGenerator().selectionChanged()
        pick = Pick(event: event, option: option)
    }
}
