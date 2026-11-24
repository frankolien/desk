import DeskUI
import SwiftUI

/// One move in the feed (`view=pulse`): a top trader's bet, win, cash-out, perp opening or
/// close, a rated wallet's token buy, or a headline.
struct PulsePost: Decodable, Identifiable, Equatable {
    let id: String
    let kind: String
    let at: Double
    let owner: String?
    let amount: Double?
    let pnl: Double?
    let side: String?
    let subject: String?
    let image: String?
    let price: Double?
    let event: String?
    let record: String?
    let market: String?
    let size: Double?
    let symbol: String?
    let name: String?
    let chainIndex: String?
    let chainName: String?
    let token: String?
    let marketCap: Double?
    let title: String?
    let source: String?
    let url: String?
    let symbols: [String]?
    /// A Desk trader's own trade, with what they said about it.
    let shared: Bool?
    let note: String?

    var date: Date { Date(timeIntervalSince1970: at) }
    var imageURL: URL? { image.flatMap(URL.init(string:)) }
    var isNews: Bool { kind == "news" }
    var isPerp: Bool { kind == "open" || kind == "close" }
    var isBet: Bool { kind == "bet" || kind == "win" || kind == "cashout" }
    var isToken: Bool { kind == "buy" || kind == "sell" }

    /// What they did, in one line a person reads at a glance.
    @MainActor var headline: String {
        let money = { (value: Double?) in TraderFormat.compact(value ?? 0) }
        switch kind {
        case "bet": return "Bet \(money(amount)) on \(side ?? "")"
        case "win": return "Won \(money(amount))"
        case "cashout": return "Cashed out \(money(amount))"
        case "open": return "Opened a \(money(size)) \(market ?? "") \(side ?? "")"
        case "close": return "Closed a \(money(size)) \(market ?? "") \(side ?? "")"
        case "buy": return "Bought \(money(amount)) of \(symbol ?? "")"
        case "sell": return "Sold \(money(amount)) of \(symbol ?? "")"
        default: return title ?? ""
        }
    }

    /// The market it was on, under the headline.
    @MainActor var detail: String {
        switch kind {
        case "bet": return [subject, price.map { "at \(Int(($0 * 100).rounded()))¢" }].compactMap { $0 }.joined(separator: " · ")
        case "win", "cashout": return [side.map { "on \($0)" }, subject].compactMap { $0 }.joined(separator: " · ")
        case "open", "close": return [price.map { "at \(SolanaPerpFormat.price($0))" }, "Jupiter Perps"].compactMap { $0 }.joined(separator: " · ")
        case "buy", "sell": return [name, chainName, marketCap.map { "\(TraderFormat.compact($0)) cap" }].compactMap { $0 }.joined(separator: " · ")
        default: return source ?? ""
        }
    }

    /// What the button under it does.
    var actionTitle: String? {
        switch kind {
        case "bet": return "Bet on \(side ?? "it") too"
        case "win", "cashout": return "See the market"
        case "open": return "\(side == "short" ? "Short" : "Long") \(market ?? "") too"
        case "close": return "Trade \(market ?? "")"
        case "buy": return "Buy \(symbol ?? "")"
        default: return nil
        }
    }

    var newsItem: NewsItem? {
        guard isNews, let title, let url else { return nil }
        return NewsItem(title: title, url: url, source: source ?? "", publishedAt: Int64(at * 1000), image: image, symbols: symbols ?? [])
    }
}

@MainActor @Observable
final class PulseModel {
    private struct Response: Decodable { let posts: [PulsePost] }
    private(set) var posts: [PulsePost] = []
    private(set) var loaded = false
    private(set) var failed = false

    func run() async {
        while !Task.isCancelled {
            await load()
            try? await Task.sleep(for: .seconds(45))
        }
    }

    func load() async {
        var components = URLComponents(url: SolanaPerpsAPI.base, resolvingAgainstBaseURL: false)!
        components.queryItems = [.init(name: "view", value: "pulse")]
        do {
            let (data, response) = try await URLSession.shared.data(for: URLRequest(url: components.url!, timeoutInterval: 30))
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
            let fresh = try JSONDecoder().decode(Response.self, from: data).posts
            withAnimation(.snappy) { posts = fresh }
            failed = false
            await IdentityDirectory.shared.resolve(Array(Set(fresh.compactMap(\.owner))))
        } catch {
            if !(error is CancellationError) { failed = posts.isEmpty }
        }
        loaded = true
    }
}

/// Signals' Feed: the best traders' moves, one card each, newest first, with the news between.
struct PulseFeed: View {
    let model: PulseModel
    let app: AppModel
    let onOpenWallet: (String) -> Void
    let onAct: (PulsePost) -> Void
    let onOpenNews: (NewsItem) -> Void
    @State private var replying: PulsePost?
    @State private var shareCheck: PulsePost?

    private var posts: [PulsePost] { PulseSocial.shared.merged(model.posts) }

    var body: some View {
        LazyVStack(spacing: 14) {
            if !model.loaded {
                ForEach(0..<3, id: \.self) { _ in
                    RoundedRectangle(cornerRadius: 24, style: .continuous).fill(Color.white.opacity(0.05)).frame(height: 200)
                }
            } else if model.posts.isEmpty {
                Text(model.failed ? "The feed couldn't be read right now. Pull to try again." : "Nothing new from the top traders yet.")
                    .font(.system(size: 14, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
                    .frame(maxWidth: .infinity)
                    .padding(.top, 30)
            } else {
                ForEach(posts) { post in
                    if let item = post.newsItem {
                        PulseNewsCard(post: post, onComments: { replying = post }) { onOpenNews(item) }
                    } else {
                        PulseCard(post: post, onOpenWallet: onOpenWallet, onAct: onAct, onComments: { replying = post })
                    }
                }
                Text("Real trades from the top traders on Jupiter's perps and prediction markets, and wallets rated as smart money. Past results don't predict future ones.")
                    .font(.system(size: 12, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color.opacity(0.7))
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 6)
            }
        }
        .task(id: posts.map(\.id)) { await PulseSocial.shared.load(posts.map(\.id)) }
        .sheet(item: $replying) { post in PulseCommentsSheet(post: post, model: app) }
        #if DEBUG
        .sheet(item: $shareCheck) { post in ShareCardSheet(title: "Share this trade") { photo in PulseShareCard(post: post, photo: photo) } }
        .onChange(of: model.posts.count) { _, _ in
            if ProcessInfo.processInfo.arguments.contains("-pulse-share"), shareCheck == nil { shareCheck = model.posts.first { $0.pnl != nil && !$0.isNews } }
        }
        #endif
    }
}

/// "4m", "2h", "3d": how long ago, short enough for a card's corner.
enum PulseTime {
    static func ago(_ date: Date, now: Date = .now) -> String {
        let seconds = max(0, now.timeIntervalSince(date))
        if seconds < 60 { return "now" }
        if seconds < 3_600 { return "\(Int(seconds / 60))m" }
        if seconds < 86_400 { return "\(Int(seconds / 3_600))h" }
        return "\(Int(seconds / 86_400))d"
    }
}

private struct PulseCard: View {
    let post: PulsePost
    let onOpenWallet: (String) -> Void
    let onAct: (PulsePost) -> Void
    let onComments: () -> Void

    private var tint: Color {
        switch post.kind {
        case "win": DeskColor.rise.color
        case "close", "cashout": (post.pnl ?? 0) >= 0 ? DeskColor.rise.color : DeskColor.fall.color
        case "open": post.side == "short" ? DeskColor.fall.color : DeskColor.rise.color
        case "sell": DeskColor.fall.color
        default: DeskColor.action.color
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let owner = post.owner { who(owner) }
            HStack(alignment: .center, spacing: 14) {
                picture
                VStack(alignment: .leading, spacing: 4) {
                    Text(post.headline)
                        .font(.system(size: 20, weight: .bold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                        .lineLimit(2)
                        .minimumScaleFactor(0.8)
                    Text(post.detail)
                        .font(.system(size: 13, weight: .medium, design: .rounded))
                        .foregroundStyle(DeskColor.nightMuted.color)
                        .lineLimit(2)
                }
                Spacer(minLength: 0)
            }
            if let pnl = post.pnl, post.kind != "bet" {
                Text("\(pnl >= 0 ? "+" : "−")\(TraderFormat.compact(abs(pnl))) profit")
                    .font(.system(size: 14, weight: .bold, design: .rounded).monospacedDigit())
                    .foregroundStyle(pnl >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
                    .padding(.horizontal, 10)
                    .frame(height: 28)
                    .background((pnl >= 0 ? DeskColor.rise.color : DeskColor.fall.color).opacity(0.14), in: Capsule())
            }
            if let note = post.note, !note.isEmpty {
                Text("“\(note)”")
                    .font(.system(size: 15, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightText.color)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let title = post.actionTitle {
                Button { onAct(post) } label: { Text(title).lineLimit(1) }
                    .deskGlassAction(tint: tint, height: 44)
            }
            PulseReactions(post: post, onComments: onComments)
        }
        .padding(16)
        .deskGlass(in: RoundedRectangle(cornerRadius: 24, style: .continuous))
    }

    private func who(_ owner: String) -> some View {
        Button { onOpenWallet(owner) } label: {
            HStack(spacing: 10) {
                TraderAvatar(address: owner, size: 36)
                VStack(alignment: .leading, spacing: 1) {
                    HStack(spacing: 6) {
                        Text(post.shared == true ? post.name ?? IdentityDirectory.shared.displayName(for: owner) : IdentityDirectory.shared.displayName(for: owner))
                            .font(.system(size: 15, weight: .semibold, design: .rounded))
                            .foregroundStyle(DeskColor.nightText.color)
                            .lineLimit(1)
                        if post.shared == true {
                            Text("On Desk")
                                .font(.system(size: 10, weight: .bold, design: .rounded))
                                .foregroundStyle(DeskColor.action.color)
                                .padding(.horizontal, 6)
                                .frame(height: 17)
                                .background(DeskColor.action.color.opacity(0.16), in: Capsule())
                        }
                    }
                    Text([post.record, PulseTime.ago(post.date)].compactMap { $0 }.joined(separator: " · "))
                        .font(.system(size: 12, weight: .medium, design: .rounded).monospacedDigit())
                        .foregroundStyle(DeskColor.nightMuted.color)
                        .lineLimit(1)
                }
                Spacer(minLength: 8)
                if TrackedWallets.shared.isTracking(owner) {
                    Image(systemName: "checkmark.circle.fill").foregroundStyle(DeskColor.nightMuted.color)
                } else {
                    Button("Follow") { _ = TrackedWallets.shared.track(owner) }
                        .font(.system(size: 13, weight: .semibold, design: .rounded))
                        .deskSecondaryButton()
                        .controlSize(.small)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder private var picture: some View {
        if post.isPerp, let market = post.market {
            MarketTokenLogo(symbol: market, size: 52, jupiter: true)
        } else {
            RemoteImage(url: post.imageURL, fill: true) {
                Image(systemName: post.isBet ? "chart.pie.fill" : "circle.hexagongrid.fill")
                    .foregroundStyle(DeskColor.nightMuted.color)
            }
            .frame(width: 52, height: 52)
            .background(Color.white.opacity(0.06))
            .clipShape(RoundedRectangle(cornerRadius: post.isToken ? 26 : 12, style: .continuous))
        }
    }
}

private struct PulseNewsCard: View {
    let post: PulsePost
    let onComments: () -> Void
    let onOpen: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 0) {
                if let url = post.imageURL {
                    RemoteImage(url: url, fill: true) { Color.white.opacity(0.05) }
                        .frame(height: 170)
                        .frame(maxWidth: .infinity)
                        .clipped()
                }
                VStack(alignment: .leading, spacing: 6) {
                    Text([post.source, PulseTime.ago(post.date)].compactMap { $0 }.joined(separator: " · ").uppercased())
                        .font(.system(size: 11, weight: .bold, design: .rounded))
                        .foregroundStyle(DeskColor.action.color)
                    Text(post.title ?? "")
                        .font(.system(size: 17, weight: .bold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                        .multilineTextAlignment(.leading)
                        .lineLimit(3)
                }
                .padding(.horizontal, 16)
                .padding(.top, 16)
                .padding(.bottom, 12)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
            .onTapGesture(perform: onOpen)
            PulseReactions(post: post, onComments: onComments)
                .padding(.horizontal, 16)
                .padding(.bottom, 14)
        }
        .clipShape(RoundedRectangle(cornerRadius: 24, style: .continuous))
        .deskGlass(in: RoundedRectangle(cornerRadius: 24, style: .continuous))
    }
}
