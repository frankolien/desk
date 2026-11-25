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

/// A move's market, as its own full page in a sheet that opens at half height: the match's page
/// with its chart, lines and bets; the token's page with its chart and buy; the perp's market
/// with its chart and Long and Short. Pull it up for the whole page. A line at the top says
/// who made the move.
struct PulseMarketSheet: View {
    let post: PulsePost
    let app: AppModel
    @State private var event: BoardEvent?
    @State private var failed = false

    /// Whether a post has a market to open.
    static func opens(_ post: PulsePost) -> Bool {
        (post.isBet && post.event != nil) || (post.isToken && post.token != nil && post.chainIndex != nil) || (post.isPerp && post.market != nil)
    }

    var body: some View {
        VStack(spacing: 0) {
            if let owner = post.owner { banner(owner) }
            // The pages paint their own backgrounds past their edges; kept under the line above.
            page
                .frame(maxHeight: .infinity)
                .clipped()
        }
        .background(Color.black.ignoresSafeArea())
        .preferredColorScheme(.dark)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationContentInteraction(.resizes)
        .task {
            guard post.isBet, let id = post.event else { return }
            if let read = try? await BoardAPI.event(id: id) { event = read } else { failed = true }
        }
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
        .padding(.horizontal, 18)
        .padding(.top, 22)
        .padding(.bottom, 8)
    }

    @ViewBuilder private var page: some View {
        if post.isBet {
            if let event {
                NavigationStack { BoardEventScreen(summary: event, app: app, showsBack: false) }
            } else {
                VStack {
                    Spacer()
                    if failed { Text("This market couldn't be read right now.").font(.footnote).foregroundStyle(.secondary) } else { ProgressView() }
                    Spacer()
                }
            }
        } else if post.isToken, let chain = post.chainIndex, let token = post.token {
            NavigationStack { SpotTokenPage(target: .init(chainIndex: chain, contract: token, symbol: post.symbol ?? ""), model: app) }
        } else if post.isPerp, let market = post.market {
            NavigationStack { SolanaPerpDetailScreen(app: app, symbol: market) }
        }
    }
}
