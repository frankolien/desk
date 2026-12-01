import DeskUI
import SwiftUI
import UIKit

enum PhoenixFormat {
    static func price(_ value: Double) -> String {
        switch abs(value) {
        case 1_000...: "$" + value.formatted(.number.precision(.fractionLength(0)))
        case 1...: String(format: "$%.2f", value)
        case 0.01...: String(format: "$%.4f", value)
        default: "$" + value.formatted(.number.precision(.significantDigits(4)))
        }
    }

    static func kind(_ kind: PhoenixMarket.Kind) -> String {
        switch kind {
        case .crypto: "Crypto"
        case .stock: "Stock"
        case .commodity: "Commodity"
        case .fx: "Currency"
        }
    }
}

/// Phoenix's mark, on a market's picture the way Jupiter's sits on its coins.
struct PhoenixBadge: View {
    var size: CGFloat = 14
    var body: some View {
        Image(systemName: "flame.fill")
            .font(.system(size: size * 0.6, weight: .bold))
            .foregroundStyle(.white)
            .frame(width: size, height: size)
            .background(Color(red: 0.98, green: 0.45, blue: 0.16), in: Circle())
            .overlay(Circle().stroke(Color.black, lineWidth: 1.5))
    }
}

struct PhoenixLogo: View {
    let market: PhoenixMarket
    var size: CGFloat = 40

    var body: some View {
        Group {
            if market.kind == .crypto, UIImage(named: market.symbol.uppercased()) != nil {
                Image(market.symbol.uppercased()).resizable().scaledToFit()
            } else {
                RemoteImage(url: market.logo.flatMap(URL.init(string:))) {
                    TokenSymbolBadge(symbol: market.symbol, seed: market.symbol, size: size)
                }
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: market.kind == .crypto ? size / 2 : size * 0.28, style: .continuous))
        .overlay(alignment: .bottomTrailing) {
            if size >= 26 { PhoenixBadge(size: max(12, size * 0.38)).offset(x: size * 0.06, y: size * 0.06) }
        }
    }
}

struct PhoenixMarketRow: View {
    let market: PhoenixMarket

    private var subtitle: String {
        if let volume = market.volume, volume > 0 { return "\(TraderFormat.compact(volume)) Vol" }
        return market.name == market.symbol ? PhoenixFormat.kind(market.kind) : market.name
    }

    var body: some View {
        HStack(spacing: 12) {
            PhoenixLogo(market: market, size: 40)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(market.symbol)
                        .font(.system(size: 16, weight: .semibold, design: .rounded))
                    Text("\(Int(market.maxLeverage))x")
                        .font(.system(size: 11, weight: .bold, design: .rounded))
                        .foregroundStyle(DeskColor.nightMuted.color)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 2)
                        .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                }
                Text(subtitle)
                    .font(.system(size: 13, weight: .medium, design: .rounded).monospacedDigit())
                    .foregroundStyle(DeskColor.nightMuted.color)
                    .lineLimit(1)
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 3) {
                TickText(text: market.price.map(PhoenixFormat.price) ?? "—", value: market.price,
                         font: .system(size: 16, weight: .semibold, design: .rounded).monospacedDigit())
                if let change = market.change {
                    Text(String(format: "%+.2f%%", change))
                        .font(.system(size: 13, weight: .semibold, design: .rounded).monospacedDigit())
                        .foregroundStyle(change >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
                }
            }
        }
        .foregroundStyle(DeskColor.nightText.color)
        .frame(height: 64)
        .contentShape(Rectangle())
    }
}

/// The Markets tab's Phoenix list: every market Phoenix lists on Solana, by kind.
struct PhoenixPerpsSection: View {
    let onOpen: (PhoenixMarket) -> Void
    @State private var kind: PhoenixMarket.Kind?
    @State private var showsAll = false

    private var perps: PhoenixPerps { .shared }
    private var shown: [PhoenixMarket] { perps.markets.filter { kind == nil || $0.kind == kind } }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 6) {
                Text("Every market")
                    .font(.system(size: 17, weight: .bold, design: .rounded))
                    .foregroundStyle(DeskColor.nightText.color)
                Text("via Phoenix")
                    .font(.system(size: 13, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
                Spacer()
                if !perps.markets.isEmpty {
                    Text("\(perps.markets.count) markets")
                        .font(.system(size: 13, weight: .medium, design: .rounded).monospacedDigit())
                        .foregroundStyle(DeskColor.nightMuted.color)
                }
            }
            ForEach(perps.positions) { position in
                if let market = perps.market(position.symbol) {
                    Button { onOpen(market) } label: { PhoenixPositionRow(position: position, market: market) }
                        .buttonStyle(.plain)
                }
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    chip("All", selected: kind == nil) { kind = nil }
                    ForEach([PhoenixMarket.Kind.crypto, .stock, .commodity, .fx], id: \.self) { item in
                        chip(item == .fx ? "FX" : item == .stock ? "Stocks" : item == .commodity ? "Commodities" : "Crypto", selected: kind == item) { kind = item }
                    }
                }
            }
            if perps.markets.isEmpty {
                if perps.failed {
                    Text("Phoenix couldn't be reached. Pull down to try again.")
                        .font(.footnote)
                        .foregroundStyle(DeskColor.nightMuted.color)
                } else {
                    VStack(spacing: 18) { SkeletonRow(widthFraction: 0.9); SkeletonRow(widthFraction: 0.7) }.padding(.vertical, 8)
                }
            } else {
                LazyVStack(spacing: 0) {
                    ForEach(showsAll ? shown : Array(shown.prefix(8))) { market in
                        Button { onOpen(market) } label: { PhoenixMarketRow(market: market) }
                            .buttonStyle(.plain)
                    }
                }
                if shown.count > 8 {
                    Button { withAnimation(.snappy) { showsAll.toggle() } } label: {
                        Text(showsAll ? "Show fewer" : "Show all \(shown.count)")
                            .font(.system(size: 14, weight: .semibold, design: .rounded))
                            .frame(maxWidth: .infinity)
                            .frame(height: 40)
                            .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(DeskColor.nightText.color)
                    .deskGlass(interactive: true, in: Capsule())
                }
            }
        }
        .task { await perps.loadMarkets() }
        .task { await PhoenixLive.shared.watch() }
    }

    private func chip(_ title: String, selected: Bool, _ pick: @escaping () -> Void) -> some View {
        Button {
            Haptics.selection()
            withAnimation(.snappy(duration: 0.2)) { pick(); showsAll = false }
        } label: {
            Text(title)
                .font(.system(size: 14, weight: .semibold, design: .rounded))
                .foregroundStyle(selected ? DeskColor.nightText.color : DeskColor.nightMuted.color)
                .padding(.horizontal, 14)
                .frame(height: 32)
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .deskGlass(interactive: true, tint: selected ? Color.white.opacity(0.14) : nil, in: Capsule())
    }
}

/// An open Phoenix position, in the Markets list above the markets themselves.
struct PhoenixPositionRow: View {
    let position: PhoenixPosition
    let market: PhoenixMarket

    var body: some View {
        HStack(spacing: 12) {
            PhoenixLogo(market: market, size: 40)
            VStack(alignment: .leading, spacing: 3) {
                Text("\(position.isLong ? "Long" : "Short") \(position.symbol)\(position.leverage.map { " · \(Int($0.rounded()))x" } ?? "")")
                    .font(.system(size: 16, weight: .semibold, design: .rounded))
                Text(position.liquidation.map { "Liquidation " + PhoenixFormat.price($0) } ?? "Isolated")
                    .font(.system(size: 13, weight: .medium, design: .rounded).monospacedDigit())
                    .foregroundStyle(DeskColor.nightMuted.color)
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 3) {
                Text(String(format: "$%.2f", max(0, position.value ?? 0)))
                    .font(.system(size: 16, weight: .semibold, design: .rounded).monospacedDigit())
                Text(String(format: "%+.2f", position.pnl))
                    .font(.system(size: 13, weight: .semibold, design: .rounded).monospacedDigit())
                    .foregroundStyle(position.pnl >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
            }
        }
        .foregroundStyle(DeskColor.nightText.color)
        .frame(height: 64)
        .padding(.horizontal, 12)
        .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .contentShape(Rectangle())
    }
}

// MARK: - Market page

@MainActor @Observable
final class PhoenixChart {
    private(set) var candles: [ChartCandle] = []
    private(set) var failed = false
    var series = SolanaPerpChart.series[1] { didSet { if series != oldValue { candles = [] } } }

    func run(symbol: String) async {
        while !Task.isCancelled {
            await load(symbol: symbol)
            try? await Task.sleep(for: .seconds(10))
        }
    }

    func load(symbol: String) async {
        let asked = series
        guard let fresh = try? await PhoenixAPI.candles(symbol: symbol, interval: asked.id, count: asked.load), !fresh.isEmpty else {
            if candles.isEmpty { failed = true }
            return
        }
        guard asked == series else { return }
        if fresh != candles { candles = fresh }
        failed = false
    }
}

/// One Phoenix market: price, chart, the person's position on it, and Long or Short.
struct PhoenixPerpScreen: View {
    let app: AppModel
    let symbol: String

    @Environment(\.dismiss) private var dismiss
    @Environment(\.perpSwitch) private var perpSwitch
    @State private var chart = PhoenixChart()
    @State private var ticket: Bool?
    @State private var working: String?
    @State private var problem: String?
    @State private var said: String?
    @State private var scrubbing = false
    @State private var readout = ChartReadout()
    @ChartModeChoice(default: .candles) private var mode
    @State private var tab: Tab = .book
    @State private var book = PhoenixBook()
    @State private var detail: PhoenixMarketDetail?
    @State private var board: PhoenixMarketTraders?
    @State private var openTrader: String?

    /// Where Jupiter's page has its pool: Phoenix is an order book.
    private enum Tab: String, CaseIterable { case book = "Order book", traders = "Top traders", about = "About" }

    private var perps: PhoenixPerps { .shared }
    private var market: PhoenixMarket? { perps.market(symbol) }
    private var held: [PhoenixPosition] { perps.positions.filter { $0.symbol == symbol } }

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            ScrollViewReader { scroller in
            ScrollView(showsIndicators: false) {
                VStack(alignment: .leading, spacing: 0) {
                    header
                    if let perpSwitch {
                        PerpSwitcherBar(venue: .phoenix, venueSymbol: symbol, action: perpSwitch).padding(.top, 14)
                    }
                    priceRow.padding(.top, 24)
                    VStack(spacing: 14) {
                        PriceChart(candles: chart.candles, mode: mode, span: chart.series.span, guides: guides,
                                   loading: chart.candles.isEmpty && !chart.failed, emptyText: "The chart will be back shortly.",
                                   readout: readout) { active in withAnimation(.easeOut(duration: 0.2)) { scrubbing = active } }
                            .frame(height: 260)
                            .overlay(alignment: .bottom) { Divider().overlay(Color.white.opacity(0.12)) }
                        ChartRail(series: SolanaPerpChart.series, more: SolanaPerpChart.more, selection: chart.series.id, mode: $mode) { chart.series = $0 }
                    }
                    .padding(.top, 18)
                    ForEach(held) { position in positionCard(position).padding(.top, 22) }
                    if let said {
                        Label(said, systemImage: "checkmark.circle.fill")
                            .font(.footnote.weight(.semibold).monospacedDigit())
                            .foregroundStyle(DeskColor.rise.color)
                            .padding(.top, 10)
                    }
                    if let problem {
                        Label(problem, systemImage: "exclamationmark.circle.fill")
                            .font(.footnote)
                            .foregroundStyle(DeskColor.fall.color)
                            .padding(.top, 10)
                    }
                    tabs.padding(.top, 26).id("tabs")
                    tabContent.padding(.top, 16)
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)
                .padding(.bottom, 24)
            }
            #if DEBUG
            .task {
                guard ProcessInfo.processInfo.arguments.contains("-phoenix-scroll-tabs") else { return }
                for _ in 0..<3 {
                    try? await Task.sleep(for: .seconds(2))
                    withAnimation { scroller.scrollTo("tabs", anchor: .top) }
                }
            }
            #endif
            }
            .refreshable { await perps.refresh(); await chart.load(symbol: symbol) }
            .safeAreaInset(edge: .bottom, spacing: 0) { tradeBar }
        }
        .foregroundStyle(DeskColor.nightText.color)
        .toolbar(.hidden, for: .navigationBar)
        .toolbar(.hidden, for: .tabBar)
        .statusBarHidden(scrubbing)
        .task(id: chart.series) { await chart.run(symbol: symbol) }
        .task { await perps.keepFresh(wallet: app.address?.checksummed, every: 6) }
        .task { await PhoenixLive.shared.watch() }
        .task(id: tab) { if tab == .book { await book.run(symbol: symbol) } }
        .task {
            while !Task.isCancelled {
                if let fresh = try? await PhoenixAPI.detail(symbol: symbol), fresh != detail { withAnimation(.snappy) { detail = fresh } }
                try? await Task.sleep(for: .seconds(30))
            }
        }
        .task {
            while !Task.isCancelled {
                if let fresh = try? await PhoenixAPI.traders(symbol: symbol), fresh != board { withAnimation(.snappy) { board = fresh } }
                try? await Task.sleep(for: .seconds(board?.building == false ? 300 : 15))
            }
        }
        .navigationDestination(item: $openTrader) { address in
            TrackedWalletProfile(address: address, model: app)
                .toolbar(.hidden, for: .navigationBar)
        }
        .sheet(item: Binding(get: { ticket.map(SideChoice.init) }, set: { ticket = $0?.long })) { choice in
            PhoenixTicketSheet(app: app, symbol: symbol, long: choice.long)
        }
        #if DEBUG
        .task {
            let arguments = ProcessInfo.processInfo.arguments
            if arguments.contains("-phoenix-tab-traders") { tab = .traders }
            if arguments.contains("-phoenix-tab-about") { tab = .about }
        }
        .task {
            if ProcessInfo.processInfo.arguments.contains("-phoenix-ticket") {
                try? await Task.sleep(for: .seconds(1.5))
                ticket = !ProcessInfo.processInfo.arguments.contains("-phoenix-short")
            }
        }
        #endif
    }

    private struct SideChoice: Identifiable { let long: Bool; var id: Bool { long } }

    private var header: some View {
        HStack(spacing: 12) {
            Button { dismiss() } label: {
                Image(systemName: "chevron.left")
                    .font(.system(size: 17, weight: .bold))
                    .frame(width: 32, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(DeskPressStyle())
            .foregroundStyle(DeskColor.nightMuted.color)
            .accessibilityLabel("Back")
            if let market { PhoenixLogo(market: market, size: 46) }
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 8) {
                    Text(symbol).font(.system(size: 22, weight: .bold, design: .rounded))
                    if let market {
                        Text("\(Int(market.maxLeverage))x")
                            .font(.system(size: 12, weight: .bold, design: .rounded))
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(Color.white.opacity(0.1), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    }
                }
                Text("\(market?.name ?? symbol) · Phoenix")
                    .font(.system(size: 15, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
                    .lineLimit(1)
            }
            Spacer(minLength: 0)
        }
    }

    private var priceRow: some View {
        let change = market?.change
        let up = (change ?? 0) >= 0
        return ChartHeadline(readout: readout, format: PhoenixFormat.price) {
            VStack(alignment: .leading, spacing: 6) {
                AmountText(market?.price.map(PhoenixFormat.price) ?? "—", size: 40)
                    .contentTransition(.numericText())
                    .animation(.snappy(duration: 0.25), value: market?.price)
                HStack(spacing: 6) {
                    if let change {
                        Image(systemName: up ? "arrowtriangle.up.fill" : "arrowtriangle.down.fill").font(.system(size: 9, weight: .bold))
                        Text(String(format: "%.2f%%", abs(change))).font(.system(size: 16, weight: .bold, design: .rounded).monospacedDigit())
                    }
                    Text("24h").font(.system(size: 14, weight: .medium, design: .rounded)).foregroundStyle(DeskColor.nightMuted.color)
                    if market?.afterHours == true {
                        Text("· after hours").font(.system(size: 14, weight: .medium, design: .rounded)).foregroundStyle(DeskColor.nightMuted.color)
                    }
                }
                .foregroundStyle(change == nil ? DeskColor.nightMuted.color : up ? DeskColor.rise.color : DeskColor.fall.color)
            }
        }
    }

    private var guides: [PriceGuide] {
        held.flatMap { position -> [PriceGuide] in
            let side = position.isLong ? "Long" : "Short"
            var lines: [PriceGuide] = []
            if let entry = position.entry { lines.append(PriceGuide(label: "\(side) entry", value: entry, text: PhoenixFormat.price(entry), tint: DeskColor.nightText.color)) }
            if let liquidation = position.liquidation { lines.append(PriceGuide(label: "\(side) liq.", value: liquidation, text: PhoenixFormat.price(liquidation), tint: DeskColor.fall.color)) }
            return lines
        }
    }

    private func positionCard(_ position: PhoenixPosition) -> some View {
        let tint = position.pnl >= 0 ? DeskColor.rise.color : DeskColor.fall.color
        let cover = perps.cover(for: position)
        return VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .firstTextBaseline) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("Your position")
                        .font(.system(size: 11, weight: .bold, design: .rounded))
                        .foregroundStyle(DeskColor.nightMuted.color)
                        .textCase(.uppercase)
                    Text("\(position.isLong ? "Long" : "Short") \(symbol)\(position.leverage.map { " · \(Int($0.rounded()))x" } ?? "")")
                        .font(.system(size: 17, weight: .semibold, design: .rounded))
                }
                Spacer()
                VStack(alignment: .trailing, spacing: 3) {
                    Text(signedDollarText(position.pnl))
                        .font(.system(size: 17, weight: .bold, design: .rounded).monospacedDigit())
                        .foregroundStyle(tint)
                    if let percent = position.pnlPercent {
                        Text(String(format: "%+.1f%% on margin", percent))
                            .font(.system(size: 12, weight: .medium, design: .rounded).monospacedDigit())
                            .foregroundStyle(DeskColor.nightMuted.color)
                    }
                }
            }
            VStack(spacing: 8) {
                figure("Size", position.mark.map { String(format: "$%.2f", position.size * $0) } ?? "—")
                figure("Entry", position.entry.map(PhoenixFormat.price) ?? "—")
                figure("Liquidation", position.liquidation.map(PhoenixFormat.price) ?? "—", tint: DeskColor.fall.color)
                if let cover, let level = cover.level {
                    figure("Covered at", PhoenixFormat.price(level), tint: DeskColor.rise.color)
                    figure("Cover pays", String(format: "$%.2f · until %@", cover.payout, cover.end.formatted(.dateTime.weekday(.abbreviated).day().month(.abbreviated))), tint: DeskColor.rise.color)
                }
            }
            Button { close(position) } label: {
                if let working {
                    HStack(spacing: 8) { ProgressView().controlSize(.small); Text(working) }
                } else {
                    Text(String(format: "Close · $%.2f back", max(0, position.value ?? 0)))
                }
            }
            .deskSecondaryButton()
            .frame(maxWidth: .infinity)
            .disabled(working != nil)
        }
        .padding(16)
        .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    }

    private func figure(_ title: String, _ value: String, tint: Color = DeskColor.nightText.color) -> some View {
        HStack {
            Text(title).foregroundStyle(DeskColor.nightMuted.color)
            Spacer()
            Text(value).foregroundStyle(tint).monospacedDigit()
        }
        .font(.system(size: 14, weight: .medium, design: .rounded))
    }

    private var tabs: some View {
        HStack(spacing: 0) {
            ForEach(Tab.allCases, id: \.self) { item in
                Button { withAnimation(.snappy(duration: 0.22)) { tab = item } } label: {
                    VStack(spacing: 10) {
                        Text(item.rawValue)
                            .font(.system(size: 15, weight: tab == item ? .bold : .medium, design: .rounded))
                            .foregroundStyle(tab == item ? .white : Color.white.opacity(0.45))
                        Rectangle().fill(tab == item ? Color.white : .clear).frame(height: 2)
                    }
                    .frame(maxWidth: .infinity)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .overlay(alignment: .bottom) { Rectangle().fill(Color.white.opacity(0.08)).frame(height: 0.5) }
    }

    @ViewBuilder private var tabContent: some View {
        switch tab {
        case .book: PhoenixBookView(book: book, symbol: symbol)
        case .traders: PhoenixTradersView(board: board) { openTrader = $0 }
        case .about: PhoenixAboutView(detail: detail, minimum: perps.minimum)
        }
    }

    private var tradeBar: some View {
        HStack(spacing: 10) {
            tradeButton(long: false)
            tradeButton(long: true)
        }
        .padding(.horizontal, 20)
        .padding(.top, 12)
        .padding(.bottom, 10)
        .background {
            Color.black
                .overlay(alignment: .top) {
                    LinearGradient(colors: [.black.opacity(0), .black], startPoint: .top, endPoint: .bottom).frame(height: 30).offset(y: -30)
                }
                .ignoresSafeArea()
        }
    }

    private func tradeButton(long: Bool) -> some View {
        Button { ticket = long } label: {
            Text(long ? "Long" : "Short")
                .font(.system(size: 17, weight: .bold, design: .rounded))
                .foregroundStyle(long ? DeskColor.rise.color : DeskColor.fall.color)
                .frame(maxWidth: .infinity)
                .frame(height: 52)
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .deskGlass(interactive: true, in: Capsule())
        .disabled(market == nil)
    }

    private func close(_ position: PhoenixPosition) {
        guard working == nil else { return }
        working = app.isTradingSessionOpen ? "Working…" : "Confirm with Face ID"
        problem = nil
        Task {
            do {
                let back = try await perps.close(position, model: app) { working = $0 }
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                withAnimation(.snappy) { said = String(format: "$%.2f back in your balance", back ?? position.value ?? 0) }
                Task { try? await Task.sleep(for: .seconds(4)); withAnimation(.easeOut) { said = nil } }
            } catch {
                problem = PredictionsAccount.sentence(for: error)
            }
            working = nil
        }
    }
}

// MARK: - Ticket

/// Long or short any Phoenix market, paid from the person's dollars. Each trade is isolated: it
/// has its own collateral and liquidation price, shown before anything is signed.
struct PhoenixTicketSheet: View {
    let app: AppModel
    let symbol: String
    @State var long: Bool
    @State private var amount = ""
    @State private var leverage: Double = 5
    @State private var phase: Phase = .idle
    @State private var showsFunds = false
    @State private var protects = false
    @State private var protection: SolanaPerpProtection?
    @State private var coverProblem: String?
    @Environment(\.dismiss) private var dismiss

    enum Phase: Equatable {
        case idle
        case working(String)
        case opened(Bool?)
        case failed(String)
    }

    static let choices: [Double] = [2, 5, 10, 20, 50]

    private var perps: PhoenixPerps { .shared }
    private var predictions: PredictionsAccount { .shared }
    private var market: PhoenixMarket? { perps.market(symbol) }
    private var tint: Color { long ? DeskColor.rise.color : DeskColor.fall.color }
    private var stake: Double { Double(amount) ?? 0 }
    private var quote: PhoenixQuote? { stake > 0 ? market?.quote(long: long, usd: stake, leverage: leverage) : nil }
    private var coverable: Bool { ["BTC", "ETH", "SOL"].contains(symbol) }
    private var protecting: Bool { coverable && protects && protection?.worth == true && stake > 0 }
    private var cover: Double { protection?.cost(covering: stake) ?? 0 }
    private var setUp: Double { (perps.account?.setUp ?? 0) + predictions.setUp }
    private var onSolana: Double { (perps.account?.usdc ?? SolanaPerpsAccount.shared.usdc) + (perps.account?.idle ?? 0) }
    private var inWallet: Double { app.spendableDollars }
    private var balance: Double { inWallet + onSolana }
    private var spendable: Double {
        let crossing = max(0, inWallet - 0.05) / 1.012
        return max(0, ((onSolana - setUp - (protecting ? cover : 0) + crossing) * 100).rounded(.down) / 100)
    }
    private var short: Double { max(0, stake + (protecting ? cover : 0) + setUp - onSolana) }
    private var affordable: Bool { short <= 0 || inWallet >= short * 1.012 + 0.05 }
    private var isBusy: Bool { if case .working = phase { true } else { false } }

    var body: some View {
        VStack(spacing: 0) {
            Text("Your trade")
                .font(.system(size: 17, weight: .semibold, design: .rounded))
                .padding(.top, 20)
                .padding(.bottom, 16)
            if case .opened(let covered) = phase { opened(covered) } else { entry }
        }
        .padding(.horizontal, 18)
        .padding(.bottom, 6)
        .foregroundStyle(.white)
        .preferredColorScheme(.dark)
        .presentationDetents([.large])
        .interactiveDismissDisabled(isBusy)
        .task {
            await perps.refresh()
            await predictions.refresh()
            await app.refreshBalances()
            if let market, leverage > market.maxLeverage { leverage = market.maxLeverage }
        }
        .task(id: CoverKey(long: long, leverage: leverage, stake: stake)) { await followCover() }
        #if DEBUG
        .onAppear {
            let arguments = ProcessInfo.processInfo.arguments
            if let index = arguments.firstIndex(of: "-updown-amount"), index + 1 < arguments.count { amount = arguments[index + 1] }
            if arguments.contains("-perp-protect") { protects = true }
            if let index = arguments.firstIndex(of: "-perp-leverage"), index + 1 < arguments.count, let asked = Double(arguments[index + 1]) { leverage = asked }
        }
        #endif
        .sheet(isPresented: $showsFunds, onDismiss: { Task { await app.refreshBalances() } }) { AddFundsSheet(model: app) }
    }

    @ViewBuilder private var entry: some View {
        HStack(spacing: 12) {
            if let market { PhoenixLogo(market: market, size: 44) }
            VStack(alignment: .leading, spacing: 3) {
                Text("\(market?.name ?? symbol) perpetual")
                    .font(.system(size: 17, weight: .semibold, design: .rounded))
                    .lineLimit(1)
                HStack(spacing: 6) {
                    Text(market?.price.map(PhoenixFormat.price) ?? "—")
                    if let change = market?.change {
                        Text(String(format: "%+.2f%%", change)).foregroundStyle(change >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
                    }
                }
                .font(.system(size: 14, weight: .medium, design: .rounded).monospacedDigit())
                .foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
        }
        HStack(spacing: 8) {
            sidePill(long: true)
            sidePill(long: false)
        }
        .padding(.top, 20)
        Spacer(minLength: 12)
        HStack(alignment: .firstTextBaseline, spacing: 2) {
            Text("$")
            Text(amount.isEmpty ? "0" : amount)
                .foregroundStyle(amount.isEmpty ? Color.white.opacity(0.32) : .white)
                .contentTransition(.numericText())
        }
        .font(.system(size: 56, weight: .bold, design: .rounded).monospacedDigit())
        .lineLimit(1)
        .minimumScaleFactor(0.5)
        .animation(.snappy(duration: 0.18), value: amount)
        HStack(spacing: 8) {
            Image(systemName: "wallet.bifold.fill")
            Text(String(format: "$%.2f", balance)).monospacedDigit()
            Button("Add money", systemImage: "plus") { showsFunds = true }
                .labelStyle(.iconOnly)
                .font(.system(size: 13, weight: .bold))
                .foregroundStyle(.white)
                .frame(width: 30, height: 30)
                .contentShape(Circle())
                .deskGlass(interactive: true, in: Circle())
                .buttonStyle(.plain)
                .padding(.leading, 2)
        }
        .font(.system(size: 15, weight: .medium, design: .rounded))
        .foregroundStyle(.secondary)
        .padding(.top, 4)
        leverageRow.padding(.top, 16)
        details.padding(.top, 12)
        Spacer(minLength: 10)
        if case .failed(let sentence) = phase {
            Label(sentence, systemImage: "exclamationmark.circle.fill")
                .font(.footnote)
                .foregroundStyle(DeskColor.fall.color)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.bottom, 10)
        }
        action
        StakeKeypad(amount: $amount, spendable: spendable) { if case .failed = phase { phase = .idle } }
            .padding(.top, 12)
            .disabled(isBusy)
    }

    private func sidePill(long side: Bool) -> some View {
        let selected = long == side
        let colour = side ? DeskColor.rise.color : DeskColor.fall.color
        return Button {
            Haptics.selection()
            withAnimation(.snappy(duration: 0.2)) { long = side }
        } label: {
            Label(side ? "Long" : "Short", systemImage: side ? "arrow.up.right" : "arrow.down.right")
                .font(.system(size: 15, weight: .semibold, design: .rounded))
                .foregroundStyle(selected ? colour : Color.white.opacity(0.45))
                .frame(maxWidth: .infinity)
                .frame(height: 34)
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .deskGlass(interactive: true, tint: selected ? colour.opacity(0.28) : nil, in: Capsule())
        .disabled(isBusy)
    }

    private var leverageRow: some View {
        HStack(spacing: 6) {
            Text("Leverage")
                .font(.system(size: 15, weight: .medium, design: .rounded))
                .foregroundStyle(.secondary)
            Spacer(minLength: 4)
            ForEach(Self.choices.filter { $0 <= (market?.maxLeverage ?? 50) }, id: \.self) { choice in
                let selected = leverage == choice
                Button {
                    Haptics.selection()
                    withAnimation(.snappy(duration: 0.18)) { leverage = choice }
                } label: {
                    Text("\(Int(choice))x")
                        .font(.system(size: 14, weight: .bold, design: .rounded).monospacedDigit())
                        .foregroundStyle(selected ? .white : Color.white.opacity(0.5))
                        .frame(width: 44, height: 30)
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .deskGlass(interactive: true, tint: selected ? tint.opacity(0.3) : nil, in: Capsule())
                .disabled(isBusy)
            }
        }
    }

    private var details: some View {
        VStack(spacing: 12) {
            detail("Position", quote.map { String(format: "$%.2f", $0.size) })
            detail("Liquidation", quote?.liquidation.map { "≈ " + PhoenixFormat.price($0) }, tint: DeskColor.fall.color)
            detail("Fees", quote.map { String(format: "$%.2f", $0.fees) })
            if (perps.account?.setUp ?? 0) > 0 && stake > 0 {
                detail("First-trade setup", String(format: "≈ $%.2f", perps.account?.setUp ?? 0))
            }
            if coverable {
                Divider().overlay(Color.white.opacity(0.08))
                coverRow
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .deskGlass(in: RoundedRectangle(cornerRadius: 22, style: .continuous))
    }

    @ViewBuilder private var coverRow: some View {
        HStack(spacing: 10) {
            Label("Cover", systemImage: "shield.lefthalf.filled").font(.system(size: 15, weight: .medium, design: .rounded))
            Spacer(minLength: 4)
            Toggle("Cover", isOn: $protects.animation(.snappy(duration: 0.2)))
                .labelsHidden()
                .tint(tint)
                .disabled(isBusy || (protection == nil && coverProblem == nil))
        }
        if protects {
            Text(coverTerms)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
                .transition(.opacity)
        }
    }

    private var coverTerms: String {
        guard let protection, let level = protection.level else { return coverProblem ?? "Checking what cover is listed…" }
        let at = PhoenixFormat.price(level)
        guard protection.worth else { return "\(symbol) is close to \(at), so cover to \(protection.endText) costs more than half of what it pays. Lower leverage is cheaper to cover." }
        guard stake > 0 else { return "Pays if \(symbol) touches \(at) by \(protection.endText), just before this trade is liquidated. Enter an amount to see the cost." }
        let paid = String(format: "$%.2f", cover), back = String(format: "$%.2f", cover * protection.pays)
        return "Costs \(paid). Pays \(back) if \(symbol) touches \(at) by \(protection.endText), just before this trade is liquidated. If it never gets there, the \(paid) is spent."
    }

    private struct CoverKey: Hashable { let long: Bool; let leverage: Double; let stake: Double }

    private func followCover() async {
        guard coverable else { return }
        try? await Task.sleep(for: .milliseconds(400))
        while !Task.isCancelled {
            do {
                let fresh = try await PhoenixAPI.cover(symbol: symbol, long: long, usd: max(stake, 10), leverage: leverage)
                withAnimation(.snappy) { protection = fresh; coverProblem = nil }
            } catch let refusal as BetsAPI.Failure where ["leverage", "unlisted", "invalid"].contains(refusal.reason ?? "") {
                withAnimation(.snappy) { protection = nil; coverProblem = refusal.sentence }
            } catch {}
            try? await Task.sleep(for: .seconds(15))
        }
    }

    private func detail(_ title: String, _ value: String?, tint: Color = .white) -> some View {
        HStack {
            Text(title)
            Spacer()
            Text(value ?? "—")
                .monospacedDigit()
                .foregroundStyle(value == nil ? Color.white.opacity(0.35) : tint)
                .contentTransition(.numericText())
        }
        .font(.system(size: 15, weight: .medium, design: .rounded))
        .animation(.snappy(duration: 0.18), value: value)
    }

    @ViewBuilder private var action: some View {
        switch phase {
        case .working(let text):
            Button {} label: { HStack(spacing: 8) { ProgressView().controlSize(.small).tint(tint); Text(text) } }
                .deskGlassAction(tint: tint, height: 48)
                .disabled(true)
        case .opened:
            EmptyView()
        case .idle, .failed:
            if market?.price == nil {
                primary("Loading the market…", disabled: true) {}
            } else if stake <= 0 {
                primary("Enter amount", disabled: true) {}
            } else if stake < perps.minimum {
                primary("The smallest trade is $\(Int(perps.minimum))", disabled: true) {}
            } else if quote == nil {
                primary("That's too small for this market", disabled: true) {}
            } else if !affordable {
                primary("Add money") { showsFunds = true }
            } else {
                HoldToConfirm(title: "Hold to \(long ? "long" : "short") \(symbol) \(Int(leverage))x · $\(amount)\(protecting ? " + cover" : "")",
                              tint: long ? DeskColor.rise : DeskColor.fall, duration: .milliseconds(600)) { open() }
            }
        }
    }

    private func primary(_ title: String, disabled: Bool = false, _ run: @escaping () -> Void) -> some View {
        Button(action: run) { Text(title) }
            .deskGlassAction(tint: tint, height: 48)
            .disabled(disabled)
    }

    private func opened(_ covered: Bool?) -> some View {
        VStack(spacing: 14) {
            Spacer()
            Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 64))
                .foregroundStyle(tint)
                .symbolEffect(.bounce, value: true)
            Text("Trade open").font(.system(size: 28, weight: .bold, design: .rounded))
            Text(String(format: "%@ %@ %dx · $%.2f position", long ? "Long" : "Short", symbol, Int(leverage), quote?.size ?? stake * leverage))
                .font(.subheadline.monospacedDigit())
                .foregroundStyle(.secondary)
            Text("Isolated on Phoenix: only this trade's \(String(format: "$%.2f", stake)) is at stake. Close it any time; the money comes back to your balance.")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            if let covered {
                Label(covered ? "Covered with this trade" : "The cover didn't go through. The trade is open without it.",
                      systemImage: covered ? "shield.lefthalf.filled" : "exclamationmark.shield")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(covered ? tint : DeskColor.fall.color)
            }
            Spacer()
            Button { dismiss() } label: { Text("Done") }
                .deskGlassAction(tint: tint, height: 48)
                .padding(.bottom, 10)
        }
    }

    private func open() {
        guard let market else { return }
        let usd = stake, side = long, lev = leverage
        let covering = protecting ? protection : nil, amount = cover
        phase = .working(app.isTradingSessionOpen ? "Working…" : "Confirm with Face ID")
        Task {
            do {
                let covered = try await perps.open(market: market, long: side, usd: usd, leverage: lev, protection: covering, cover: amount, model: app) { phase = .working($0) }
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                withAnimation(.snappy) { phase = .opened(covered) }
            } catch {
                phase = PredictionsAccount.sentence(for: error).map(Phase.failed) ?? .idle
            }
        }
    }
}
