import DeskUI
import SwiftUI

/// A trader in half a screen: who they are, how they've done, their latest moves in the feed,
/// Follow, and the full profile only if it's wanted.
struct TraderPeekSheet: View {
    let address: String
    let posts: [PulsePost]
    let app: AppModel
    let onOpenProfile: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var opened: PulsePost?
    @State private var perps: SolanaTraderRecord?
    @State private var bets: BetLeader?

    private var isSolana: Bool { !address.hasPrefix("0x") }
    private var identity: Identity? { IdentityDirectory.shared.identity(for: address) }
    private var following: Bool { TrackedWallets.shared.isTracking(address) }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack(spacing: 14) {
                    TraderAvatar(address: address, size: 64)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(IdentityDirectory.shared.displayName(for: address))
                            .font(.system(size: 22, weight: .bold, design: .rounded))
                            .lineLimit(1)
                        Text([identity?.x.map { "@\($0)" }, IdentityDirectory.shared.hasOwnName(address) ? Persona.short(address) : (isSolana ? "Solana wallet" : "Wallet")].compactMap { $0 }.joined(separator: " · "))
                            .font(.system(size: 13, weight: .medium, design: .rounded).monospacedDigit())
                            .foregroundStyle(DeskColor.nightMuted.color)
                    }
                    Spacer(minLength: 0)
                }

                HStack(spacing: 10) {
                    Button {
                        if following { TrackedWallets.shared.untrack(address) } else { _ = TrackedWallets.shared.track(address) }
                        UISelectionFeedbackGenerator().selectionChanged()
                    } label: {
                        Label(following ? "Following" : "Follow", systemImage: following ? "checkmark" : "plus")
                    }
                    .deskGlassAction(tint: following ? DeskColor.nightMuted.color : DeskColor.action.color, height: 44)
                    Button {
                        dismiss()
                        onOpenProfile()
                    } label: { Text("Full profile") }
                        .deskGlassAction(tint: DeskColor.nightText.color, height: 44)
                }

                if perps != nil || bets != nil {
                    HStack(spacing: 10) {
                        if let week = perps?.week, week.closes > 0 {
                            stat(signed(week.pnl), "Perps, 7 days", tint: week.pnl >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
                        }
                        if let bets, bets.bets > 0 {
                            stat(signed(bets.pnl), "Bets, all time", tint: bets.pnl >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
                            stat("\(bets.wins)/\(bets.bets)", "Bets won", tint: DeskColor.nightText.color)
                        }
                    }
                }

                if !posts.isEmpty {
                    Text("Latest moves").font(.caption.weight(.bold)).foregroundStyle(.secondary).textCase(.uppercase)
                    ForEach(posts.prefix(5)) { post in
                        Button { opened = post } label: {
                            HStack(alignment: .center, spacing: 10) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(post.headline).font(.system(size: 15, weight: .semibold, design: .rounded)).lineLimit(1)
                                    Text(post.detail).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                                }
                                Spacer(minLength: 8)
                                Text(PulseTime.ago(post.date)).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                                if PulseMarketSheet.opens(post) {
                                    Image(systemName: "chevron.right").font(.system(size: 11, weight: .bold)).foregroundStyle(DeskColor.nightMuted.color)
                                }
                            }
                            .padding(.vertical, 6)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(!PulseMarketSheet.opens(post))
                    }
                }
            }
            .padding(20)
        }
        .foregroundStyle(DeskColor.nightText.color)
        .background(DeskColor.night.color.ignoresSafeArea())
        .preferredColorScheme(.dark)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .sheet(item: $opened) { post in PulseMarketSheet(post: post, app: app) }
        .task {
            guard isSolana else { return }
            async let p = try? SolanaPerpsAPI.trader(address)
            async let b = try? BoardAPI.trader(owner: address)
            let (perp, bet) = await (p, b)
            withAnimation(.snappy) { perps = perp; bets = bet }
        }
    }

    private func signed(_ value: Double) -> String { (value >= 0 ? "+" : "−") + TraderFormat.compact(abs(value)) }

    private func stat(_ value: String, _ label: String, tint: Color) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(value).font(.system(size: 19, weight: .bold, design: .rounded).monospacedDigit()).foregroundStyle(tint)
                .lineLimit(1).minimumScaleFactor(0.7)
            Text(label).font(.system(size: 12, weight: .medium, design: .rounded)).foregroundStyle(DeskColor.nightMuted.color)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }
}

/// A move's market in half a screen, each made for that size: the key figures, a smooth chart,
/// and the buttons to do the same, with a line at the top saying who made the move. "Open"
/// goes on to the full page inside the same sheet and lifts it to full height.
struct PulseMarketSheet: View {
    let post: PulsePost
    let app: AppModel
    @State private var detent: PresentationDetent = .medium
    @State private var full = false

    /// Whether a post has a market to open.
    static func opens(_ post: PulsePost) -> Bool {
        (post.isBet && post.event != nil) || (post.isToken && post.token != nil && post.chainIndex != nil) || (post.isPerp && post.market != nil)
    }

    var body: some View {
        NavigationStack {
            ScrollView(showsIndicators: false) {
                VStack(alignment: .leading, spacing: 16) {
                    if let owner = post.owner { banner(owner) }
                    preview
                }
                .padding(.horizontal, 20)
                .padding(.top, 22)
                .padding(.bottom, 20)
            }
            .scrollBounceBehavior(.basedOnSize)
            .background(DeskColor.night.color.ignoresSafeArea())
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(isPresented: $full) { fullPage.toolbar(.hidden, for: .navigationBar) }
        }
        .preferredColorScheme(.dark)
        .presentationDetents([.medium, .large], selection: $detent)
        .presentationDragIndicator(.visible)
        .presentationContentInteraction(.resizes)
    }

    private func openFull() {
        withAnimation(.snappy) { detent = .large }
        full = true
    }

    private func banner(_ owner: String) -> some View {
        HStack(spacing: 10) {
            TraderAvatar(address: owner, size: 26)
            Text(IdentityDirectory.shared.displayName(for: owner))
                .font(.system(size: 14, weight: .semibold, design: .rounded))
                .lineLimit(1)
            Text("· \(post.headline)")
                .font(.system(size: 14, weight: .medium, design: .rounded))
                .foregroundStyle(DeskColor.nightMuted.color)
                .lineLimit(1)
            Spacer(minLength: 4)
            Text(PulseTime.ago(post.date)).font(.caption.monospacedDigit()).foregroundStyle(DeskColor.nightMuted.color)
        }
        .foregroundStyle(DeskColor.nightText.color)
    }

    @ViewBuilder private var preview: some View {
        if post.isBet, let id = post.event {
            BetPreview(eventID: id, side: post.side, marketID: post.marketId, app: app, onOpenFull: openFull)
        } else if post.isToken, let chain = post.chainIndex, let token = post.token {
            SpotTokenPreview(target: .init(chainIndex: chain, contract: token, symbol: post.symbol ?? ""), model: app, onOpenFull: openFull)
        } else if post.isPerp, let market = post.market {
            PerpPreview(symbol: market, app: app, onOpenFull: openFull)
        }
    }

    @ViewBuilder private var fullPage: some View {
        if post.isBet, let id = post.event {
            BetFullPage(eventID: id, app: app)
        } else if post.isToken, let chain = post.chainIndex, let token = post.token {
            SpotTokenPage(target: .init(chainIndex: chain, contract: token, symbol: post.symbol ?? ""), model: app)
        } else if post.isPerp, let market = post.market {
            SolanaPerpDetailScreen(app: app, symbol: market)
        }
    }
}

/// A price line made for small spaces: the same smooth curve as the Up or Down chart, filled
/// softly under it, with a dot at the latest price. Nothing to read on it, only its shape.
struct PreviewLine: View {
    let values: [Double]
    let tone: Color

    var body: some View {
        Canvas { context, size in
            guard values.count > 1, let low = values.min(), let high = values.max() else { return }
            let range = max(high - low, abs(high) * 0.0005)
            let inset: CGFloat = 6
            let points = values.enumerated().map { index, value in
                CGPoint(x: (size.width - inset) * CGFloat(index) / CGFloat(values.count - 1),
                        y: inset + (size.height - inset * 2) * (1 - (value - low) / range))
            }
            let curve = UpDownChart.curve(through: points)
            var area = curve
            area.addLine(to: CGPoint(x: points.last!.x, y: size.height))
            area.addLine(to: CGPoint(x: points[0].x, y: size.height))
            area.closeSubpath()
            context.fill(area, with: .linearGradient(Gradient(colors: [tone.opacity(0.24), tone.opacity(0)]), startPoint: .zero, endPoint: CGPoint(x: 0, y: size.height)))
            context.stroke(curve, with: .color(tone), style: StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
            let head = points.last!
            context.fill(Path(ellipseIn: CGRect(x: head.x - 4, y: head.y - 4, width: 8, height: 8)), with: .color(tone))
        }
        .overlay { if values.count < 2 { ProgressView().tint(.white) } }
        .accessibilityHidden(true)
    }
}

/// One figure and what it is, small, for a row of four.
struct PreviewStat: View {
    let value: String
    let label: String

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(value).font(.system(size: 14, weight: .bold, design: .rounded).monospacedDigit())
                .lineLimit(1).minimumScaleFactor(0.7)
            Text(label).font(.system(size: 11, weight: .medium, design: .rounded)).foregroundStyle(DeskColor.nightMuted.color)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 10)
        .padding(.vertical, 9)
        .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }
}

/// A bet's market in half a screen: the match or question, its live score or when it starts,
/// and the sides of the market the trader bet on, each a bet button with what it pays.
struct BetPreview: View {
    let eventID: String
    let side: String?
    var marketID: String? = nil
    let app: AppModel
    let onOpenFull: () -> Void
    @State private var event: BoardEvent?
    @State private var failed = false
    @State private var ticket: Pick?

    private struct Pick: Identifiable { let option: BoardOption; let group: BoardGroup?; var id: String { option.id } }

    /// The option the trader took first, then the rest of its market, then the event's others.
    private var choices: [(BoardOption, BoardGroup?)] {
        guard let event else { return [] }
        let grouped = (event.groups ?? []).flatMap { group in
            (group.options ?? []).map { ($0, Optional(group)) } + (group.lines ?? []).flatMap { line in line.options.map { ($0, Optional(group)) } }
        }
        let all = grouped.isEmpty ? event.options.map { ($0, BoardGroup?.none) } : grouped
        // The market the trader bet on by its id first ("POLY-123-1" is market 123's second side),
        // then by the side's name, since a total's "Over" reads "O 2.5" on its button.
        let parts = marketID.map { $0.replacingOccurrences(of: "POLY-", with: "").split(separator: "-").map(String.init) } ?? []
        let byID = parts.first.flatMap { id in all.first { $0.0.market == id && (parts.count < 2 || String($0.0.side) == parts[1]) } }
        // A total's side the page doesn't list as a line: its main line, Over or Under first.
        if byID == nil, let side, side == "Over" || side == "Under",
           let totals = event.groups?.first(where: { $0.id == "totals" }), let lines = totals.lines, !lines.isEmpty {
            let line = lines[min(max(0, totals.main ?? 0), lines.count - 1)]
            let ordered = line.options.sorted { a, _ in a.label.hasPrefix(side == "Over" ? "O" : "U") }
            return ordered.map { ($0, Optional(totals)) } + Array(event.options.prefix(1)).map { ($0, BoardGroup?.none) }
        }
        if let hit = byID ?? side.flatMap({ side in all.first(where: { $0.0.label == side || $0.0.name == side }) }) {
            let pair = hit.0.pair.count == 2 ? [] : all.filter { $0.0.market == hit.0.market && $0.0.id != hit.0.id }
            let rest = event.options.filter { option in option.id != hit.0.id && !pair.contains(where: { $0.0.id == option.id }) }.map { ($0, BoardGroup?.none) }
            return Array(([hit] + pair + rest).prefix(3))
        }
        return Array(event.options.prefix(3)).map { ($0, BoardGroup?.none) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let event {
                HStack(spacing: 12) {
                    RemoteImage(url: event.imageURL, fill: true) { Color.white.opacity(0.06) }
                        .frame(width: 48, height: 48)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    VStack(alignment: .leading, spacing: 3) {
                        Text(event.title).font(.system(size: 17, weight: .bold, design: .rounded)).lineLimit(2)
                        if let score = event.score, event.live {
                            Text("Live · \(score.text)\(score.stage.isEmpty ? "" : " · " + score.stage)").font(.caption.weight(.semibold)).foregroundStyle(DeskColor.fall.color)
                        } else if let when = event.timing() {
                            Text(when).font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
                VStack(spacing: 10) {
                    ForEach(Array(choices.enumerated()), id: \.offset) { index, choice in
                        Button { ticket = Pick(option: choice.0, group: choice.1) } label: {
                            HStack(spacing: 8) {
                                Text(choice.0.label).lineLimit(1)
                                Spacer(minLength: 8)
                                Text(PredictionFormat.cents(choice.0.price)).monospacedDigit()
                                if choice.0.price > 0, choice.0.price < 1 {
                                    Text("pays \(String(format: "%.2f", 1 / choice.0.price))×").monospacedDigit().opacity(0.7)
                                }
                            }
                            .padding(.horizontal, 6)
                        }
                        .deskGlassAction(tint: index == 0 ? DeskColor.action.color : choice.0.ink, height: 48)
                        .disabled(choice.0.isDecided)
                    }
                }
                Button(action: onOpenFull) { Label("Open market", systemImage: "arrow.up.left.and.arrow.down.right") }
                    .deskSecondaryButton()
                    .frame(maxWidth: .infinity)
            } else {
                HStack { Spacer(); if failed { Text("This market couldn't be read right now.").font(.footnote).foregroundStyle(.secondary) } else { ProgressView() }; Spacer() }
                    .frame(height: 220)
            }
        }
        .foregroundStyle(DeskColor.nightText.color)
        .task {
            if let read = try? await BoardAPI.event(id: eventID) { withAnimation(.snappy) { event = read } } else { failed = true }
        }
        .sheet(item: $ticket) { pick in
            if let event { BetTicketSheet(app: app, ticket: BetTicket(event: event, option: pick.option, group: pick.group), first: pick.option.side == 0) }
        }
    }
}

/// The match's full page, read by its id.
struct BetFullPage: View {
    let eventID: String
    let app: AppModel
    @State private var event: BoardEvent?

    var body: some View {
        Group {
            if let event { BoardEventScreen(summary: event, app: app) } else { ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity) }
        }
        .background(Color.black.ignoresSafeArea())
        .task { event = try? await BoardAPI.event(id: eventID) }
    }
}

/// A perp market in half a screen: the coin, its price and day, a smooth line of the last day,
/// the day's range and volume and how the pool leans, and Long and Short.
struct PerpPreview: View {
    let symbol: String
    let app: AppModel
    let onOpenFull: () -> Void
    @State private var closes: [Double] = []
    @State private var detail: SolanaPerpMarketDetail?
    @State private var ticket: Bool?

    private var market: SolanaPerpMarket? { SolanaPerpsAccount.shared.market(symbol) }
    private var tone: Color { (market?.change ?? 0) >= 0 ? DeskColor.rise.color : DeskColor.fall.color }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 12) {
                MarketTokenLogo(symbol: symbol, size: 46, jupiter: true)
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(symbol) perpetual").font(.system(size: 17, weight: .bold, design: .rounded))
                    Text("Jupiter Perps · up to \(Int(SolanaPerpsAccount.shared.maxLeverage))x").font(.system(size: 12, weight: .semibold, design: .rounded)).foregroundStyle(.secondary)
                }
                Spacer(minLength: 8)
                VStack(alignment: .trailing, spacing: 2) {
                    Text(market?.price.map(SolanaPerpFormat.price) ?? "—").font(.system(size: 19, weight: .bold, design: .rounded).monospacedDigit())
                    Text(market?.change.map { String(format: "%@ %.2f%% · 24h", $0 >= 0 ? "↑" : "↓", abs($0)) } ?? "—")
                        .font(.system(size: 12, weight: .bold, design: .rounded).monospacedDigit()).foregroundStyle(tone)
                }
            }
            PreviewLine(values: closes, tone: tone).frame(height: 96)
            HStack(spacing: 8) {
                PreviewStat(value: market?.high.map(SolanaPerpFormat.price) ?? "—", label: "24h high")
                PreviewStat(value: market?.low.map(SolanaPerpFormat.price) ?? "—", label: "24h low")
                PreviewStat(value: market?.volume.map { TraderFormat.compact($0) } ?? "—", label: "24h vol")
                PreviewStat(value: lean ?? "—", label: "Pool longs")
            }
            HStack(spacing: 10) {
                Button { ticket = true } label: { Label("Long", systemImage: "arrow.up.right") }
                    .deskGlassAction(tint: DeskColor.rise.color, height: 48)
                Button { ticket = false } label: { Label("Short", systemImage: "arrow.down.right") }
                    .deskGlassAction(tint: DeskColor.fall.color, height: 48)
            }
            Button(action: onOpenFull) { Label("Open market", systemImage: "arrow.up.left.and.arrow.down.right") }
                .deskSecondaryButton()
                .frame(maxWidth: .infinity)
        }
        .foregroundStyle(DeskColor.nightText.color)
        .task {
            if SolanaPerpsAccount.shared.market(symbol) == nil { await SolanaPerpsAccount.shared.refresh() }
            async let line = Self.dayCloses(symbol)
            async let pool = try? SolanaPerpsAPI.detail(market: symbol)
            let (read, poolRead) = await (line, pool)
            withAnimation(.snappy) { closes = read; detail = poolRead }
        }
        .sheet(item: Binding(get: { ticket.map { PerpSide(long: $0) } }, set: { ticket = $0?.long })) { side in
            SolanaPerpTicketSheet(app: app, symbol: symbol, long: side.long)
        }
    }

    private struct PerpSide: Identifiable { let long: Bool; var id: Bool { long } }

    /// How much of the pool's open interest is long, as a share.
    private var lean: String? {
        guard let long = detail?.pool.long, let short = detail?.pool.short, long + short > 0 else { return nil }
        return "\(Int((long / (long + short) * 100).rounded()))%"
    }

    /// The last day in fifteen-minute closes, from Hyperliquid's candles for the same coin.
    nonisolated static func dayCloses(_ symbol: String) async -> [Double] {
        guard let url = URL(string: "https://api.hyperliquid.xyz/info") else { return [] }
        var request = URLRequest(url: url, timeoutInterval: 8)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let now = Int(Date.now.timeIntervalSince1970 * 1000)
        let body: [String: Any] = ["type": "candleSnapshot", "req": ["coin": symbol, "interval": "15m", "startTime": now - 86_400_000, "endTime": now]]
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        guard let (data, _) = try? await URLSession.shared.data(for: request),
              let candles = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else { return [] }
        return candles.compactMap { ($0["c"] as? String).flatMap(Double.init) }
    }
}
