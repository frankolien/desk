import Charts
import DeskUI
import SwiftUI

/// A ruler of lines (a handicap, a total) dragged sideways under a fixed marker: whichever
/// stop is under the marker is the line the two buttons above it are priced for.
struct BoardLineRuler: View {
    let lines: [BoardLine]
    @Binding var selected: Double
    @State private var position = ScrollPosition(idType: Double.self)

    private static let stop: CGFloat = 58

    var body: some View {
        GeometryReader { proxy in
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 0) {
                    ForEach(lines) { line in
                        let on = line.value == selected
                        Text(line.label)
                            .font(.system(size: on ? 17 : 15, weight: on ? .bold : .medium, design: .rounded).monospacedDigit())
                            .foregroundStyle(on ? DeskColor.nightText.color : DeskColor.nightMuted.color.opacity(0.75))
                            .frame(width: Self.stop, height: 34)
                            .contentShape(Rectangle())
                            .onTapGesture { withAnimation(.snappy(duration: 0.25)) { position.scrollTo(id: line.value, anchor: .center) } }
                            .id(line.value)
                    }
                }
                .scrollTargetLayout()
            }
            .contentMargins(.horizontal, max(0, (proxy.size.width - Self.stop) / 2), for: .scrollContent)
            .scrollTargetBehavior(.viewAligned)
            .scrollPosition($position, anchor: .center)
            .padding(.top, 10)
            .overlay(alignment: .top) {
                ZStack(alignment: .top) {
                    Rectangle().fill(Color.white.opacity(0.1)).frame(height: 1)
                    Image(systemName: "arrowtriangle.down.fill")
                        .font(.system(size: 9))
                        .foregroundStyle(DeskColor.rise.color)
                }
            }
            .mask(LinearGradient(stops: [.init(color: .clear, location: 0), .init(color: .black, location: 0.14), .init(color: .black, location: 0.86), .init(color: .clear, location: 1)], startPoint: .leading, endPoint: .trailing))
        }
        .frame(height: 46)
        // Starts on the line the buttons show; from then on the ruler leads and they follow.
        .onAppear { position.scrollTo(id: selected, anchor: .center) }
        .onChange(of: position.viewID(type: Double.self)) { _, under in
            if let under, under != selected { selected = under }
        }
        .sensoryFeedback(.selection, trigger: selected)
        .animation(.snappy(duration: 0.18), value: selected)
        #if DEBUG
        // Moves the ruler as a drag would, where nothing can drag it: the buttons must follow.
        .task {
            guard ProcessInfo.processInfo.arguments.contains("-board-ruler-moves"), let last = lines.last else { return }
            try? await Task.sleep(for: .seconds(5))
            withAnimation(.snappy(duration: 0.4)) { position.scrollTo(id: last.value, anchor: .center) }
        }
        #endif
    }
}

/// One event: who is playing and the score, how the odds have moved, and everything on it
/// that can be bet on. A match's spreads and totals are rulers; a question lists its answers.
struct BoardEventScreen: View {
    let summary: BoardEvent
    let app: AppModel
    /// Off in a sheet, where the drag handle closes it.
    var showsBack = true
    @Environment(\.dismiss) private var dismiss
    @State private var event: BoardEvent?
    @State private var range: PredictionRange = .fourHours
    @State private var series: [Series] = []
    @State private var scrubbed: Date?
    /// The line each ruler is on, by group; unset until the person moves it.
    @State private var chosen: [String: Double] = [:]
    @State private var pick: Pick?
    @State private var rules: Rules?
    @State private var showsAll = false

    struct Series: Identifiable {
        let id: String
        let label: String
        let color: Color
        let points: [(date: Date, price: Double)]
    }
    struct Pick: Identifiable { let option: BoardOption; let group: String; var id: String { option.id } }
    struct Rules: Identifiable { let title: String; let text: String; var id: String { title } }

    private var shown: BoardEvent { event ?? summary }
    private var account: PredictionsAccount { .shared }
    private var groups: [BoardGroup] { shown.groups ?? [BoardGroup(id: shown.isGame ? "result" : "answers", title: "Make your prediction", kind: shown.isGame ? "options" : "answers", options: shown.options, lines: nil, main: nil, rules: nil)] }

    var body: some View {
        ZStack(alignment: .top) {
            Color.black.ignoresSafeArea()
            DeskAurora().ignoresSafeArea()
            ScrollView(showsIndicators: false) {
                VStack(alignment: .leading, spacing: 22) {
                    bar
                    header
                    if shown.isGame, shown.teams.count == 2 { BoardScoreboard(event: shown, badge: 60).padding(.vertical, 2) }
                    chart
                    ForEach(groups) { group in section(group) }
                    if account.bets.contains(where: { $0.event == shown.id }) {
                        VStack(alignment: .leading, spacing: 6) {
                            heading("Your bets")
                            YourBets(app: app, including: { [id = shown.id] in $0.event == id }, empty: nil)
                        }
                    }
                    RecentBetResults(including: { [id = shown.id] in $0.event == id })
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 40)
            }
            #if DEBUG
            .defaultScrollAnchor(ProcessInfo.processInfo.arguments.contains("-board-scrolled") ? .bottom : .top)
            #endif
        }
        .toolbar(.hidden, for: .navigationBar)
        .toolbar(.hidden, for: .tabBar)
        .task { await refresh() }
        .task {
            account.bind(wallet: app.address?.checksummed)
            while !Task.isCancelled {
                await account.refresh()
                try? await Task.sleep(for: .seconds(account.running > 0 ? 5 : 20))
            }
        }
        .task(id: "\(range.rawValue)|\((shown.chart ?? []).map(\.token).joined(separator: ","))") { await loadChart() }
        .sheet(item: $pick) { pick in
            // The event is read again while the sheet is up; the ticket follows its prices.
            let live = option(pick.option.id, in: pick.group) ?? pick.option
            BetTicketSheet(app: app, ticket: BetTicket(event: shown, option: live, group: groups.first { $0.id == pick.group }), first: live.side == 0)
                .presentationDragIndicator(.visible)
        }
        .sheet(item: $rules) { rules in
            NavigationStack {
                ScrollView {
                    Text(rules.text)
                        .font(.system(size: 15, design: .rounded))
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(20)
                }
                .navigationTitle(rules.title)
                .navigationBarTitleDisplayMode(.inline)
            }
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        #if DEBUG
        .task {
            let arguments = ProcessInfo.processInfo.arguments
            guard arguments.contains("-board-ticket") else { return }
            try? await Task.sleep(for: .seconds(3))
            if let group = groups.first, let option = group.options?.first { pick = Pick(option: option, group: group.id) }
        }
        #endif
    }

    // MARK: Top

    private var bar: some View {
        HStack {
            if showsBack {
            Button { dismiss() } label: {
                Image(systemName: "chevron.left")
                    .font(.system(size: 18, weight: .bold))
                    .foregroundStyle(DeskColor.nightText.color)
                    .frame(width: 44, height: 44, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Back")
            }
            Spacer()
            if shown.live { BoardLiveLabel() }
        }
        .frame(minHeight: showsBack ? nil : 18)
        .padding(.bottom, showsBack ? -10 : 0)
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 12) {
                PredictionImage(url: shown.imageURL, size: 52)
                Text(shown.title)
                    .font(.system(size: 19, weight: .bold, design: .rounded))
                    .foregroundStyle(DeskColor.nightText.color)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Text([Optional("\(PredictionFormat.volume(shown.volume)) Vol"), shown.leagueName, shown.timing()].compactMap { $0 }.joined(separator: " · "))
                .font(.system(size: 13, weight: .medium, design: .rounded).monospacedDigit())
                .foregroundStyle(DeskColor.nightMuted.color)
        }
    }

    // MARK: Chart

    private var chart: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 4) {
                ForEach(PredictionRange.allCases) { one in
                    Button { range = one } label: {
                        Text(one.rawValue)
                            .font(.system(size: 13, weight: .semibold, design: .rounded))
                            .foregroundStyle(range == one ? DeskColor.nightText.color : DeskColor.nightMuted.color)
                            .padding(.horizontal, 12)
                            .frame(height: 30)
                            .background(range == one ? Color.white.opacity(0.1) : .clear, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }

            if series.contains(where: { $0.points.count > 1 }) {
                Chart {
                    ForEach(series) { line in
                        ForEach(line.points, id: \.date) { point in
                            LineMark(x: .value("Time", point.date), y: .value("Chance", point.price * 100), series: .value("Answer", line.id))
                                .foregroundStyle(line.color)
                                .lineStyle(.init(lineWidth: 2, lineCap: .round, lineJoin: .round))
                                .interpolationMethod(.monotone)
                        }
                        // Where each line stands now, or under the finger.
                        if let at = point(of: line) {
                            PointMark(x: .value("Time", at.date), y: .value("Chance", at.price * 100))
                                .symbolSize(180)
                                .foregroundStyle(line.color.opacity(0.22))
                            PointMark(x: .value("Time", at.date), y: .value("Chance", at.price * 100))
                                .symbolSize(46)
                                .foregroundStyle(line.color)
                        }
                    }
                    if let scrubbed {
                        RuleMark(x: .value("Time", scrubbed)).foregroundStyle(Color.white.opacity(0.22)).lineStyle(.init(lineWidth: 1))
                    }
                }
                .chartYScale(domain: 0...100)
                .chartYAxis {
                    AxisMarks(position: .trailing, values: [0, 20, 40, 60, 80, 100]) { value in
                        AxisGridLine().foregroundStyle(Color.white.opacity(0.06))
                        AxisValueLabel { if let percent = value.as(Double.self) { Text("\(Int(percent))%") } }
                            .foregroundStyle(DeskColor.nightMuted.color)
                    }
                }
                .chartXAxis {
                    AxisMarks(values: .automatic(desiredCount: 4)) { _ in
                        AxisValueLabel(format: range == .fourHours || range == .day ? .dateTime.hour() : .dateTime.day().month(.abbreviated))
                            .foregroundStyle(DeskColor.nightMuted.color)
                    }
                }
                .chartXSelection(value: $scrubbed)
                .frame(height: 200)
            } else {
                RoundedRectangle(cornerRadius: 16, style: .continuous).fill(Color.white.opacity(0.04)).frame(height: 200)
            }

            // The legend reads the moment under the finger, or now.
            FlowRow(spacing: 14, lineSpacing: 6) {
                ForEach(series) { line in
                    HStack(spacing: 6) {
                        Circle().fill(line.color).frame(width: 7, height: 7)
                        Text(line.label).lineLimit(1)
                        if let at = point(of: line) {
                            Text("\(Int((at.price * 100).rounded()))%")
                                .monospacedDigit()
                                .foregroundStyle(DeskColor.nightMuted.color)
                                .contentTransition(.numericText())
                        }
                    }
                    .font(.system(size: 13, weight: .semibold, design: .rounded))
                    .foregroundStyle(DeskColor.nightText.color)
                }
            }
        }
    }

    private func point(of line: Series) -> (date: Date, price: Double)? {
        guard let scrubbed else { return line.points.last }
        return line.points.last(where: { $0.date <= scrubbed }) ?? line.points.first
    }

    // MARK: What can be bet on

    private func heading(_ title: String, rules: String? = nil) -> some View {
        HStack {
            Text(title)
                .font(.system(size: 17, weight: .bold, design: .rounded))
                .foregroundStyle(DeskColor.nightText.color)
            Spacer()
            if let rules, !rules.isEmpty {
                Button { self.rules = Rules(title: title == "Make your prediction" ? "Rules" : "\(title) rules", text: rules) } label: {
                    HStack(spacing: 5) {
                        Text("Rules")
                        Image(systemName: "info.circle")
                    }
                    .font(.system(size: 14, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
    }

    @ViewBuilder private func section(_ group: BoardGroup) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            heading(group.title, rules: group.rules)
            switch group.kind {
            case "lines":
                if let lines = group.lines, !lines.isEmpty {
                    let at = chosen[group.id] ?? lines[min(max(group.main ?? 0, 0), lines.count - 1)].value
                    let line = lines.first { $0.value == at } ?? lines[0]
                    HStack(spacing: 8) {
                        ForEach(line.options) { option in
                            BoardOptionButton(option: option, height: 48) { choose(option, in: group) }
                        }
                    }
                    BoardLineRuler(lines: lines, selected: Binding(get: { at }, set: { chosen[group.id] = $0 }))
                }
            case "answers":
                let options = group.options ?? []
                VStack(spacing: 12) {
                    ForEach(showsAll ? options : Array(options.prefix(6))) { option in
                        BoardAnswerRow(option: option, single: options.count == 1) { choose($0, in: group) }
                    }
                }
                if options.count > 6 {
                    Button { withAnimation(.snappy(duration: 0.25)) { showsAll.toggle() } } label: {
                        Text(showsAll ? "Show less" : "Show \(options.count - 6) more")
                            .font(.system(size: 14, weight: .semibold, design: .rounded))
                            .foregroundStyle(DeskColor.nightText.color)
                            .frame(maxWidth: .infinity)
                            .frame(height: 40)
                            .background(Color.white.opacity(0.06), in: Capsule())
                            .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                }
            default:
                HStack(spacing: 8) {
                    ForEach(group.options ?? []) { option in
                        BoardOptionButton(option: option, height: 48) { choose(option, in: group) }
                    }
                }
            }
        }
    }

    private func choose(_ option: BoardOption, in group: BoardGroup) {
        UISelectionFeedbackGenerator().selectionChanged()
        pick = Pick(option: option, group: group.id)
    }

    /// The same button in the event as it is now.
    private func option(_ id: String, in group: String) -> BoardOption? {
        guard let group = groups.first(where: { $0.id == group }) else { return nil }
        let all = (group.options ?? []) + (group.lines ?? []).flatMap(\.options)
        if let exact = all.first(where: { $0.id == id }) { return exact }
        // The No of an answer isn't a button of its own: it is the other side of its Yes.
        return all.first(where: { "\($0.market):\($0.side == 0 ? 1 : 0)" == id })?.other
    }

    // MARK: Reading

    /// The whole event, then again every few seconds while the page is open: faster while
    /// the game is being played.
    private func refresh() async {
        while !Task.isCancelled {
            if let fresh = try? await BoardAPI.event(id: summary.id) {
                withAnimation(.snappy(duration: 0.25)) { event = fresh }
            }
            try? await Task.sleep(for: .seconds(shown.live ? 4 : 12))
        }
    }

    private func loadChart() async {
        let lines = shown.chart ?? []
        guard !lines.isEmpty, let history = try? await PredictionAPI.history(tokens: lines.map(\.token), range: range) else { return }
        series = lines.compactMap { line in
            guard let read = history.series.first(where: { $0.token == line.token }) else { return nil }
            let points = read.points.compactMap { $0.count == 2 ? (date: Date(timeIntervalSince1970: $0[0]), price: $0[1]) : nil }
            return Series(id: line.token, label: line.label, color: Color.boardInk(line.color) ?? .white, points: points)
        }
    }
}

/// Lays its children out in a row and wraps to the next when one doesn't fit.
struct FlowRow: Layout {
    var spacing: CGFloat = 8
    var lineSpacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity
        var x: CGFloat = 0, y: CGFloat = 0, row: CGFloat = 0, widest: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(.unspecified)
            if x > 0, x + size.width > width { x = 0; y += row + lineSpacing; row = 0 }
            x += size.width + spacing
            row = max(row, size.height)
            widest = max(widest, x - spacing)
        }
        return CGSize(width: min(widest, width), height: y + row)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX, y = bounds.minY, row: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(.unspecified)
            if x > bounds.minX, x + size.width > bounds.maxX { x = bounds.minX; y += row + lineSpacing; row = 0 }
            view.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            row = max(row, size.height)
        }
    }
}
