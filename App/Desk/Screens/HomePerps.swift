import DeskPerpl
import DeskUI
import Observation
import SwiftUI

/// Asks the Markets tab to show one of its segments, for links from other tabs.
@MainActor @Observable
final class MarketsSegmentRequest {
    static let shared = MarketsSegmentRequest()
    var pending: MarketsScreen.Segment?
}

/// Home's perps: the most traded markets from the one perps list, each on the venue that trades
/// it most, as cards that scroll sideways. The header opens the whole list in Markets.
struct HomePerpsShelf: View {
    let market: MarketModel
    let onSeeAll: () -> Void
    let onOpen: (PerpListing) -> Void

    private var top: [PerpListing] {
        Array(PerpsAll.shared.listings.sorted { $0.volume > $1.volume }.prefix(8))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Button(action: onSeeAll) {
                HStack(alignment: .firstTextBaseline) {
                    Text("Perps")
                        .font(.system(size: 20, weight: .bold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                    Spacer()
                    Image(systemName: "chevron.right")
                        .font(.system(size: 14, weight: .bold))
                        .foregroundStyle(DeskColor.nightMuted.color)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.horizontal, 16)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 10) {
                    if top.isEmpty {
                        ForEach(0..<3, id: \.self) { _ in
                            RoundedRectangle(cornerRadius: 28, style: .continuous)
                                .fill(Color.white.opacity(0.05))
                                .frame(width: 164, height: 164)
                        }
                    } else {
                        ForEach(top) { listing in
                            Button { onOpen(listing) } label: { HomePerpCard(listing: listing, live: live(listing)) }
                                .buttonStyle(.plain)
                        }
                    }
                }
                .padding(.horizontal, 16)
            }
        }
        .task { await PerpsAll.shared.keepFresh() }
        .task {
            async let jupiter: Void = SolanaPerpsAccount.shared.refresh()
            async let phoenix: Void = PhoenixPerps.shared.loadMarkets()
            _ = await (jupiter, phoenix)
        }
        .task { await PhoenixLive.shared.watch() }
        .task { await SolanaPerpLive.shared.watch() }
    }

    /// The venue's live price and change where they're in; the list's figures otherwise.
    private func live(_ listing: PerpListing) -> (price: Double?, change: Double?) {
        switch listing.venue {
        case .jupiter:
            let read = SolanaPerpsAccount.shared.markets.first { $0.symbol == listing.venueSymbol }
            return (read?.price ?? listing.price, read?.change ?? listing.change)
        case .phoenix:
            let read = PhoenixPerps.shared.market(listing.venueSymbol)
            return (read?.price ?? listing.price, read?.change ?? listing.change)
        case .perpl:
            return (listing.price, listing.change)
        }
    }
}

private struct HomePerpCard: View {
    let listing: PerpListing
    let live: (price: Double?, change: Double?)

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .top) {
                logo
                Spacer(minLength: 6)
                Text("\(Int(min(listing.maxLeverage, 50)))x")
                    .font(.system(size: 13, weight: .semibold, design: .rounded).monospacedDigit())
                    .foregroundStyle(DeskColor.nightText.color)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            }
            Spacer(minLength: 14)
            Text(listing.symbol)
                .font(.system(size: 14, weight: .medium, design: .rounded))
                .foregroundStyle(DeskColor.nightMuted.color)
                .lineLimit(1)
            price
                .padding(.top, 2)
            Text(live.change.map { String(format: "%+.2f%%", $0) } ?? " ")
                .font(.system(size: 14, weight: .medium, design: .rounded).monospacedDigit())
                .foregroundStyle((live.change ?? 0) >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
                .padding(.top, 4)
        }
        .padding(16)
        .frame(width: 164, height: 164, alignment: .topLeading)
        .background(Color.white.opacity(0.05), in: RoundedRectangle(cornerRadius: 28, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 28, style: .continuous).stroke(Color.white.opacity(0.07), lineWidth: 1))
        .contentShape(RoundedRectangle(cornerRadius: 28, style: .continuous))
    }

    /// The price at one size, the part after the point dimmed.
    private var price: some View {
        let text = live.price.map(PhoenixFormat.price) ?? "—"
        let point = text.firstIndex(of: ".")
        let whole = point.map { String(text[..<$0]) } ?? text
        let fraction = point.map { String(text[$0...]) } ?? ""
        return (Text(whole).foregroundStyle(DeskColor.nightText.color)
                + Text(fraction).foregroundStyle(DeskColor.nightText.color.opacity(0.5)))
            .font(.system(size: 22, weight: .semibold, design: .rounded).monospacedDigit())
            .lineLimit(1)
            .minimumScaleFactor(0.6)
    }

    @ViewBuilder private var logo: some View {
        switch listing.venue {
        case .jupiter: MarketTokenLogo(symbol: listing.symbol, size: 42, jupiter: true)
        case .perpl: MarketTokenLogo(symbol: listing.symbol, size: 42, venue: true)
        case .phoenix:
            MarketTokenLogo(symbol: listing.symbol, size: 42, remoteURL: listing.logo.flatMap(URL.init(string:)))
                .overlay(alignment: .bottomTrailing) { PhoenixBadge(size: 15).offset(x: 2, y: 2) }
        }
    }
}
