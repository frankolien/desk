import DeskUI
import SwiftUI

/// A trader in half a screen: who they are, how they've done, their latest moves in the feed,
/// Follow, and the full profile only if it's wanted.
struct TraderPeekSheet: View {
    let address: String
    let posts: [PulsePost]
    let onOpenProfile: () -> Void
    @Environment(\.dismiss) private var dismiss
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
                        HStack(alignment: .firstTextBaseline) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(post.headline).font(.system(size: 15, weight: .semibold, design: .rounded)).lineLimit(1)
                                Text(post.detail).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                            }
                            Spacer(minLength: 8)
                            Text(PulseTime.ago(post.date)).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                        }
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

/// A bet in the feed, in half a screen: the match, both sides at their live price, and a bet
/// on either straight from here. The match's own page only if it's wanted.
struct BetPeekSheet: View {
    let post: PulsePost
    let app: AppModel
    let onOpenMatch: (BoardEvent) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var event: BoardEvent?
    @State private var failed = false
    @State private var ticket: Pick?

    private struct Pick: Identifiable { let option: BoardOption; let group: BoardGroup?; var id: String { option.id } }

    /// The option the post was on, and the others in the same market.
    private var choices: [(BoardOption, BoardGroup?)] {
        guard let event else { return [] }
        let grouped = (event.groups ?? []).flatMap { group in
            (group.options ?? []).map { ($0, Optional(group)) } + (group.lines ?? []).flatMap { line in line.options.map { ($0, Optional(group)) } }
        }
        let all = grouped.isEmpty ? event.options.map { ($0, BoardGroup?.none) } : grouped
        if let side = post.side, let hit = all.first(where: { $0.0.label == side || $0.0.name == side }) {
            let others = all.filter { $0.0.market == hit.0.market && $0.0.id != hit.0.id }
            return [hit] + others
        }
        return Array(event.options.prefix(3)).map { ($0, BoardGroup?.none) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 12) {
                RemoteImage(url: post.imageURL, fill: true) { Color.white.opacity(0.06) }
                    .frame(width: 48, height: 48)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                VStack(alignment: .leading, spacing: 3) {
                    Text(event?.title ?? post.subject ?? "").font(.system(size: 18, weight: .bold, design: .rounded)).lineLimit(2)
                    if let event, let score = event.score, event.live {
                        Text("Live · \(score.text) · \(score.stage)").font(.caption.weight(.semibold)).foregroundStyle(DeskColor.fall.color)
                    } else if let when = event?.timing() {
                        Text(when).font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
            if let owner = post.owner {
                HStack(spacing: 8) {
                    TraderAvatar(address: owner, size: 22)
                    Text("\(IdentityDirectory.shared.displayName(for: owner)) · \(post.headline)")
                        .font(.footnote.weight(.semibold)).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            if event == nil {
                HStack { Spacer(); if failed { Text("This market couldn't be read right now.").font(.footnote).foregroundStyle(.secondary) } else { ProgressView() }; Spacer() }
                    .frame(height: 110)
            } else {
                VStack(spacing: 10) {
                    ForEach(Array(choices.prefix(3).enumerated()), id: \.offset) { index, choice in
                        Button { ticket = Pick(option: choice.0, group: choice.1) } label: {
                            HStack {
                                Text(index == 0 ? "Bet on \(choice.0.label)" : choice.0.label).lineLimit(1)
                                Spacer(minLength: 8)
                                Text(PredictionFormat.cents(choice.0.price)).monospacedDigit()
                                if choice.0.price > 0, choice.0.price < 1 {
                                    Text("· pays \(UpDownScreen.multiple(1 / choice.0.price))×").monospacedDigit().opacity(0.7)
                                }
                            }
                            .padding(.horizontal, 6)
                        }
                        .deskGlassAction(tint: index == 0 ? DeskColor.action.color : choice.0.ink, height: 50)
                        .disabled(choice.0.isDecided)
                    }
                }
                Button {
                    if let event { dismiss(); onOpenMatch(event) }
                } label: { Text("Open the full market") }
                    .deskSecondaryButton()
                    .frame(maxWidth: .infinity)
            }
        }
        .padding(20)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .foregroundStyle(DeskColor.nightText.color)
        .background(DeskColor.night.color.ignoresSafeArea())
        .preferredColorScheme(.dark)
        .presentationDetents([.medium])
        .presentationDragIndicator(.visible)
        .task {
            guard let id = post.event else { failed = true; return }
            if let read = try? await BoardAPI.event(id: id) { withAnimation(.snappy) { event = read } } else { failed = true }
        }
        .sheet(item: $ticket) { pick in
            if let event {
                BetTicketSheet(app: app, ticket: BetTicket(event: event, option: pick.option, group: pick.group), first: pick.option.side == 0)
            }
        }
    }
}
