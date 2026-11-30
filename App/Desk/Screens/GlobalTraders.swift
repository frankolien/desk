import DeskUI
import SwiftUI

/// A trader on the one ranking that takes in every venue (view=top-traders).
struct GlobalTrader: Decodable, Identifiable, Equatable {
    let address: String
    let name: String?
    let avatar: String?
    let pnl: Double
    /// Where the profit came from, in plain words: "Perps on Hyperliquid".
    let from: String
    let note: String?
    var id: String { address }
}

/// One position of a trader's, open or closed, on a token or a perp.
struct TraderPositionRow: Decodable, Identifiable, Hashable {
    let id: String
    let kind: String
    let chain: String
    let venue: String
    let chainIndex: String?
    let asset: String
    let symbol: String
    let name: String?
    let logo: String?
    let side: String?
    let leverage: Double?
    let pnl: Double?
    let pct: Double?
    let bought: Double?
    let sold: Double?
    let value: Double?
    let openedAt: Double?
    let closedAt: Double?
    let fills: Int?

    var isPerp: Bool { kind == "perp" }
    var isOpen: Bool { closedAt == nil }
    var logoURL: URL? { logo.flatMap(URL.init(string:)) }
    /// "40x Short" for a perp; nothing for a token.
    var badge: String? {
        guard isPerp, let side else { return nil }
        return (leverage.map { "\(Int($0.rounded()))x " } ?? "") + side.capitalized
    }
}

struct TraderLedger: Decodable {
    struct Stats: Decodable {
        let pnl7d: Double
        let winRate: Double?
        let avgHoldMs: Double?
        let trades: Int
        /// "30d" when the last month has enough trades to count; otherwise the latest fifty.
        let window: String
    }
    struct Covers: Decodable { let tokens: Bool; let holdings: Bool; let perps: Bool? }
    struct Move: Decodable, Identifiable {
        let at: Double
        let kind: String
        let label: String
        let side: String
        let usd: Double
        let symbol: String
        let venue: String
        let chainIndex: String?
        let asset: String
        let logo: String?
        var id: String { "\(at)-\(label)-\(asset)-\(usd)" }
    }
    /// The name the account gave itself on a venue, when it has one.
    let name: String?
    let stats: Stats
    let open: [TraderPositionRow]
    let closed: [TraderPositionRow]
    let activity: [Move]?
    let covers: Covers
    /// What the wallet's perp account on Hyperliquid is worth, when it has one.
    let perpAccount: Double?

    var hasTrades: Bool { !open.isEmpty || !closed.isEmpty }
}

struct TraderPositionDetail: Decodable {
    struct Fill: Decodable {
        let at: Double
        let label: String
        let side: String
        let usd: Double
        let price: Double?
    }
    struct Mark: Decodable, Identifiable, Equatable {
        let at: Double
        let side: String
        let usd: Double
        let count: Int
        let label: String
        var id: String { "\(at)-\(side)" }
        var isBuy: Bool { side == "buy" }
    }
    let position: TraderPositionRow
    let price: Double?
    let fills: [Fill]
    let marks: [Mark]
    let line: [[Double]]
}

enum TraderText {
    /// "23.5 days", "4.4 hrs", "12 min": how long a trade is held.
    static func hold(_ ms: Double?) -> String {
        guard let ms, ms > 0 else { return "—" }
        let minutes = ms / 60_000
        if minutes < 60 { return "\(max(1, Int(minutes.rounded()))) min" }
        let hours = minutes / 60
        if hours < 48 { return String(format: "%.1f hrs", hours) }
        return String(format: "%.1f days", hours / 24)
    }

    static func percent(_ value: Double?) -> String? {
        guard let value, value.isFinite else { return nil }
        return String(format: "%@%.2f%%", value >= 0 ? "+" : "−", abs(value))
    }

    /// "Nov 6 at 4:47 PM", with the year once it isn't this one.
    static func moment(_ ms: Double?) -> String {
        guard let ms else { return "Earlier" }
        let date = Date(timeIntervalSince1970: ms / 1000)
        let sameYear = Calendar.current.isDate(date, equalTo: .now, toGranularity: .year)
        return date.formatted(sameYear ? .dateTime.month(.abbreviated).day() : .dateTime.month(.abbreviated).day().year())
            + " at " + date.formatted(date: .omitted, time: .shortened)
    }

    static func day(_ ms: Double) -> String {
        let date = Date(timeIntervalSince1970: ms / 1000)
        if Calendar.current.isDateInToday(date) { return "Today" }
        if Calendar.current.isDateInYesterday(date) { return "Yesterday" }
        return date.formatted(.dateTime.month(.abbreviated).day().year())
    }

    static func price(_ value: Double) -> String {
        let digits = value >= 100 ? 2 : (value >= 1 ? 4 : (value >= 0.01 ? 5 : 8))
        return "$" + value.formatted(.number.precision(.fractionLength(0...digits)))
    }

    static func tint(_ value: Double?) -> Color {
        guard let value, value != 0 else { return DeskColor.nightText.color }
        return (value > 0 ? DeskColor.rise : DeskColor.fall).color
    }
}

/// Win rate, the week's profit and how long a trade is held, side by side under a trader's name.
struct TraderStatsStrip: View {
    let stats: TraderLedger.Stats

    var body: some View {
        HStack(spacing: 0) {
            stat(stats.winRate.map { "\(Int($0.rounded()))%" } ?? "—", "Win rate", tint: stats.winRate.map { $0 >= 50 ? DeskColor.rise.color : DeskColor.nightText.color } ?? DeskColor.nightText.color)
            stat(TraderFormat.compact(stats.pnl7d, signed: true), "7D P&L", tint: TraderText.tint(stats.pnl7d))
            stat(TraderText.hold(stats.avgHoldMs), "Avg. hold", tint: DeskColor.nightText.color)
        }
        .padding(.vertical, 12)
        .deskGlass(in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .accessibilityElement(children: .combine)
    }

    private func stat(_ value: String, _ label: String, tint: Color) -> some View {
        VStack(spacing: 3) {
            Text(value)
                .font(.system(size: 16, weight: .bold, design: .rounded).monospacedDigit())
                .foregroundStyle(tint)
                .lineLimit(1).minimumScaleFactor(0.7)
            Text(label)
                .font(.system(size: 11, weight: .medium, design: .rounded))
                .foregroundStyle(DeskColor.nightMuted.color)
        }
        .frame(maxWidth: .infinity)
    }
}

/// A token's or a perp's picture: the one the venue gives, the app's own for a coin it knows,
/// else the symbol on a colour.
struct TraderPositionLogo: View {
    let symbol: String
    let seed: String
    let url: URL?
    var size: CGFloat = 38

    var body: some View {
        Group {
            if UIImage(named: symbol.uppercased()) != nil {
                Image(symbol.uppercased()).resizable().scaledToFit()
            } else {
                RemoteImage(url: url, fill: true) { TokenSymbolBadge(symbol: symbol, seed: seed, size: size) }
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
        .accessibilityLabel(symbol)
    }
}
