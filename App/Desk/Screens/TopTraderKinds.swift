import DeskUI
import SwiftUI

/// What the Top traders list is narrowed to. All is one ranking by the week's profit across
/// every venue; each kind after it is ranked on its own measure (perps by profit, bets by
/// profit taken this month, token wallets by profit taken).
enum TopTraderKind: String, CaseIterable, Identifiable {
    case all = "All", perps = "Perps", predictions = "Predictions", memecoins = "Memecoins"
    var id: String { rawValue }
}

/// A prediction trader's record on the venue Desk bets through: `view=board-leaders` for the
/// month's ranking, `view=board-trader` for one wallet, all time.
struct BetLeader: Decodable, Identifiable, Equatable {
    struct Bet: Decodable, Equatable, Identifiable {
        let title: String
        let side: String
        let kind: String
        let at: Double
        var id: String { "\(at)-\(title)" }
    }
    let owner: String
    let pnl: Double
    let volume: Double
    let bets: Int
    let wins: Int
    let winRate: Double
    /// What they mostly bet on ("updown", "sports", "crypto", …), and how much of it that is.
    let focus: String?
    let share: Double?
    let last: Bet?
    let recent: [Bet]?
    var id: String { owner }
}

/// A narrowing of the prediction traders by what they mostly bet on.
enum BetFocus: String, CaseIterable, Identifiable {
    case all = "All bets", updown = "Up or Down", sports = "Sports", crypto = "Crypto", politics = "Politics"
    var id: String { rawValue }

    func includes(_ leader: BetLeader) -> Bool {
        switch self {
        case .all: true
        case .updown: leader.focus == "updown"
        case .sports: leader.focus == "sports" || leader.focus == "esports"
        case .crypto: leader.focus == "crypto"
        case .politics: leader.focus == "politics"
        }
    }

    static func title(_ kind: String?) -> String? {
        switch kind {
        case "updown": "Up or Down"
        case "sports": "sports"
        case "esports": "esports"
        case "crypto": "crypto"
        case "politics": "politics"
        case "economics", "finance": "the economy"
        case "tech": "tech"
        case "culture": "culture"
        default: nil
        }
    }
}

/// A wallet rated as smart money, summed over its buys in the Smart Money feed.
struct TokenLeader: Identifiable, Equatable {
    let wallet: String
    let chain: String
    let winRate: Double?
    let realized: Double
    let symbols: [String]
    var id: String { wallet }

    /// Wallets from the feed's buys of small tokens, by profit taken. Under $100M of market
    /// value is what the feed carries almost entirely; anything larger isn't a memecoin.
    static func memecoins(from trades: [SmartMoneyTrade]) -> [TokenLeader] {
        var byWallet: [String: [SmartMoneyTrade]] = [:]
        for trade in trades where trade.side != "sell" && (trade.marketCap ?? 0) < 100_000_000 {
            guard let wallet = trade.wallet, !wallet.isEmpty else { continue }
            byWallet[wallet, default: []].append(trade)
        }
        return byWallet.map { wallet, buys in
            var symbols: [String] = []
            for buy in buys.sorted(by: { ($0.time ?? 0) > ($1.time ?? 0) }) where !symbols.contains(buy.symbol) { symbols.append(buy.symbol) }
            return TokenLeader(wallet: wallet, chain: buys[0].chainName, winRate: buys.compactMap(\.winRate).max(),
                               realized: buys.compactMap(\.realized).max() ?? 0, symbols: symbols)
        }
        .filter { $0.realized > 0 }
        .sorted { $0.realized > $1.realized }
    }
}

/// The chips that pick a kind.
struct TopTraderKindPicker: View {
    @Binding var kind: TopTraderKind

    var body: some View {
        HStack(spacing: 8) {
            ForEach(TopTraderKind.allCases) { item in
                Button {
                    UISelectionFeedbackGenerator().selectionChanged()
                    withAnimation(.snappy(duration: 0.2)) { kind = item }
                } label: {
                    Text(item.rawValue)
                        .font(.system(size: 13, weight: .bold, design: .rounded))
                        .foregroundStyle(kind == item ? DeskColor.night.color : DeskColor.nightText.color)
                        .padding(.horizontal, 14)
                        .frame(height: 32)
                        .background(kind == item ? DeskColor.nightText.color : Color.white.opacity(0.08), in: Capsule())
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
            }
            Spacer(minLength: 0)
        }
    }
}

/// One row of a ranked list, the shape the perp rows have: rank, face, name, a line under it,
/// money on the right.
private struct RankedRow: View {
    let rank: Int
    let address: String
    let name: String
    let detail: String
    let money: Double
    var isFollowed = false
    let isLast: Bool

    var body: some View {
        HStack(spacing: 14) {
            Text("\(rank)")
                .font(.system(size: 13, weight: .semibold, design: .rounded).monospacedDigit())
                .foregroundStyle(rank <= 3 ? DeskColor.nightText.color : DeskColor.nightMuted.color)
                .frame(width: 20, alignment: .leading)
            TraderAvatar(address: address, size: 44)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(name)
                        .font(.system(size: 16, weight: .semibold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                        .lineLimit(1)
                    if isFollowed {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.system(size: 12))
                            .foregroundStyle(DeskColor.nightMuted.color)
                    }
                }
                Text(detail)
                    .font(.system(size: 13, weight: .medium, design: .rounded).monospacedDigit())
                    .foregroundStyle(DeskColor.nightMuted.color)
                    .lineLimit(1)
            }
            .layoutPriority(1)
            Spacer(minLength: 8)
            Text(TraderFormat.compact(money, signed: true))
                .font(.system(size: 16, weight: .semibold, design: .rounded).monospacedDigit())
                .foregroundStyle((money >= 0 ? DeskColor.rise : DeskColor.fall).color)
                .fixedSize()
        }
        .padding(.vertical, 13)
        .overlay(alignment: .bottom) {
            if !isLast {
                Rectangle().fill(Color.white.opacity(0.07)).frame(height: 0.5).padding(.leading, 78)
            }
        }
        .contentShape(Rectangle())
    }
}

private func shortAddress(_ address: String) -> String { address.prefix(4) + "…" + address.suffix(4) }
@MainActor private func traderName(_ address: String) -> String {
    if let name = TrackedWallets.shared.wallet(for: address)?.name, !name.isEmpty { return name }
    return IdentityDirectory.shared.displayName(for: address)
}

private struct EmptyLine: View {
    let text: String
    var body: some View {
        Text(text)
            .font(.system(size: 14, weight: .medium, design: .rounded))
            .foregroundStyle(DeskColor.nightMuted.color)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 18)
    }
}

/// The week's best across every venue Desk can read a ranking from, each row saying where the
/// profit was made. When the ranking can't be read the caller is told, and shows a kind instead.
struct TopGlobalTraders: View {
    let onOpen: (String) -> Void
    let onUnavailable: () -> Void
    @State private var traders: [GlobalTrader] = []
    @State private var loaded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !loaded {
                ProgressView().frame(maxWidth: .infinity).padding(.top, 30)
            } else if traders.isEmpty {
                EmptyLine(text: "The global ranking couldn't be read right now.")
            } else {
                LazyVStack(spacing: 0) {
                    ForEach(Array(traders.enumerated()), id: \.element.id) { index, trader in
                        Button { onOpen(trader.address) } label: {
                            RankedRow(rank: index + 1, address: trader.address, name: name(trader), detail: Self.detail(trader),
                                      money: trader.pnl, isFollowed: TrackedWallets.shared.isTracking(trader.address), isLast: index == traders.count - 1)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.top, 6)
            }
            Text("The last 7 days on Hyperliquid, Jupiter's perps and predictions, known Solana traders, and token wallets on Ethereum, Base and BNB Chain. Perps count open positions; tokens and bets count profit taken. Past results don't predict future ones.")
                .font(.system(size: 12, weight: .medium, design: .rounded))
                .foregroundStyle(DeskColor.nightMuted.color.opacity(0.7))
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, 18)
        }
        .task {
            for attempt in 0..<3 {
                if let fresh = try? await BoardAPI.topTraders(), !fresh.isEmpty {
                    for trader in fresh { TraderPeekStore.shared.note(trader.address, name: trader.name, from: trader.from, pnl7d: trader.pnl) }
                    withAnimation(.snappy) { traders = fresh; loaded = true }
                    await IdentityDirectory.shared.resolve(fresh.map(\.address))
                    return
                }
                if Task.isCancelled { return }
                try? await Task.sleep(for: .seconds(2 * Double(attempt + 1)))
            }
            loaded = true
            onUnavailable()
        }
    }

    /// Their own name first: the one they chose, a name service's, then the venue's.
    private func name(_ trader: GlobalTrader) -> String {
        if let own = TrackedWallets.shared.wallet(for: trader.address)?.name, !own.isEmpty { return own }
        if let known = IdentityDirectory.shared.name(for: trader.address) { return known }
        return trader.name ?? IdentityDirectory.shared.displayName(for: trader.address)
    }

    /// Where the profit was made, and the venue's own note when the row has room for both.
    static func detail(_ trader: GlobalTrader) -> String {
        guard let note = trader.note, !note.isEmpty, trader.from.count + note.count <= 27 else { return trader.from }
        return trader.from + " · " + note
    }
}

/// The month's best prediction traders, narrowed by what they mostly bet on.
struct TopBetTraders: View {
    let focus: BetFocus
    let onOpen: (String) -> Void
    @State private var leaders: [BetLeader] = []
    @State private var loaded = false

    private var shown: [BetLeader] { leaders.filter(focus.includes) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !loaded {
                ProgressView().frame(maxWidth: .infinity).padding(.top, 30)
            } else if leaders.isEmpty {
                EmptyLine(text: "The prediction ranking couldn't be read right now.")
            } else if shown.isEmpty {
                EmptyLine(text: "None of this month's top traders mostly bet on \(focus.rawValue.lowercased() == "up or down" ? "Up or Down" : focus.rawValue.lowercased()).")
            } else {
                LazyVStack(spacing: 0) {
                    ForEach(Array(shown.enumerated()), id: \.element.id) { index, leader in
                        Button { onOpen(leader.owner) } label: {
                            RankedRow(rank: index + 1, address: leader.owner, name: traderName(leader.owner), detail: Self.detail(leader),
                                      money: leader.pnl, isFollowed: TrackedWallets.shared.isTracking(leader.owner), isLast: index == shown.count - 1)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.top, 6)
            }
            Text("Profit taken this month on Jupiter's prediction markets, for wallets with ten bets or more, and what each mostly bets on. Past results don't predict future ones.")
                .font(.system(size: 12, weight: .medium, design: .rounded))
                .foregroundStyle(DeskColor.nightMuted.color.opacity(0.7))
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, 18)
        }
        .task {
            for attempt in 0..<3 {
                if let fresh = try? await BoardAPI.leaders() {
                    for leader in fresh { TraderPeekStore.shared.note(leader.owner, from: "Predictions on Jupiter", monthBets: leader) }
                    withAnimation(.snappy) { leaders = fresh; loaded = true }
                    return
                }
                try? await Task.sleep(for: .seconds(2 * Double(attempt + 1)))
            }
            loaded = true
        }
    }

    /// "34/70 won · sports": the record, and what they mostly bet on.
    static func detail(_ leader: BetLeader) -> String {
        let record = "\(leader.wins)/\(leader.bets) won"
        return BetFocus.title(leader.focus).map { record + " · " + $0 } ?? record
    }
}

/// A known memecoin trader (view=kol-leaders): name, X handle and picture from Solana Tracker,
/// and what they took in profit this week.
struct KnownTrader: Decodable, Identifiable, Equatable {
    let owner: String
    let name: String
    let x: String?
    let avatar: String?
    let pnl: Double
    let volume: Double?
    var id: String { owner }
}

/// The memecoin traders people know, by profit taken this week, each with their own name and
/// picture. Without the known-trader list, the rated wallets buying small tokens stand in.
struct TopTokenTraders: View {
    let onOpen: (String) -> Void
    @State private var known: [KnownTrader] = []
    @State private var knownLoaded = false
    @State private var feed = SmartMoneyFeedModel()

    private var leaders: [TokenLeader] { TokenLeader.memecoins(from: feed.monad + feed.trades) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !knownLoaded {
                ProgressView().frame(maxWidth: .infinity).padding(.top, 30)
            } else if !known.isEmpty {
                LazyVStack(spacing: 0) {
                    ForEach(Array(known.enumerated()), id: \.element.id) { index, trader in
                        Button { onOpen(trader.owner) } label: {
                            RankedRow(rank: index + 1, address: trader.owner, name: trader.name,
                                      detail: [trader.x.map { "@\($0)" }, trader.volume.map { "\(TraderFormat.compact($0)) traded" }].compactMap { $0 }.joined(separator: " · "),
                                      money: trader.pnl, isFollowed: TrackedWallets.shared.isTracking(trader.owner), isLast: index == known.count - 1)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.top, 6)
                footnote("Known traders on Solana by profit taken in the last 7 days, from Solana Tracker. Past results don't predict future ones.")
            } else {
                smartMoney
            }
        }
        .task {
            if let fresh = try? await BoardAPI.knownTraders(), !fresh.isEmpty {
                await IdentityDirectory.shared.resolve(fresh.map(\.owner))
                for trader in fresh { TraderPeekStore.shared.note(trader.owner, name: trader.name, from: "Memecoins on Solana", pnl7d: trader.pnl) }
                withAnimation(.snappy) { known = fresh }
            }
            knownLoaded = true
        }
    }

    @ViewBuilder private var smartMoney: some View {
        Group {
            if !feed.loaded {
                ProgressView().frame(maxWidth: .infinity).padding(.top, 30)
            } else if leaders.isEmpty {
                EmptyLine(text: feed.failed ? "Smart money couldn't be read right now." : "No rated wallet is buying small tokens right now.")
            } else {
                LazyVStack(spacing: 0) {
                    ForEach(Array(leaders.enumerated()), id: \.element.id) { index, leader in
                        Button {
                            TraderPeekStore.shared.note(leader.wallet, from: "Tokens on \(leader.chain)")
                            onOpen(leader.wallet)
                        } label: {
                            RankedRow(rank: index + 1, address: leader.wallet, name: traderName(leader.wallet), detail: Self.detail(leader),
                                      money: leader.realized, isFollowed: TrackedWallets.shared.isTracking(leader.wallet), isLast: index == leaders.count - 1)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.top, 6)
            }
            footnote("Wallets rated as consistently profitable that bought a small token in the last hours, by profit taken. Past results don't predict future ones.")
        }
        .task { await feed.run() }
    }

    private func footnote(_ text: String) -> some View {
        Text(text)
            .font(.system(size: 12, weight: .medium, design: .rounded))
            .foregroundStyle(DeskColor.nightMuted.color.opacity(0.7))
            .fixedSize(horizontal: false, vertical: true)
            .padding(.top, 18)
    }

    /// "Buying AISPARK +1 · 62% win".
    static func detail(_ leader: TokenLeader) -> String {
        var parts = ["Buying " + (leader.symbols.first ?? "") + (leader.symbols.count > 1 ? " +\(leader.symbols.count - 1)" : "")]
        if let win = leader.winRate { parts.append("\(Int(win.rounded()))% win") }
        return parts.joined(separator: " · ")
    }
}

/// A Solana wallet's bets on its profile: profit taken, how often it wins, what it mostly bets
/// on and its latest bets. Shows nothing for a wallet that has never bet on Jupiter.
struct SolanaBetRecordCard: View {
    let address: String
    @State private var record: BetLeader?

    var body: some View {
        Group {
            if let record, record.bets > 0 {
                card(record)
            } else {
                // Something has to be on screen for the load below to start.
                Color.clear.frame(height: 0)
            }
        }
        .task(id: address) {
            if let fresh = try? await BoardAPI.trader(owner: address) { withAnimation(.snappy) { record = fresh } }
        }
    }

    private func card(_ record: BetLeader) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Label("Predictions on Jupiter", systemImage: "chart.pie.fill")
                .font(.system(size: 15, weight: .bold, design: .rounded))
            HStack(alignment: .firstTextBaseline) {
                VStack(alignment: .leading, spacing: 2) {
                    Text((record.pnl >= 0 ? "+" : "−") + TraderFormat.compact(abs(record.pnl)))
                        .font(.system(size: 26, weight: .bold, design: .rounded).monospacedDigit())
                        .foregroundStyle(record.pnl >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
                    Text("Profit taken, all time").font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                VStack(alignment: .trailing, spacing: 2) {
                    Text("Won \(record.wins) of \(record.bets)")
                        .font(.system(size: 15, weight: .semibold, design: .rounded).monospacedDigit())
                    Text("\(TraderFormat.compact(record.volume)) bet")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }
            if let recent = record.recent, !recent.isEmpty {
                Divider().overlay(Color.white.opacity(0.08))
                Text("Latest bets").font(.caption.weight(.bold)).foregroundStyle(.secondary).textCase(.uppercase)
                ForEach(recent) { bet in
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(bet.title).font(.system(size: 14, weight: .semibold, design: .rounded)).lineLimit(1)
                            Text(Date(timeIntervalSince1970: bet.at), style: .relative).font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer(minLength: 8)
                        Text(bet.side)
                            .font(.system(size: 14, weight: .bold, design: .rounded))
                            .foregroundStyle(DeskColor.nightMuted.color)
                            .lineLimit(1)
                    }
                }
            }
        }
        .padding(16)
        .deskGlass(in: RoundedRectangle(cornerRadius: 22, style: .continuous))
    }
}
