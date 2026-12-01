import DeskUI
import Foundation
import Observation
import SwiftUI

/// One Phoenix market as its page's About tab reads it (web/api/_phoenix.mjs, `phx-market`).
struct PhoenixMarketDetail: Decodable, Equatable {
    struct Funding: Decodable, Equatable { let hourly: Double?; let eightHours: Double?; let yearly: Double? }

    let symbol: String
    let name: String
    let kind: PhoenixMarket.Kind
    let description: String?
    let pricing: String
    let afterHours: Bool
    /// When the market's pricing next changes session, in milliseconds.
    let nextSession: Double?
    let mark: Double?
    let oracle: Double?
    let volume: Double?
    let openInterest: Double?
    let openInterestCap: Double?
    let funding: Funding
    let maxLeverage: Double
    let phoenixMaxLeverage: Double
    let maintenance: Double
    let takerFee: Double
    let makerFee: Double
    let deskFee: Double
    let minimum: Double
}

struct PhoenixMarketTraders: Decodable, Equatable {
    struct Trader: Decodable, Equatable, Identifiable {
        let owner: String
        let pnl: Double
        let volume: Double
        let fills: Int
        var id: String { owner }
    }
    struct Basis: Decodable, Equatable { let traders: Int; let at: Double? }

    let building: Bool
    let traders: [Trader]
    let basis: Basis?
}

/// A Phoenix market's order book, live from Phoenix's stream (`l2Book`), while its page is open.
@MainActor @Observable
final class PhoenixBook {
    struct Level: Equatable, Identifiable { let price: Double; let size: Double; var id: Double { price } }

    private(set) var bids: [Level] = []
    private(set) var asks: [Level] = []
    private(set) var failed = false

    @ObservationIgnored private var lastPublished = Date.distantPast

    var spread: Double? {
        guard let bid = bids.first?.price, let ask = asks.first?.price else { return nil }
        return ask - bid
    }

    func run(symbol: String, depth: Int = 10) async {
        while !Task.isCancelled {
            guard let url = URL(string: "wss://perp-api.phoenix.trade/v1/ws") else { return }
            let task = URLSession.shared.webSocketTask(with: url)
            task.resume()
            let ask = #"{"type":"subscribe","subscription":{"channel":"l2Book","coin":"\#(symbol)"}}"#
            try? await task.send(.string(ask))
            while !Task.isCancelled {
                guard let message = try? await task.receive() else { break }
                guard case .string(let text) = message, let (bids, asks) = Self.levels(text, coin: symbol, depth: depth) else { continue }
                // Several updates a second; the book redraws at most four times a second.
                guard Date.now.timeIntervalSince(lastPublished) >= 0.25 else { continue }
                lastPublished = .now
                if bids != self.bids || asks != self.asks { self.bids = bids; self.asks = asks }
                failed = false
            }
            task.cancel(with: .goingAway, reason: nil)
            if Task.isCancelled { return }
            if bids.isEmpty { failed = true }
            try? await Task.sleep(for: .seconds(2))
        }
    }

    nonisolated private static func levels(_ text: String, coin: String, depth: Int) -> ([Level], [Level])? {
        guard let data = text.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              object["channel"] as? String == "l2Book", object["coin"] as? String == coin else { return nil }
        func read(_ key: String) -> [Level] {
            ((object[key] as? [[Any]]) ?? []).prefix(depth).compactMap { pair in
                guard pair.count >= 2, let price = (pair[0] as? NSNumber)?.doubleValue, let size = (pair[1] as? NSNumber)?.doubleValue else { return nil }
                return Level(price: price, size: size)
            }
        }
        return (read("bids"), read("asks"))
    }
}

/// The book's two sides, best prices meeting in the middle, each level's bar its share of the
/// depth shown.
struct PhoenixBookView: View {
    let book: PhoenixBook
    let symbol: String

    var body: some View {
        if book.bids.isEmpty && book.asks.isEmpty {
            if book.failed {
                ContentUnavailableView("The book isn't loading", systemImage: "wifi.slash", description: Text("Phoenix's live feed is unreachable. It retries on its own."))
            } else {
                VStack(spacing: 18) {
                    SkeletonRow(widthFraction: 0.88)
                    SkeletonRow(widthFraction: 0.64)
                    SkeletonRow(widthFraction: 0.76)
                }
                .padding(.vertical, 12)
            }
        } else {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text("Bids").foregroundStyle(DeskColor.rise.color)
                    Spacer()
                    if let spread = book.spread, let mid = mid {
                        Text("Spread \(Self.spread(spread)) · \(String(format: "%.3f%%", spread / mid * 100))")
                            .foregroundStyle(DeskColor.nightMuted.color)
                    }
                    Spacer()
                    Text("Asks").foregroundStyle(DeskColor.fall.color)
                }
                .font(.system(size: 13, weight: .semibold, design: .rounded).monospacedDigit())
                HStack(alignment: .top, spacing: 6) {
                    side(book.bids, bid: true)
                    side(book.asks, bid: false)
                }
                Text("Phoenix is an order book: a market order fills against these resting orders, best price first. Sizes are in \(symbol).")
                    .font(.footnote)
                    .foregroundStyle(DeskColor.nightMuted.color)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(16)
            .deskGlass(in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        }
    }

    private var mid: Double? {
        guard let bid = book.bids.first?.price, let ask = book.asks.first?.price else { return nil }
        return (bid + ask) / 2
    }

    /// Enough decimals to tell neighbouring levels apart (an FX book moves in 0.00001s).
    private var digits: Int {
        let prices = (book.bids + book.asks).map(\.price).sorted()
        let step = zip(prices, prices.dropFirst()).map { $1 - $0 }.filter { $0 > 1e-12 }.min()
        guard let step else { return 2 }
        return max(2, min(8, Int((-log10(step)).rounded(.up))))
    }

    private func price(_ value: Double) -> String { "$" + String(format: "%.\(digits)f", value) }

    private var deepest: Double { max(book.bids.map(\.size).max() ?? 0, book.asks.map(\.size).max() ?? 0, 1e-9) }

    private func side(_ levels: [PhoenixBook.Level], bid: Bool) -> some View {
        let tint = bid ? DeskColor.rise.color : DeskColor.fall.color
        return VStack(spacing: 3) {
            ForEach(levels) { level in
                HStack(spacing: 6) {
                    if bid {
                        Text(Self.size(level.size)).foregroundStyle(DeskColor.nightMuted.color)
                        Spacer(minLength: 2)
                        Text(price(level.price)).foregroundStyle(tint)
                    } else {
                        Text(price(level.price)).foregroundStyle(tint)
                        Spacer(minLength: 2)
                        Text(Self.size(level.size)).foregroundStyle(DeskColor.nightMuted.color)
                    }
                }
                .font(.system(size: 12, weight: .semibold, design: .rounded).monospacedDigit())
                .lineLimit(1)
                .padding(.horizontal, 6)
                .frame(height: 22)
                .background(alignment: bid ? .trailing : .leading) {
                    GeometryReader { proxy in
                        tint.opacity(0.16)
                            .frame(width: proxy.size.width * min(1, level.size / deepest))
                            .frame(maxWidth: .infinity, alignment: bid ? .trailing : .leading)
                    }
                }
                .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
            }
        }
        .frame(maxWidth: .infinity)
    }

    /// The gap between best bid and ask at the precision it actually has (a cent, not "0.01000").
    private static func spread(_ value: Double) -> String {
        guard value > 0 else { return "$0" }
        let digits = max(2, min(8, Int((-log10(value)).rounded(.up)) + 1))
        var text = String(format: "%.\(digits)f", value)
        while text.hasSuffix("0"), text.split(separator: ".").last.map({ $0.count > 2 }) == true { text.removeLast() }
        return "$" + text
    }

    private static func size(_ value: Double) -> String {
        value >= 1_000_000 ? String(format: "%.1fM", value / 1_000_000)
            : value >= 10_000 ? String(format: "%.1fK", value / 1_000)
            : value >= 100 ? String(format: "%.0f", value)
            : value >= 1 ? String(format: "%.2f", value) : String(format: "%.4f", value)
    }
}

/// The week's best traders on this market, worked out from Phoenix's busiest traders' fills.
struct PhoenixTradersView: View {
    let board: PhoenixMarketTraders?
    let onOpen: (String) -> Void

    var body: some View {
        if let board, !board.traders.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                Text("This week on Phoenix, by profit")
                    .font(.system(size: 13, weight: .semibold, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
                    .padding(.bottom, 6)
                ForEach(Array(board.traders.prefix(15).enumerated()), id: \.element.id) { rank, trader in
                    Button { onOpen(trader.owner) } label: { row(rank: rank, trader: trader) }
                        .buttonStyle(.plain)
                }
                if let basis = board.basis {
                    Text("Ranked among Phoenix's \(basis.traders) most active traders, from their own fills over the last 7 days.")
                        .font(.footnote)
                        .foregroundStyle(DeskColor.nightMuted.color)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.top, 10)
                }
            }
        } else if let board, !board.building {
            ContentUnavailableView("No big traders here this week", systemImage: "person.3",
                                   description: Text("None of Phoenix's most active traders traded this market in the last 7 days."))
        } else {
            VStack(alignment: .leading, spacing: 18) {
                if board?.building == true {
                    Text("Reading this week's trades…")
                        .font(.system(size: 13, weight: .semibold, design: .rounded))
                        .foregroundStyle(DeskColor.nightMuted.color)
                }
                SkeletonRow(widthFraction: 0.88)
                SkeletonRow(widthFraction: 0.64)
                SkeletonRow(widthFraction: 0.76)
            }
            .padding(.vertical, 12)
        }
    }

    private func row(rank: Int, trader: PhoenixMarketTraders.Trader) -> some View {
        HStack(spacing: 12) {
            Text("\(rank + 1)")
                .font(.system(size: 14, weight: .bold, design: .rounded).monospacedDigit())
                .foregroundStyle(DeskColor.nightMuted.color)
                .frame(width: 22, alignment: .leading)
            TraderAvatar(address: trader.owner, size: 34)
            VStack(alignment: .leading, spacing: 2) {
                Text(trader.owner.prefix(4) + "…" + trader.owner.suffix(4))
                    .font(.system(size: 15, weight: .semibold, design: .monospaced))
                Text("\(TraderFormat.compact(trader.volume)) traded · \(trader.fills) fill\(trader.fills == 1 ? "" : "s")")
                    .font(.system(size: 12, weight: .medium, design: .rounded).monospacedDigit())
                    .foregroundStyle(DeskColor.nightMuted.color)
            }
            Spacer(minLength: 8)
            Text((trader.pnl >= 0 ? "+" : "−") + TraderFormat.compact(abs(trader.pnl)))
                .font(.system(size: 15, weight: .bold, design: .rounded).monospacedDigit())
                .foregroundStyle(trader.pnl >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
            Image(systemName: "chevron.right")
                .font(.system(size: 11, weight: .bold))
                .foregroundStyle(DeskColor.nightMuted.color)
        }
        .frame(height: 56)
        .contentShape(Rectangle())
    }
}

/// What the market is, how Phoenix prices it, and what holding it costs.
struct PhoenixAboutView: View {
    let detail: PhoenixMarketDetail?
    let minimum: Double

    var body: some View {
        if let detail {
            VStack(alignment: .leading, spacing: 14) {
                if let description = detail.description {
                    Text(description)
                        .font(.system(size: 14, weight: .medium, design: .rounded))
                        .fixedSize(horizontal: false, vertical: true)
                }
                VStack(alignment: .leading, spacing: 6) {
                    Text(detail.afterHours ? "Pricing · after hours now" : "Pricing")
                        .font(.system(size: 13, weight: .semibold, design: .rounded))
                        .foregroundStyle(DeskColor.nightMuted.color)
                    Text(detail.pricing)
                        .font(.system(size: 13, weight: .medium, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color.opacity(0.85))
                        .fixedSize(horizontal: false, vertical: true)
                    if let next = detail.nextSession, next > Date.now.timeIntervalSince1970 * 1000 {
                        Text("Next session change \(Date(timeIntervalSince1970: next / 1000).formatted(.dateTime.weekday(.abbreviated).hour().minute()))")
                            .font(.system(size: 12, weight: .medium, design: .rounded))
                            .foregroundStyle(DeskColor.nightMuted.color)
                    }
                }
                Divider().overlay(Color.white.opacity(0.08))
                VStack(spacing: 12) {
                    ValueRow(label: "Mark price", value: detail.mark.map(price) ?? "—")
                    ValueRow(label: "Index price", value: detail.oracle.map(price) ?? "—")
                    ValueRow(label: "24h volume", value: detail.volume.map { TraderFormat.compact($0) } ?? "—")
                    ValueRow(label: "Open interest", value: openInterest)
                    ValueRow(label: "Funding", value: funding)
                    ValueRow(label: "Leverage", value: leverage)
                    ValueRow(label: "Liquidated below", value: String(format: "%.1f%% of position value", detail.maintenance * 100))
                    ValueRow(label: "Fees", value: String(format: "%.3f%% taker, %.4f%% maker", detail.takerFee * 100, detail.makerFee * 100))
                    ValueRow(label: "Desk's fee", value: String(format: "%.2f%% of size", detail.deskFee * 100))
                    ValueRow(label: "Smallest trade", value: "$\(Int(minimum))")
                    ValueRow(label: "Venue", value: "Phoenix order book, on Solana")
                }
            }
            .padding(16)
            .deskGlass(in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        } else {
            VStack(spacing: 18) {
                SkeletonRow(widthFraction: 0.88)
                SkeletonRow(widthFraction: 0.64)
                SkeletonRow(widthFraction: 0.76)
            }
            .padding(.vertical, 12)
        }
    }

    private func price(_ value: Double) -> String {
        detail?.kind == .fx ? String(format: "$%.5f", value) : PhoenixFormat.price(value)
    }

    private var openInterest: String {
        guard let detail, let open = detail.openInterest else { return "—" }
        return detail.openInterestCap.map { "\(TraderFormat.compact(open)) of \(TraderFormat.compact($0)) cap" } ?? TraderFormat.compact(open)
    }

    private var funding: String {
        guard let detail, let hourly = detail.funding.hourly else { return "—" }
        let yearly = detail.funding.yearly.map { String(format: ", %.1f%% a year", abs($0)) } ?? ""
        return (hourly >= 0 ? "Longs pay " : "Shorts pay ") + String(format: "%.4f%% an hour", abs(hourly)) + yearly
    }

    private var leverage: String {
        guard let detail else { return "—" }
        let desk = "Up to \(Int(detail.maxLeverage))x, isolated"
        return detail.phoenixMaxLeverage > detail.maxLeverage ? desk + " (Phoenix allows \(Int(detail.phoenixMaxLeverage))x)" : desk
    }
}
