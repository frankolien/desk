import DeskUI
import SwiftUI

/// What the app knows about a trader before and after their record is read: the row they were
/// tapped on, and every record already read, so a trader opened twice shows at once.
@MainActor @Observable
final class TraderPeekStore {
    static let shared = TraderPeekStore()

    struct Hint {
        var name: String?
        /// Where the list said they trade, in plain words: "Perps on Hyperliquid".
        var from: String?
        var pnl7d: Double?
        /// A prediction ranking's row, which covers the month, not all time.
        var monthBets: BetLeader?
    }

    struct Wallet: Decodable {
        struct Chain: Decodable { let chain: String?; let value: Double }
        struct Holding: Decodable {
            let chainIndex: String
            let chain: String?
            let contract: String
            let symbol: String
            let balance: Double
            let value: Double?
        }
        let portfolio: Double?
        let chains: [Chain]
        let holdings: [Holding]
        let logos: [String: String]?
    }

    private var hints: [String: Hint] = [:]
    private var ledgers: [String: TraderLedger] = [:]
    private var wallets: [String: Wallet] = [:]
    private var bets: [String: BetLeader] = [:]

    private static func key(_ address: String) -> String { address.hasPrefix("0x") ? address.lowercased() : address }

    func note(_ address: String, name: String? = nil, from: String? = nil, pnl7d: Double? = nil, monthBets: BetLeader? = nil) {
        hints[Self.key(address)] = Hint(name: name, from: from, pnl7d: pnl7d, monthBets: monthBets)
    }

    func hint(_ address: String) -> Hint? { hints[Self.key(address)] }
    func ledger(_ address: String) -> TraderLedger? { ledgers[Self.key(address)] }
    func wallet(_ address: String) -> Wallet? { wallets[Self.key(address)] }
    func bets(_ address: String) -> BetLeader? { bets[Self.key(address)] }

    func keep(_ ledger: TraderLedger, for address: String) { ledgers[Self.key(address)] = ledger }
    func keep(_ wallet: Wallet, for address: String) { wallets[Self.key(address)] = wallet }
    func keep(_ record: BetLeader, for address: String) { bets[Self.key(address)] = record }
}

/// A trader in half a screen, made for that size: who they are and where they trade, the
/// proof (win rate, the week, how long they hold), what they run, what they hold now and their
/// best trade, with Follow beside the name and the full profile one tap away. As tall as what
/// it has to say.
struct TraderPeekSheet: View {
    let address: String
    /// The trader's row on Perpl, when they were opened from its ranking.
    var perpl: TraderSnapshot? = nil
    let posts: [PulsePost]
    let onOpenProfile: () -> Void
    var onOpenPosition: (TraderPositionRow, String) -> Void = { _, _ in }
    var onOpenPost: (PulsePost) -> Void = { _ in }

    @Environment(\.dismiss) private var dismiss
    @State private var recordDone = false
    @State private var walletDone = false

    private var store: TraderPeekStore { .shared }
    private var isSolana: Bool { !address.hasPrefix("0x") }
    private var identity: Identity? { IdentityDirectory.shared.identity(for: address) }
    private var following: Bool { TrackedWallets.shared.isTracking(address) }
    private var hint: TraderPeekStore.Hint? { store.hint(address) }
    private var record: TraderLedger? { store.ledger(address) }
    private var wallet: TraderPeekStore.Wallet? { store.wallet(address) }
    /// The month's bets when they were opened from that ranking, so the sheet agrees with the
    /// row that was tapped; their whole record otherwise.
    private var bets: BetLeader? { hint?.monthBets ?? store.bets(address) }
    private var betsAreMonth: Bool { hint?.monthBets != nil }
    private var allTimeBets: BetLeader? { store.bets(address) }
    private var loading: Bool { record == nil && !recordDone }

    private var name: String {
        if let own = TrackedWallets.shared.wallet(for: address)?.name, !own.isEmpty { return own }
        if let known = identity?.name ?? identity?.handle { return known }
        if let listed = hint?.name ?? record?.name, !listed.isEmpty { return listed }
        return Persona.short(address)
    }
    private var hasName: Bool { name != Persona.short(address) }

    /// Predictions lead when that is what the trader is known for: opened from the prediction
    /// ranking, or betting more than they trade.
    private var betsLead: Bool {
        guard let bets, bets.bets > 0, perpl == nil else { return false }
        if hint?.monthBets != nil { return true }
        guard let record else { return false }
        return bets.bets > record.stats.trades && (record.perpAccount ?? 0) < 1
    }

    private var ledgerCounts: Bool {
        guard let record else { return false }
        return record.stats.trades > 0 || record.stats.pnl7d != 0 || (record.perpAccount ?? 0) >= 1
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            header
            if let cells = proof {
                PeekProof(cells: cells)
            } else if loading {
                PeekProof(cells: [.blank("Win rate"), hint?.pnl7d.map { .init(TraderFormat.compact($0, signed: true), "7D P&L", TraderText.tint($0)) } ?? .blank("7D P&L"), .blank("Avg. hold")])
            }
            if let size = sizeLine {
                Text(size)
                    .font(.system(size: 13, weight: .medium, design: .rounded).monospacedDigit())
                    .foregroundStyle(DeskColor.nightMuted.color)
                    .lineLimit(1).minimumScaleFactor(0.8)
                    .padding(.horizontal, 2)
            } else if loading || !walletDone {
                SkeletonBlock(width: 210, height: 13, cornerRadius: 6).padding(.horizontal, 2)
            }

            if loading {
                section("Holding now") {
                    ForEach(0..<2, id: \.self) { _ in skeletonRow }
                }
            } else {
                // Their posts in the feed are the same bets, and those open.
                if betsLead, !latestBets.isEmpty, posts.isEmpty {
                    section(latestBets.count == 1 ? "Latest bet" : "Latest bets") {
                        ForEach(latestBets) { row(for: $0) }
                    }
                }
                if !holding.isEmpty {
                    section("Holding now", trailing: openCount > holding.count ? "\(openCount) open" : nil) {
                        ForEach(holding) { row(for: $0) }
                    }
                }
                if let line = highlight {
                    section(line.caption) { row(for: line.row) }
                }
                if let whole = betsLead ? (betsAreMonth ? allTimeBets : nil) : bets, whole.bets > 0 {
                    section("Predictions") { row(for: betRow(whole, month: !betsLead && betsAreMonth)) }
                }
            }
            if !posts.isEmpty {
                section("In the feed") {
                    ForEach(posts.prefix(holding.isEmpty ? 3 : 2)) { post in feedRow(post) }
                }
            }
            if !loading, isBare {
                Text(recordFailed ? "Their record couldn't be read right now." : "Nothing traded that Desk can read yet.")
                    .font(.system(size: 14, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
                    .padding(.horizontal, 2)
            }

            Button {
                dismiss()
                onOpenProfile()
            } label: {
                HStack(spacing: 6) {
                    Text("Full profile")
                    Image(systemName: "chevron.right").font(.system(size: 13, weight: .bold))
                }
            }
            .deskGlassAction(tint: DeskColor.nightText.color, height: 46)
            .padding(.top, 2)
        }
        .padding(.horizontal, 20)
        .padding(.top, 26)
        .padding(.bottom, 14)
        .foregroundStyle(DeskColor.nightText.color)
        .modifier(FittedPeek())
        .background(DeskColor.night.color.ignoresSafeArea())
        .preferredColorScheme(.dark)
        .task(id: address) {
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("-peek-loading") { return }
            #endif
            async let a: Void = loadRecord()
            async let b: Void = loadWallet()
            async let c: Void = loadBets()
            _ = await (a, b, c)
        }
    }

    // MARK: Header

    private var header: some View {
        HStack(spacing: 12) {
            TraderAvatar(address: address, size: 52)
            VStack(alignment: .leading, spacing: 3) {
                Text(name)
                    .font(.system(size: 20, weight: .bold, design: .rounded))
                    .lineLimit(1).minimumScaleFactor(0.75)
                ViewThatFits(in: .horizontal) {
                    Text(venueLine).lineLimit(1)
                    Text(venues).lineLimit(1)
                    Text(venues).lineLimit(1).minimumScaleFactor(0.8)
                }
                .font(.system(size: 13, weight: .medium, design: .rounded).monospacedDigit())
                .foregroundStyle(DeskColor.nightMuted.color)
            }
            .layoutPriority(1)
            Spacer(minLength: 6)
            Button {
                if following { TrackedWallets.shared.untrack(address) } else { _ = TrackedWallets.shared.track(address) }
                UISelectionFeedbackGenerator().selectionChanged()
            } label: {
                Label(following ? "Following" : "Follow", systemImage: following ? "checkmark" : "plus")
                    .labelStyle(.titleAndIcon)
            }
            .deskGlassPill(tint: following ? DeskColor.nightMuted.color : DeskColor.action.color)
            .fixedSize()
            .accessibilityIdentifier("trader-peek-follow")
        }
    }

    /// Where they trade, then the handle or the address their name stands for.
    private var venueLine: String {
        let second = identity?.x.map { "@\($0)" } ?? (hasName ? Persona.short(address) : nil)
        return [venues, second].compactMap { $0 }.joined(separator: " · ")
    }

    private var venues: String {
        if let from = hint?.from, !from.isEmpty { return from }
        if perpl != nil { return "Perps on Perpl" }
        if betsLead { return "Predictions on Jupiter" }
        if let record {
            let all = record.open + record.closed
            var parts: [String] = []
            // "Hyperliquid · xyz · F1" is one venue here: its builder dexes and sub-accounts.
            let perpVenues = unique(all.filter(\.isPerp).map { $0.venue.components(separatedBy: " · ").first ?? $0.venue })
            if !perpVenues.isEmpty { parts.append("Perps on " + listed(perpVenues)) }
            let chains = unique(all.filter { !$0.isPerp }.map(\.venue))
            if !chains.isEmpty { parts.append("Tokens on " + (chains.count > 2 ? "\(chains.count) chains" : listed(chains))) }
            if !parts.isEmpty { return parts.prefix(2).joined(separator: ", ") }
        }
        if let chains = wallet?.chains.compactMap(\.chain), !chains.isEmpty {
            return "Wallet on " + (chains.count > 2 ? "\(chains.count) chains" : listed(chains))
        }
        return isSolana ? "Solana wallet" : "Wallet"
    }

    /// Most used first.
    private func unique(_ names: [String]) -> [String] {
        var counts: [String: Int] = [:]
        for name in names where !name.isEmpty { counts[name, default: 0] += 1 }
        return counts.sorted { $0.value == $1.value ? $0.key < $1.key : $0.value > $1.value }.map(\.key)
    }

    private func listed(_ names: [String]) -> String {
        names.count > 1 ? names.prefix(2).joined(separator: " and ") : (names.first ?? "")
    }

    // MARK: Proof

    private var proof: [PeekProof.Cell]? {
        if let perpl {
            return [
                .init(TraderFormat.dollars(perpl.pnl), "Open P&L", (perpl.isProfit ? DeskColor.rise : DeskColor.fall).color),
                perpl.portfolio.map { .init(TraderFormat.compact($0), "On Perpl", DeskColor.nightText.color) }
                    ?? .init(TraderFormat.compact(perpl.positions.reduce(0) { $0 + (Double($1.value) ?? 0) }), "In positions", DeskColor.nightText.color),
                .init("\(perpl.positions.count)", perpl.positions.count == 1 ? "Position" : "Positions", DeskColor.nightText.color),
            ]
        }
        if betsLead, let bets {
            let rate = Double(bets.wins) / Double(max(bets.bets, 1)) * 100
            let third: PeekProof.Cell = BetFocus.title(bets.focus).map { .init($0.prefix(1).uppercased() + $0.dropFirst(), "Mostly bets on", DeskColor.nightText.color) }
                ?? .init(TraderFormat.compact(bets.volume), "Bet", DeskColor.nightText.color)
            return [
                .init("\(bets.wins)/\(bets.bets)", "Bets won · \(Int(rate.rounded()))%", rate >= 50 ? DeskColor.rise.color : DeskColor.nightText.color),
                .init(TraderFormat.compact(bets.pnl, signed: true), betsAreMonth ? "Bets, this month" : "Bets, all time", TraderText.tint(bets.pnl)),
                third,
            ]
        }
        guard let record, ledgerCounts else { return nil }
        let stats = record.stats
        // A ranking's week and the record's can be counted differently; the sheet keeps the
        // figure on the row that was tapped rather than changing it under the reader.
        let week = hint?.pnl7d ?? stats.pnl7d
        return [
            .init(stats.winRate.map { "\(Int($0.rounded()))%" } ?? "—", "Win rate", stats.winRate.map { $0 >= 50 ? DeskColor.rise.color : DeskColor.nightText.color } ?? DeskColor.nightText.color),
            .init(TraderFormat.compact(week, signed: true), "7D P&L", TraderText.tint(week)),
            .init(TraderText.hold(stats.avgHoldMs), "Avg. hold", DeskColor.nightText.color),
        ]
    }

    /// The size of what they run: "$8.72M on Hyperliquid · $49.6K across 3 chains".
    private var sizeLine: String? {
        var parts: [String] = []
        if let account = record?.perpAccount, account >= 1 { parts.append("\(TraderFormat.compact(account)) on Hyperliquid") }
        if let wallet, let held = wallet.portfolio, held >= 0.01 {
            let place = wallet.chains.count > 1 ? "across \(wallet.chains.count) chains" : "on \(wallet.chains.first?.chain ?? (isSolana ? "Solana" : "one chain"))"
            parts.append("\(TraderFormat.compact(held)) \(place)")
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    // MARK: Rows

    private struct Line: Identifiable {
        let id: String
        let symbol: String
        let seed: String
        var logo: URL? = nil
        let title: String
        let subtitle: String
        let value: String
        var detail: String? = nil
        var tint: Color = DeskColor.nightText.color
        var position: TraderPositionRow? = nil
    }

    private var openCount: Int {
        (perpl?.positions.count ?? 0) + (record?.open.count ?? 0)
    }

    /// The three biggest things they hold: perps and token positions by value, then plain
    /// balances the record doesn't count as trades.
    private var holding: [Line] {
        var lines: [Line] = (perpl?.positions ?? [])
            .sorted { (Double($0.value) ?? 0) > (Double($1.value) ?? 0) }
            .map { position in
                Line(id: "perpl-" + position.id, symbol: position.market, seed: position.market,
                     title: position.market + " · " + (position.leverage.map { "\(Int($0.rounded()))x " } ?? "") + position.side.capitalized,
                     subtitle: "Perp on Perpl", value: TraderFormat.compact(Double(position.value)),
                     detail: TraderFormat.dollars(position.pnl), tint: (position.isProfit ? DeskColor.rise : DeskColor.fall).color)
            }
        // Beside a betting record, only a holding of some size is worth a line.
        let floor: Double = betsLead ? 100 : 1
        let open = (record?.open ?? []).filter { ($0.value ?? 0) >= floor }.sorted { ($0.value ?? 0) > ($1.value ?? 0) }
        lines += open.map(line(open:))
        if lines.count < 3, let wallet {
            let counted = Set(open.filter { !$0.isPerp }.map { $0.symbol.uppercased() })
            let balances = wallet.holdings.filter { ($0.value ?? 0) >= floor && !counted.contains($0.symbol.uppercased()) }.sorted { ($0.value ?? 0) > ($1.value ?? 0) }
            lines += balances.map { holding in
                Line(id: "held-\(holding.chainIndex)-\(holding.contract)", symbol: holding.symbol, seed: holding.contract.isEmpty ? holding.symbol : holding.contract,
                     logo: wallet.logos?["\(holding.chainIndex):\(holding.contract)"].flatMap(URL.init(string:)),
                     title: holding.symbol, subtitle: holding.chain ?? "Balance", value: TraderFormat.compact(holding.value))
            }
        }
        return Array(lines.prefix(betsLead ? 2 : 3))
    }

    private var latestBets: [Line] {
        let recent = allTimeBets?.recent ?? hint?.monthBets?.recent ?? [allTimeBets?.last ?? hint?.monthBets?.last].compactMap { $0 }
        return recent.prefix(3).map { bet in
            let when = PulseTime.ago(Date(timeIntervalSince1970: bet.at))
            return Line(id: "bet-" + bet.id, symbol: "?", seed: bet.title, title: bet.title, subtitle: "Backed " + bet.side, value: when == "now" ? "Now" : when + " ago")
        }
    }

    private func line(open position: TraderPositionRow) -> Line {
        let moved = abs(position.pnl ?? 0) >= 0.005
        let change = moved ? [position.pnl.map { TraderFormat.compact($0, signed: true) }, percent(position.pct)].compactMap { $0 }.joined(separator: " · ") : ""
        return Line(id: position.id, symbol: position.symbol, seed: position.asset, logo: position.logoURL,
                    title: position.badge.map { position.symbol + " · " + $0 } ?? position.symbol,
                    subtitle: position.isPerp ? "Perp on \(position.venue)" : position.venue,
                    value: TraderFormat.compact(position.value), detail: change.isEmpty ? nil : change,
                    tint: TraderText.tint(position.pnl), position: position)
    }

    /// One line of history: the best trade they closed, else the last one, else their latest move.
    private var highlight: (caption: String, row: Line)? {
        guard let record, !betsLead else { return nil }
        let best = record.closed.filter { ($0.pnl ?? 0) > 0 }.max { ($0.pnl ?? 0) < ($1.pnl ?? 0) }
        let chosen = best ?? record.closed.max { ($0.closedAt ?? 0) < ($1.closedAt ?? 0) }
        if let chosen {
            let side = chosen.isPerp ? chosen.side.map { " · " + $0.capitalized } ?? "" : ""
            let row = Line(id: "closed-" + chosen.id, symbol: chosen.symbol, seed: chosen.asset, logo: chosen.logoURL,
                           title: chosen.symbol + side,
                           subtitle: "Closed " + shortDay(chosen.closedAt) + (chosen.isPerp ? " on \(chosen.venue)" : ""),
                           value: TraderFormat.compact(chosen.pnl, signed: true), detail: percent(chosen.pct),
                           tint: TraderText.tint(chosen.pnl), position: chosen)
            return (best == nil ? "Latest closed trade" : "Best closed trade", row)
        }
        guard posts.isEmpty, let move = record.activity?.first else { return nil }
        let when = PulseTime.ago(Date(timeIntervalSince1970: move.at / 1000))
        let row = Line(id: "move-" + move.id, symbol: move.symbol, seed: move.asset, logo: move.logo.flatMap(URL.init(string:)),
                       title: move.label + " " + move.symbol, subtitle: move.venue + " · " + (when == "now" ? "now" : when + " ago"),
                       value: TraderFormat.compact(move.usd))
        return ("Latest move", row)
    }

    private func betRow(_ bets: BetLeader, month: Bool) -> Line {
        Line(id: "bets", symbol: "?", seed: address, title: "\(bets.wins) of \(bets.bets) bets won",
             subtitle: "On Jupiter, " + (month ? "this month" : "all time"),
             value: TraderFormat.compact(bets.pnl, signed: true), tint: TraderText.tint(bets.pnl))
    }

    /// "+543.20%", and "+2,061%" once the decimals stop meaning anything.
    private func percent(_ value: Double?) -> String? {
        guard let value, value.isFinite else { return nil }
        guard abs(value) >= 1_000 else { return TraderText.percent(value) }
        return (value >= 0 ? "+" : "−") + abs(value).formatted(.number.precision(.fractionLength(0))) + "%"
    }

    private func shortDay(_ ms: Double?) -> String {
        guard let ms else { return "earlier" }
        let date = Date(timeIntervalSince1970: ms / 1000)
        let sameYear = Calendar.current.isDate(date, equalTo: .now, toGranularity: .year)
        return date.formatted(sameYear ? .dateTime.month(.abbreviated).day() : .dateTime.month(.abbreviated).day().year())
    }

    private var recordFailed: Bool { record == nil && recordDone }
    private var isBare: Bool { proof == nil && holding.isEmpty && highlight == nil && posts.isEmpty }

    private func section<Content: View>(_ title: String, trailing: String? = nil, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack {
                Text(title)
                Spacer(minLength: 8)
                if let trailing { Text(trailing) }
            }
            .font(.system(size: 12, weight: .semibold, design: .rounded))
            .foregroundStyle(DeskColor.nightMuted.color)
            .padding(.horizontal, 2)
            content()
        }
    }

    @ViewBuilder private func row(for line: Line) -> some View {
        let content = HStack(spacing: 11) {
            if line.symbol == "?" {
                Image(systemName: "checkmark.seal.fill")
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(DeskColor.nightMuted.color)
                    .frame(width: 34, height: 34)
                    .background(Color.white.opacity(0.07), in: Circle())
            } else {
                TraderPositionLogo(symbol: line.symbol, seed: line.seed, url: line.logo, size: 34)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(line.title).font(.system(size: 15, weight: .semibold, design: .rounded)).lineLimit(1)
                Text(line.subtitle).font(.system(size: 12, weight: .medium, design: .rounded)).foregroundStyle(DeskColor.nightMuted.color).lineLimit(1)
            }
            .layoutPriority(1)
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 2) {
                Text(line.value)
                    .font(.system(size: 15, weight: .semibold, design: .rounded).monospacedDigit())
                    .foregroundStyle(line.detail == nil ? line.tint : DeskColor.nightText.color)
                if let detail = line.detail {
                    Text(detail).font(.system(size: 12, weight: .medium, design: .rounded).monospacedDigit()).foregroundStyle(line.tint)
                }
            }
            .lineLimit(1)
            .fixedSize()
        }
        .padding(.vertical, 7)
        .contentShape(Rectangle())
        if let position = line.position, position.chain != "jupiter" {
            Button {
                dismiss()
                onOpenPosition(position, name)
            } label: { content }
                .buttonStyle(.plain)
        } else {
            content
        }
    }

    private func feedRow(_ post: PulsePost) -> some View {
        Button {
            dismiss()
            onOpenPost(post)
        } label: {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(post.headline).font(.system(size: 15, weight: .semibold, design: .rounded)).lineLimit(1)
                    Text(post.detail).font(.system(size: 12, weight: .medium, design: .rounded)).foregroundStyle(DeskColor.nightMuted.color).lineLimit(1)
                }
                Spacer(minLength: 8)
                Text(PulseTime.ago(post.date)).font(.system(size: 12, weight: .medium, design: .rounded).monospacedDigit()).foregroundStyle(DeskColor.nightMuted.color)
                if PulseMarketSheet.opens(post) {
                    Image(systemName: "chevron.right").font(.system(size: 11, weight: .bold)).foregroundStyle(DeskColor.nightMuted.color)
                }
            }
            .padding(.vertical, 7)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!PulseMarketSheet.opens(post))
    }

    private var skeletonRow: some View {
        HStack(spacing: 11) {
            SkeletonBlock(width: 34, height: 34, cornerRadius: 17)
            VStack(alignment: .leading, spacing: 6) {
                SkeletonBlock(width: 120, height: 13, cornerRadius: 6)
                SkeletonBlock(width: 86, height: 10, cornerRadius: 5)
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 6) {
                SkeletonBlock(width: 64, height: 13, cornerRadius: 6)
                SkeletonBlock(width: 84, height: 10, cornerRadius: 5)
            }
        }
        .padding(.vertical, 7)
    }

    // MARK: Reading

    /// The phone's copy first, then the network's; a busy wallet's first read can take a while.
    private func loadRecord() async {
        do {
            for try await data in ResponseCache.shared.updates(BoardAPI.traderRecordURL(address: address), maxStale: 6 * 3_600) {
                guard let fresh = try? JSONDecoder().decode(TraderLedger.self, from: data) else { continue }
                withAnimation(.snappy(duration: 0.25)) { store.keep(fresh, for: address) }
            }
        } catch {}
        withAnimation(.snappy(duration: 0.25)) { recordDone = true }
    }

    /// The same wallet read the full profile makes, so each warms the other.
    private func loadWallet() async {
        var components = URLComponents(string: "https://web-lovat-nine-49.vercel.app/api/activity")!
        components.queryItems = [
            URLQueryItem(name: "view", value: "wallet"),
            URLQueryItem(name: "address", value: address),
            URLQueryItem(name: "chainIndex", value: isSolana ? "501" : "143"),
            URLQueryItem(name: "contract", value: ""),
        ]
        if let url = components.url {
            do {
                for try await data in ResponseCache.shared.updates(url, maxStale: 3_600) {
                    guard let fresh = try? JSONDecoder().decode(TraderPeekStore.Wallet.self, from: data) else { continue }
                    withAnimation(.snappy(duration: 0.25)) { store.keep(fresh, for: address) }
                }
            } catch {}
        }
        withAnimation(.snappy(duration: 0.25)) { walletDone = true }
    }

    private func loadBets() async {
        guard isSolana, let fresh = try? await BoardAPI.trader(owner: address) else { return }
        withAnimation(.snappy(duration: 0.25)) { store.keep(fresh, for: address) }
    }
}

/// Three figures side by side under a trader's name.
private struct PeekProof: View {
    struct Cell {
        let value: String?
        let label: String
        let tint: Color
        init(_ value: String, _ label: String, _ tint: Color) { self.value = value; self.label = label; self.tint = tint }
        private init(label: String) { value = nil; self.label = label; tint = DeskColor.nightText.color }
        /// A figure still being read.
        static func blank(_ label: String) -> Cell { Cell(label: label) }
    }
    let cells: [Cell]

    var body: some View {
        HStack(spacing: 0) {
            ForEach(Array(cells.enumerated()), id: \.offset) { _, cell in
                VStack(spacing: 3) {
                    if let value = cell.value {
                        Text(value)
                            .font(.system(size: 16, weight: .bold, design: .rounded).monospacedDigit())
                            .foregroundStyle(cell.tint)
                            .lineLimit(1).minimumScaleFactor(0.7)
                    } else {
                        SkeletonBlock(width: 52, height: 15, cornerRadius: 6).padding(.vertical, 2)
                    }
                    Text(cell.label)
                        .font(.system(size: 11, weight: .medium, design: .rounded))
                        .foregroundStyle(DeskColor.nightMuted.color)
                        .lineLimit(1).minimumScaleFactor(0.8)
                }
                .padding(.horizontal, 4)
                .frame(maxWidth: .infinity)
            }
        }
        .padding(.vertical, 12)
        .deskGlass(in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .accessibilityElement(children: .combine)
    }
}

/// A sheet as tall as what is in it, with the full height one pull away. No `.sheet` may sit
/// inside it (see `FittedSheet`); what opens from here is handed to whoever presented it.
private struct FittedPeek: ViewModifier {
    @State private var fitted: CGFloat = 380
    @State private var detent: PresentationDetent = .height(380)
    private var cap: CGFloat { UIScreen.main.bounds.height * 0.8 }

    func body(content: Content) -> some View {
        ScrollView(showsIndicators: false) {
            content
                .onGeometryChange(for: CGFloat.self) { $0.size.height.rounded(.up) } action: { measured in
                    let height = min(max(measured, 160), cap)
                    guard abs(height - fitted) > 0.5 else { return }
                    let hugging = detent != .large
                    fitted = height
                    if hugging { detent = .height(height) }
                }
        }
        .scrollBounceBehavior(.basedOnSize)
        .presentationDetents([.height(fitted), .large], selection: $detent)
        .presentationDragIndicator(.visible)
    }
}
