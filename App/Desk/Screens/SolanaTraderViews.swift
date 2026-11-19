import DeskUI
import SwiftUI

/// A Solana wallet's Jupiter Perps record (web/api/_jupiter-perps.mjs, view=perp-trader).
struct SolanaTraderRecord: Decodable, Equatable {
    struct Window: Decodable, Equatable {
        let pnl: Double
        let closes: Int
        let winRate: Double?
        let volume: Double
    }
    struct Trade: Decodable, Equatable, Identifiable {
        let market: String
        let side: String
        let action: String
        let size: Double
        let price: Double?
        let pnl: Double?
        let at: Double?
        let tx: String?
        var id: String { (tx ?? "") + action + String(at ?? 0) }
        var isClose: Bool { action != "Increase" }
    }
    let week: Window
    let month: Window
    let trades: [Trade]
    let positions: [SolanaPerpPosition]

    var isEmpty: Bool { month.closes == 0 && positions.isEmpty && trades.isEmpty }
}

/// One of this week's best Jupiter Perps traders (view=perp-leaders).
struct SolanaLeader: Decodable, Identifiable, Equatable {
    let owner: String
    let pnl: Double
    let volume: Double
    let markets: [String]
    var id: String { owner }
}

/// A top trader wherever they trade: Perpl's ranked by open profit, Jupiter's by profit taken
/// this week. One list, ranked by money.
enum TopTrader: Identifiable {
    case perpl(TraderSnapshot)
    case solana(SolanaLeader)

    var id: String {
        switch self {
        case .perpl(let trader): trader.id
        case .solana(let leader): leader.owner
        }
    }
    var address: String {
        switch self {
        case .perpl(let trader): trader.address
        case .solana(let leader): leader.owner
        }
    }
    var money: Double {
        switch self {
        case .perpl(let trader): trader.pnl.flatMap(Double.init) ?? 0
        case .solana(let leader): leader.pnl
        }
    }
}

extension SolanaPerpsAPI {
    static func leaders() async throws -> [SolanaLeader] {
        struct Board: Decodable { let traders: [SolanaLeader] }
        var components = URLComponents(url: base, resolvingAgainstBaseURL: false)!
        components.queryItems = [.init(name: "view", value: "perp-leaders")]
        guard let url = components.url else { throw URLError(.badURL) }
        let (data, response) = try await URLSession.shared.data(from: url)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        return try JSONDecoder().decode(Board.self, from: data).traders
    }

    static func trader(_ owner: String) async throws -> SolanaTraderRecord {
        var components = URLComponents(url: base, resolvingAgainstBaseURL: false)!
        components.queryItems = [.init(name: "view", value: "perp-trader"), .init(name: "owner", value: owner)]
        guard let url = components.url else { throw URLError(.badURL) }
        let (data, response) = try await URLSession.shared.data(from: url)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        return try JSONDecoder().decode(SolanaTraderRecord.self, from: data)
    }
}

/// A Solana trader's perps on their profile: how this week and month went, what's open now,
/// and the latest closes. Shows nothing for a wallet that doesn't trade Jupiter Perps.
struct SolanaPerpRecordCard: View {
    let address: String
    @State private var record: SolanaTraderRecord?
    @State private var window = 0

    var body: some View {
        Group {
            if let record, !record.isEmpty {
                card(record)
            } else {
                // Something has to be on screen for the load below to start.
                Color.clear.frame(height: 0)
            }
        }
        .task(id: address) {
            for attempt in 0..<3 {
                if let fresh = try? await SolanaPerpsAPI.trader(address) { withAnimation(.snappy) { record = fresh }; return }
                try? await Task.sleep(for: .seconds(2 * Double(attempt + 1)))
            }
        }
    }

    private func card(_ record: SolanaTraderRecord) -> some View {
        let shown = window == 0 ? record.week : record.month
        return VStack(alignment: .leading, spacing: 12) {
            HStack {
                Label("Perps on Jupiter", systemImage: "chart.line.uptrend.xyaxis")
                    .font(.system(size: 15, weight: .bold, design: .rounded))
                Spacer()
                Picker("Window", selection: $window) {
                    Text("7D").tag(0)
                    Text("30D").tag(1)
                }
                .pickerStyle(.segmented)
                .frame(width: 110)
            }
            HStack(alignment: .firstTextBaseline) {
                VStack(alignment: .leading, spacing: 2) {
                    Text((shown.pnl >= 0 ? "+" : "−") + TraderFormat.compact(abs(shown.pnl)))
                        .font(.system(size: 26, weight: .bold, design: .rounded).monospacedDigit())
                        .foregroundStyle(shown.pnl >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
                        .contentTransition(.numericText())
                    Text("Realized from \(shown.closes) close\(shown.closes == 1 ? "" : "s")")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                VStack(alignment: .trailing, spacing: 2) {
                    Text(shown.winRate.map { "\(Int(($0 * 100).rounded()))% win" } ?? "—")
                        .font(.system(size: 15, weight: .semibold, design: .rounded).monospacedDigit())
                    Text("\(TraderFormat.compact(shown.volume)) traded")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }
            if !record.positions.isEmpty {
                Divider().overlay(Color.white.opacity(0.08))
                Text("Open now").font(.caption.weight(.bold)).foregroundStyle(.secondary).textCase(.uppercase)
                ForEach(record.positions) { position in
                    HStack(spacing: 10) {
                        MarketTokenLogo(symbol: position.market, size: 26, jupiter: true)
                        Text("\(position.isLong ? "Long" : "Short") \(position.market) \(Int(position.leverage.rounded()))x")
                            .font(.system(size: 14, weight: .semibold, design: .rounded))
                        Spacer()
                        VStack(alignment: .trailing, spacing: 1) {
                            Text((position.pnl >= 0 ? "+" : "−") + TraderFormat.compact(abs(position.pnl)))
                                .foregroundStyle(position.pnl >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
                            Text(TraderFormat.compact(position.size)).foregroundStyle(.secondary)
                        }
                        .font(.system(size: 13, weight: .semibold, design: .rounded).monospacedDigit())
                    }
                }
            }
            let closes = record.trades.filter(\.isClose).prefix(4)
            if !closes.isEmpty {
                Divider().overlay(Color.white.opacity(0.08))
                Text("Latest closes").font(.caption.weight(.bold)).foregroundStyle(.secondary).textCase(.uppercase)
                ForEach(Array(closes)) { trade in
                    HStack(spacing: 10) {
                        MarketTokenLogo(symbol: trade.market, size: 26, jupiter: true)
                        VStack(alignment: .leading, spacing: 1) {
                            Text("\(trade.side == "long" ? "Long" : "Short") \(trade.market) · \(TraderFormat.compact(trade.size))")
                                .font(.system(size: 14, weight: .semibold, design: .rounded))
                            if let at = trade.at {
                                Text(Date(timeIntervalSince1970: at), style: .relative).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        Spacer()
                        if let pnl = trade.pnl {
                            Text((pnl >= 0 ? "+" : "−") + TraderFormat.compact(abs(pnl)))
                                .font(.system(size: 14, weight: .bold, design: .rounded).monospacedDigit())
                                .foregroundStyle(pnl >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
                        }
                    }
                }
            }
        }
        .padding(16)
        .deskGlass(in: RoundedRectangle(cornerRadius: 22, style: .continuous))
    }
}
