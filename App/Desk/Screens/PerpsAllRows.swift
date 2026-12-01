import DeskPerpl
import DeskUI
import SwiftUI

/// A perp in the combined list before its venue's own live data is in: the server's figures,
/// with the venue's badge on the coin.
struct PerpListingRow: View {
    let listing: PerpListing

    var body: some View {
        HStack(spacing: 12) {
            logo
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(listing.symbol)
                        .font(.system(size: 16, weight: .bold, design: .rounded))
                    Text("\(Int(listing.maxLeverage))x")
                        .font(.system(size: 11, weight: .bold, design: .rounded))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Color.white.opacity(0.1), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                Text(listing.volume > 0 ? "\(TraderFormat.compact(listing.volume)) Vol" : listing.name)
                    .font(.system(size: 13, weight: .medium, design: .rounded).monospacedDigit())
                    .foregroundStyle(DeskColor.nightMuted.color)
                    .lineLimit(1)
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 3) {
                Text(listing.price.map(PhoenixFormat.price) ?? "—")
                    .font(.system(size: 16, weight: .bold, design: .rounded).monospacedDigit())
                Text(listing.change.map { String(format: "%+.2f%%", $0) } ?? "—")
                    .font(.system(size: 13, weight: .semibold, design: .rounded).monospacedDigit())
                    .foregroundStyle((listing.change ?? 0) >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
            }
        }
        .foregroundStyle(DeskColor.nightText.color)
        .frame(height: 60)
        .contentShape(Rectangle())
    }

    @ViewBuilder private var logo: some View {
        switch listing.venue {
        case .jupiter: MarketTokenLogo(symbol: listing.symbol, size: 38, jupiter: true)
        case .perpl: MarketTokenLogo(symbol: listing.symbol, size: 38, venue: true)
        case .phoenix:
            MarketTokenLogo(symbol: listing.symbol, size: 38, remoteURL: listing.logo.flatMap(URL.init(string:)))
                .overlay(alignment: .bottomTrailing) { PhoenixBadge(size: 14).offset(x: 2, y: 2) }
        }
    }
}

/// An open Perpl position in the Markets list: it opens its market, where it's managed.
struct PerplPositionLine: View {
    let position: PerplPosition
    let symbol: String

    var body: some View {
        HStack(spacing: 12) {
            MarketTokenLogo(symbol: symbol, size: 40, venue: true)
            VStack(alignment: .leading, spacing: 3) {
                Text("\(position.sideCode == 1 ? "Long" : "Short") \(symbol)")
                    .font(.system(size: 16, weight: .semibold, design: .rounded))
                Text("Open position")
                    .font(.system(size: 13, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
            }
            Spacer(minLength: 8)
            Image(systemName: "chevron.right")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(DeskColor.nightMuted.color)
        }
        .foregroundStyle(DeskColor.nightText.color)
        .frame(height: 64)
        .padding(.horizontal, 12)
        .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .contentShape(Rectangle())
    }
}
