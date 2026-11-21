import DeskUI
import SwiftUI

/// How a finished (or running) bet reads: its colour, its word and its amount.
@MainActor private extension BetHistory.Row {
    var tint: Color {
        switch outcome {
        case .won: DeskColor.rise.color
        case .lost: DeskColor.fall.color
        case .sold: (pnl ?? 0) >= 0 ? DeskColor.rise.color : DeskColor.fall.color
        case .open: .secondary
        }
    }

    var word: String {
        switch outcome {
        case .won: collecting ? "Won · collecting" : "Won"
        case .lost: "Lost"
        case .sold: "Sold"
        case .open: "Live"
        }
    }

    var amount: String {
        guard let pnl else { return DisplayCurrency.shared.format(staked) }
        return DisplayCurrency.shared.format(pnl, signed: true)
    }

    /// "Bitcoin · 4:15–4:20 PM" for an Up or Down round, otherwise the event's own title.
    var shortTitle: String {
        guard isUpDown, let coin = title.components(separatedBy: " Up or Down").first, let window else { return title }
        return "\(coin) · \(window)"
    }

    var window: String? {
        guard let opens, let closes else { return nil }
        let start = Date(timeIntervalSince1970: opens), end = Date(timeIntervalSince1970: closes)
        let time = Date.FormatStyle.dateTime.hour().minute()
        // The formatter puts a narrow no-break space before AM/PM; drop the first one only.
        let startText = start.formatted(time).replacingOccurrences(of: "\\s?[AP]M$", with: "", options: .regularExpression)
        return "\(startText)–\(end.formatted(time))"
    }

    var cents: String? {
        guard let price else { return nil }
        let value = price * 100
        return value < 1 ? String(format: "%.1f¢", value) : "\(Int(value.rounded()))¢"
    }

    var stakeLine: String {
        "\(pick) · \(DisplayCurrency.shared.format(staked))" + (cents.map { " at \($0)" } ?? "")
    }
}

/// The event's picture, or the side's mark where there is none.
private struct BetMark: View {
    let row: BetHistory.Row
    var size: CGFloat = 38

    var body: some View {
        AsyncImage(url: row.image.flatMap(URL.init(string:))) { image in
            image.resizable().scaledToFill()
        } placeholder: {
            Image(systemName: "chart.line.uptrend.xyaxis").foregroundStyle(.secondary)
        }
        .frame(width: size, height: size)
        .background(Color.white.opacity(0.08))
        .clipShape(Circle())
        .overlay(alignment: .bottomTrailing) {
            Image(systemName: row.outcome == .won ? "checkmark" : row.outcome == .lost ? "xmark" : row.outcome == .sold ? "arrow.uturn.left" : "clock")
                .font(.system(size: size * 0.22, weight: .heavy))
                .foregroundStyle(.black)
                .frame(width: size * 0.42, height: size * 0.42)
                .background(row.outcome == .open ? Color.secondary : row.tint, in: Circle())
                .overlay(Circle().stroke(Color.black, lineWidth: 1.5))
                .offset(x: 3, y: 3)
        }
    }
}

struct BetHistoryRowView: View {
    let row: BetHistory.Row

    var body: some View {
        HStack(spacing: 12) {
            BetMark(row: row)
            VStack(alignment: .leading, spacing: 3) {
                Text(row.shortTitle)
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                Text(row.stakeLine)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 3) {
                Text(row.amount)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(row.outcome == .open ? .primary : row.tint)
                Text(row.word)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(row.outcome == .open ? .secondary : row.tint)
            }
        }
        .monospacedDigit()
        .padding(.vertical, 4)
        .contentShape(Rectangle())
    }
}

/// Every bet the person has placed, newest first, grouped by day, with the net at the top.
struct BetHistorySheet: View {
    var including: (BetHistory.Row) -> Bool = { _ in true }
    var title = "Bet history"
    @State private var filter: Filter = .all
    @Environment(\.dismiss) private var dismiss

    enum Filter: String, CaseIterable { case all = "All", won = "Won", lost = "Lost", sold = "Sold" }

    private var store: BetHistoryStore { .shared }
    private var rows: [BetHistory.Row] { (store.history?.rows ?? []).filter(including) }
    private var shown: [BetHistory.Row] {
        switch filter {
        case .all: rows
        case .won: rows.filter { $0.outcome == .won }
        case .lost: rows.filter { $0.outcome == .lost }
        case .sold: rows.filter { $0.outcome == .sold }
        }
    }

    private var days: [(day: Date, rows: [BetHistory.Row])] {
        let calendar = Calendar.current
        let grouped = Dictionary(grouping: shown) { calendar.startOfDay(for: $0.placed ?? .distantPast) }
        return grouped.keys.sorted(by: >).map { ($0, grouped[$0] ?? []) }
    }

    var body: some View {
        NavigationStack {
            List {
                if store.history == nil {
                    Section {
                        if store.failed {
                            ContentUnavailableView("History unavailable", systemImage: "wifi.exclamationmark",
                                                   description: Text("Your bets couldn't be read right now. Pull to try again."))
                        } else {
                            HStack { Spacer(); ProgressView(); Spacer() }.padding(.vertical, 30)
                        }
                    }
                } else if rows.isEmpty {
                    ContentUnavailableView("No bets yet", systemImage: "chart.line.uptrend.xyaxis",
                                           description: Text("Every bet you place shows up here, with how it ended."))
                } else {
                    Section { summary }
                    Section {
                        Picker("Show", selection: $filter) {
                            ForEach(Filter.allCases, id: \.self) { Text($0.rawValue) }
                        }
                        .pickerStyle(.segmented)
                        .listRowBackground(Color.clear)
                        .listRowInsets(EdgeInsets())
                    }
                    ForEach(days, id: \.day) { day in
                        Section(Self.dayTitle(day.day)) {
                            ForEach(day.rows) { row in
                                NavigationLink { BetHistoryDetail(row: row) } label: { BetHistoryRowView(row: row) }
                            }
                        }
                    }
                    if store.history?.complete == false {
                        Section { Text("Older bets couldn't all be read just now.").font(.footnote).foregroundStyle(.secondary) }
                    }
                }
            }
            .refreshable { await store.load(owner: PredictionsAccount.shared.owner, force: true) }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .preferredColorScheme(.dark)
        .task { await store.load(owner: PredictionsAccount.shared.owner, force: true) }
    }

    /// The net of every bet that has ended, and what it was made of.
    private var summary: some View {
        let ended = rows.filter { $0.outcome != .open && !$0.collecting }
        let net = ended.compactMap(\.pnl).reduce(0, +)
        let staked = ended.reduce(0) { $0 + $1.staked }
        let fees = rows.reduce(0) { $0 + $1.fee }
        let count = { (outcome: BetHistory.Row.Outcome) in rows.filter { $0.outcome == outcome }.count }
        return VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Net on finished bets").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                Text(DisplayCurrency.shared.format(net, signed: true))
                    .font(.system(size: 34, weight: .bold, design: .rounded))
                    .foregroundStyle(net >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
                Text("on \(DisplayCurrency.shared.format(staked)) staked · \(DisplayCurrency.shared.format(fees)) of it Jupiter's fees")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            HStack(spacing: 8) {
                stat("\(count(.won))", "won", DeskColor.rise.color)
                stat("\(count(.lost))", "lost", DeskColor.fall.color)
                stat("\(count(.sold))", "sold", .primary)
                if count(.open) > 0 { stat("\(count(.open))", "live", .secondary) }
            }
        }
        .monospacedDigit()
        .padding(.vertical, 6)
    }

    private func stat(_ value: String, _ label: String, _ tint: Color) -> some View {
        VStack(spacing: 1) {
            Text(value).font(.headline).foregroundStyle(tint)
            Text(label).font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 8)
        .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    static func dayTitle(_ day: Date) -> String {
        let calendar = Calendar.current
        if calendar.isDateInToday(day) { return "Today" }
        if calendar.isDateInYesterday(day) { return "Yesterday" }
        return day.formatted(.dateTime.weekday(.abbreviated).month(.abbreviated).day())
    }
}

/// One bet in full: what went in, how the round went, what came back, and the transactions that
/// prove it.
struct BetHistoryDetail: View {
    let row: BetHistory.Row
    @Environment(\.openURL) private var openURL

    private var headline: String {
        let money = DisplayCurrency.shared
        switch row.outcome {
        case .won: return row.collecting
            ? "Won. \(money.format(row.shares)) is being collected"
            : "Won \(money.format(row.pnl ?? 0))"
        case .lost: return "Lost \(money.format(abs(row.pnl ?? row.staked)))"
        case .sold: return "Sold for \(money.format(row.returned ?? 0))"
        case .open: return "Running"
        }
    }

    /// How the round went, said plainly.
    private var resultLine: String? {
        guard let won = row.sideWon else { return nil }
        let side = row.pick
        switch row.outcome {
        case .sold:
            return won
                ? "\(side) went on to win. Holding it would have paid \(DisplayCurrency.shared.format(row.held ?? row.shares))."
                : "\(side) went on to lose. Selling saved \(DisplayCurrency.shared.format(row.returned ?? 0))."
        default:
            return won ? "\(side) won the round." : "\(side) lost the round."
        }
    }

    var body: some View {
        Form {
            Section {
                HStack(spacing: 14) {
                    BetMark(row: row, size: 48)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(row.title).font(.subheadline.weight(.semibold)).lineLimit(2)
                        Text(headline).font(.title3.weight(.bold)).foregroundStyle(row.outcome == .open ? .primary : row.tint)
                    }
                }
                .padding(.vertical, 4)
                if let resultLine { Text(resultLine).font(.subheadline).foregroundStyle(.secondary) }
            }
            Section("Your bet") {
                LabeledContent("Side", value: row.pick)
                LabeledContent("Staked", value: DisplayCurrency.shared.format(row.staked))
                LabeledContent("Jupiter's fee", value: DisplayCurrency.shared.format(row.fee))
                if let cents = row.cents { LabeledContent("Price", value: "\(cents) a share") }
                LabeledContent("Shares", value: String(format: "%.2f", row.shares))
                LabeledContent("Pays if right", value: DisplayCurrency.shared.format(row.shares))
                if let placed = row.placed {
                    LabeledContent("Placed", value: placed.formatted(.dateTime.month(.abbreviated).day().hour().minute().second()))
                }
                if row.isUpDown, let window = row.window { LabeledContent("Round", value: window) }
            }
            if row.outcome != .open {
                Section("How it ended") {
                    if let returned = row.returned {
                        LabeledContent(row.outcome == .sold ? "Sold for" : row.outcome == .won ? "Paid out" : "Came back", value: DisplayCurrency.shared.format(returned))
                    }
                    if let pnl = row.pnl {
                        LabeledContent("Profit") {
                            Text(DisplayCurrency.shared.format(pnl, signed: true)).foregroundStyle(pnl >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
                        }
                    }
                    if let ended = row.endedAt {
                        LabeledContent("Ended", value: Date(timeIntervalSince1970: ended).formatted(.dateTime.month(.abbreviated).day().hour().minute().second()))
                    }
                }
            }
            Section {
                if let signature = row.signature { proof("The bet on Solana", signature) }
                if let signature = row.endSignature { proof(row.outcome == .sold ? "The sale on Solana" : row.outcome == .won ? "The payout on Solana" : "The settlement on Solana", signature) }
            } footer: {
                Text("Every bet is a public Solana transaction, filled by Jupiter from Polymarket's market.")
            }
        }
        .monospacedDigit()
        .navigationTitle(row.isUpDown ? row.shortTitle : "Bet")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func proof(_ label: String, _ signature: String) -> some View {
        Button {
            if let url = URL(string: "https://solscan.io/tx/\(signature)") { openURL(url) }
        } label: {
            LabeledContent(label) { Image(systemName: "arrow.up.right.square") }
        }
    }
}

/// The last few finished bets under the open ones, so a bet that ends turns into a result
/// instead of disappearing, with the full history a tap away.
struct RecentBetResults: View {
    var limit = 3
    var heading = "Results"
    var including: (BetHistory.Row) -> Bool = { _ in true }
    @State private var showsAll = false
    @State private var opened: BetHistory.Row?

    private var store: BetHistoryStore { .shared }
    private var account: PredictionsAccount { .shared }
    private var finished: [BetHistory.Row] {
        (store.history?.rows ?? []).filter { including($0) && $0.outcome != .open }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if !finished.isEmpty {
                HStack {
                    Text(heading).font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
                    Spacer()
                    Button("See all") { showsAll = true }
                        .font(.subheadline.weight(.semibold))
                }
                .padding(.top, 8)
                ForEach(finished.prefix(limit)) { row in
                    Button { opened = row } label: { BetHistoryRowView(row: row) }
                        .buttonStyle(.plain)
                }
            }
        }
        .task(id: "\(account.owner ?? "")|\(account.bets.map(\.id).joined())|\(account.bets.filter(\.claimable).count)") {
            await store.load(owner: account.owner)
        }
        #if DEBUG
        .task {
            let arguments = ProcessInfo.processInfo.arguments
            try? await Task.sleep(for: .seconds(2))
            if arguments.contains("-open-bet-history") { showsAll = true }
            if arguments.contains("-open-bet-result") { opened = finished.first { $0.outcome == .sold } ?? finished.first }
        }
        #endif
        .sheet(isPresented: $showsAll){ BetHistorySheet(including: including) }
        .sheet(item: $opened) { row in
            NavigationStack {
                BetHistoryDetail(row: row)
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { opened = nil } } }
            }
            .preferredColorScheme(.dark)
        }
    }
}
