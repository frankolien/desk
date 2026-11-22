import DeskUI
import SwiftUI

/// One trade by someone you follow, opened from the feed: who made it, what it was, where on
/// the token's price it happened and what the price has done since, with their profile and the
/// token one tap away. It reads the same for a token on any chain; the chain is never named.
struct FollowingTradeDetailSheet: View {
    let trade: FollowingTrade
    let walletName: String
    let onViewWallet: () -> Void
    let onViewToken: () -> Void

    @Environment(\.dismiss) private var dismiss
    @StateObject private var lookup = TokenDiscoveryModel()
    @State private var token: TrendingSpotToken?
    @State private var history: [PricePoint] = []
    @State private var copied = false

    struct PricePoint: Equatable { let time: Date; let price: Double }

    private var when: Date { Date(timeIntervalSince1970: trade.time / 1_000) }
    /// A wallet without a name is its address, shortened to its two ends.
    private var shownName: String {
        walletName.count > 20 && !walletName.contains(" ") ? "\(walletName.prefix(4))…\(walletName.suffix(4))" : walletName
    }
    private var tint: Color { (trade.isBuy ? DeskColor.rise : DeskColor.fall).color }
    /// What a token cost in this trade.
    private var priceThen: Double? {
        guard let amount = trade.amount, amount > 0, trade.value > 0 else { return nil }
        return trade.value / amount
    }
    private var priceNow: Double? { token?.price ?? history.last?.price }
    /// How far the price has moved since the trade, as a fraction.
    private var since: Double? {
        guard let priceThen, let priceNow, priceThen > 0 else { return nil }
        return (priceNow - priceThen) / priceThen
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            who
            amount
            if history.count > 1 { chart }
            facts
            receipt
            actions
        }
        .padding(.horizontal, 20)
        .padding(.top, 26)
        .padding(.bottom, 10)
        .foregroundStyle(DeskColor.nightText.color)
        .fittedSheet()
        .presentationDragIndicator(.visible)
        .preferredColorScheme(.dark)
        .task { await load() }
    }

    // MARK: Parts

    private var who: some View {
        Button {
            dismiss()
            onViewWallet()
        } label: {
            HStack(spacing: 12) {
                TraderAvatar(address: trade.wallet, size: 44)
                VStack(alignment: .leading, spacing: 2) {
                    Text(shownName)
                        .font(.system(size: 17, weight: .bold, design: .rounded))
                        .lineLimit(1)
                    Text("\(when.formatted(.relative(presentation: .named))) · \(when.formatted(date: .abbreviated, time: .shortened))")
                        .font(.system(size: 12, weight: .medium, design: .rounded))
                        .foregroundStyle(DeskColor.nightMuted.color)
                        .lineLimit(1)
                }
                Spacer(minLength: 8)
                Image(systemName: "chevron.right")
                    .font(.system(size: 13, weight: .bold))
                    .foregroundStyle(DeskColor.nightMuted.color)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(DeskPressStyle())
        .accessibilityLabel("\(shownName), open profile")
    }

    private var amount: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(trade.isBuy ? "Bought" : "Sold")
                .font(.system(size: 12, weight: .heavy, design: .rounded))
                .foregroundStyle(tint)
                .padding(.horizontal, 9)
                .frame(height: 24)
                .background(tint.opacity(0.16), in: Capsule())
            Text(trade.value.formatted(.currency(code: "USD").precision(.fractionLength(2))))
                .font(.system(size: 38, weight: .heavy, design: .rounded).monospacedDigit())
                .minimumScaleFactor(0.6)
                .lineLimit(1)
            HStack(spacing: 9) {
                MarketTokenLogo(symbol: trade.symbol, size: 28, remoteURL: token?.artworkURL)
                Text(tokenLine)
                    .font(.system(size: 14, weight: .semibold, design: .rounded).monospacedDigit())
                    .foregroundStyle(DeskColor.nightText.color.opacity(0.86))
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(18)
        .background {
            // A wash of the side's colour, so a buy and a sell read apart before any word is read.
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .fill(LinearGradient(colors: [tint.opacity(0.16), tint.opacity(0.02)], startPoint: .topLeading, endPoint: .bottomTrailing))
        }
        .deskGlass(in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .accessibilityElement(children: .combine)
    }

    private var tokenLine: String {
        var line = trade.amount.map { "\(Self.compact($0)) \(trade.symbol)" } ?? trade.symbol
        if let priceThen { line += " at \(Self.price(priceThen))" }
        return line
    }

    /// The token's price around the trade, with the trade marked on it.
    private var chart: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("\(trade.symbol) price")
                    .foregroundStyle(DeskColor.nightMuted.color)
                Spacer()
                if let since {
                    Text("Since then")
                        .foregroundStyle(DeskColor.nightMuted.color)
                    Text("\(since >= 0 ? "▲" : "▼") \(abs(since).formatted(.percent.precision(.fractionLength(abs(since) >= 1 ? 0 : 2))))")
                        .foregroundStyle((since >= 0 ? DeskColor.rise : DeskColor.fall).color)
                        .monospacedDigit()
                }
            }
            .font(.system(size: 12, weight: .bold, design: .rounded))
            TradeMovementChart(points: history, marker: priceThen.map { PricePoint(time: when, price: $0) }, tint: tint, label: trade.isBuy ? "Bought here" : "Sold here")
                .frame(height: 118)
        }
        .padding(14)
        .deskGlass(in: RoundedRectangle(cornerRadius: 20, style: .continuous))
    }

    private var facts: some View {
        HStack(spacing: 8) {
            fact("Price then", priceThen.map(Self.price) ?? "—")
            fact("Price now", priceNow.map(Self.price) ?? "—")
            if let gain = trade.gain, abs(gain) >= 0.01 {
                fact(gain >= 0 ? "Their profit" : "Their loss", "\(gain >= 0 ? "+" : "−")\(abs(gain).formatted(.currency(code: "USD").precision(.fractionLength(abs(gain) >= 1_000 ? 0 : 2))))", color: (gain >= 0 ? DeskColor.rise : DeskColor.fall).color)
            } else if let cap = token?.marketCap, cap > 0 {
                fact("Market cap", "$\(Self.compact(cap))")
            }
        }
    }

    private func fact(_ title: String, _ value: String, color: Color? = nil) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title)
                .font(.system(size: 11, weight: .semibold, design: .rounded))
                .foregroundStyle(DeskColor.nightMuted.color)
            Text(value)
                .font(.system(size: 15, weight: .bold, design: .rounded).monospacedDigit())
                .foregroundStyle(color ?? DeskColor.nightText.color)
                .lineLimit(1)
                .minimumScaleFactor(0.7)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 12)
        .frame(height: 56)
        .deskGlass(in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .accessibilityElement(children: .combine)
    }

    private var receipt: some View {
        Button {
            UIPasteboard.general.string = trade.hash
            copied = true
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
        } label: {
            HStack(spacing: 7) {
                Image(systemName: "checkmark.seal.fill")
                    .foregroundStyle(DeskColor.rise.color)
                Text("Confirmed on-chain")
                Spacer()
                Text(copied ? "Copied" : "\(trade.hash.prefix(6))…\(trade.hash.suffix(5))")
                    .monospaced()
                    .foregroundStyle(copied ? DeskColor.rise.color : DeskColor.nightMuted.color)
                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(DeskColor.nightMuted.color)
            }
            .font(.system(size: 12, weight: .semibold, design: .rounded))
            .foregroundStyle(DeskColor.nightText.color.opacity(0.8))
            .frame(height: 32)
            .contentShape(Rectangle())
        }
        .buttonStyle(DeskPressStyle())
        .accessibilityLabel("Confirmed on-chain. Copy the transaction")
    }

    private var actions: some View {
        HStack(spacing: 10) {
            Button {
                dismiss()
                onViewWallet()
            } label: {
                Label("Profile", systemImage: "person.crop.circle")
                    .frame(maxWidth: .infinity).frame(height: 50)
            }
            .buttonStyle(DeskPressStyle())
            .deskGlass(interactive: true, in: Capsule())

            Button {
                dismiss()
                onViewToken()
            } label: {
                Label("Trade \(trade.symbol)", systemImage: "chart.line.uptrend.xyaxis")
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                    .frame(maxWidth: .infinity).frame(height: 50)
                    .padding(.horizontal, 10)
                    .foregroundStyle(DeskColor.onAction.color)
                    .background(DeskColor.action.color, in: Capsule())
            }
            .buttonStyle(.plain)
        }
        .font(.system(size: 14, weight: .bold, design: .rounded))
    }

    // MARK: What it reads

    private func load() async {
        async let found = lookup.find(.init(chainIndex: trade.chainIndex, contract: trade.token, symbol: trade.symbol))
        async let prices = Self.history(chainIndex: trade.chainIndex, contract: trade.token, symbol: trade.symbol, around: when)
        let (foundToken, points) = await (found, prices)
        token = foundToken
        withAnimation(.snappy) { history = points }
    }

    /// The candle size that puts the trade inside the chart with room after it.
    nonisolated static func period(for trade: Date, now: Date = .now) -> String {
        switch now.timeIntervalSince(trade) {
        case ..<(5 * 3_600): "5m"
        case ..<(18 * 3_600): "15m"
        case ..<(3 * 86_400): "1H"
        case ..<(12 * 86_400): "4H"
        default: "1D"
        }
    }

    /// The token's recent closes from Desk's market snapshot, oldest first; empty if it can't be read.
    nonisolated static func history(chainIndex: String, contract: String, symbol: String, around trade: Date) async -> [PricePoint] {
        var components = URLComponents(string: "https://web-lovat-nine-49.vercel.app/api/market-snapshot")!
        components.queryItems = [
            .init(name: "symbol", value: symbol), .init(name: "chainIndex", value: chainIndex),
            .init(name: "address", value: contract), .init(name: "period", value: period(for: trade)),
        ]
        guard let url = components.url, let (data, _) = try? await URLSession.shared.data(from: url),
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let rows = root["candles"] as? [[String]] else { return [] }
        let points = rows.compactMap { row -> PricePoint? in
            guard row.count > 4, let stamp = Double(row[0]), let close = Double(row[4]), close > 0 else { return nil }
            return PricePoint(time: Date(timeIntervalSince1970: stamp / 1_000), price: close)
        }
        return points.sorted { $0.time < $1.time }
    }

    static func price(_ value: Double) -> String {
        if value >= 1_000 { return "$" + value.formatted(.number.precision(.fractionLength(2))) }
        if value >= 1 { return "$" + value.formatted(.number.precision(.fractionLength(2...4))) }
        return "$" + value.formatted(.number.precision(.significantDigits(4)))
    }

    static func compact(_ value: Double) -> String {
        let magnitude = abs(value)
        if magnitude >= 1e9 { return String(format: "%.2fB", magnitude / 1e9) }
        if magnitude >= 1e6 { return String(format: "%.2fM", magnitude / 1e6) }
        if magnitude >= 1e3 { return String(format: "%.1fK", magnitude / 1e3) }
        return magnitude.formatted(.number.precision(.fractionLength(0...2)))
    }
}

/// A token's price as a line, with one trade marked where it happened.
private struct TradeMovementChart: View {
    let points: [FollowingTradeDetailSheet.PricePoint]
    let marker: FollowingTradeDetailSheet.PricePoint?
    let tint: Color
    let label: String

    var body: some View {
        Canvas { context, size in
            guard let first = points.first, let last = points.last, last.time > first.time else { return }
            var low = points.map(\.price).min() ?? 0, high = points.map(\.price).max() ?? 1
            if let marker { low = min(low, marker.price); high = max(high, marker.price) }
            let pad = max((high - low) * 0.18, high * 0.000_5)
            low -= pad; high += pad
            let span = last.time.timeIntervalSince(first.time)
            func x(_ time: Date) -> CGFloat { size.width * min(1, max(0, time.timeIntervalSince(first.time) / span)) }
            func y(_ price: Double) -> CGFloat { size.height * (1 - (price - low) / (high - low)) }

            let line = UpDownChart.curve(through: points.map { CGPoint(x: x($0.time), y: y($0.price)) })
            var area = line
            area.addLine(to: CGPoint(x: size.width, y: size.height))
            area.addLine(to: CGPoint(x: 0, y: size.height))
            area.closeSubpath()
            context.fill(area, with: .linearGradient(Gradient(colors: [.white.opacity(0.10), .white.opacity(0)]), startPoint: .zero, endPoint: CGPoint(x: 0, y: size.height)))
            context.stroke(line, with: .color(.white.opacity(0.75)), style: StrokeStyle(lineWidth: 1.75, lineCap: .round, lineJoin: .round))

            // Where the price is now.
            let end = CGPoint(x: x(last.time), y: y(last.price))
            context.fill(Path(ellipseIn: CGRect(x: end.x - 3, y: end.y - 3, width: 6, height: 6)), with: .color(.white))

            guard let marker else { return }
            let at = CGPoint(x: x(marker.time), y: y(marker.price))
            // A line down from the trade to the time it happened, the dot, and what it was.
            context.stroke(Path { $0.move(to: at); $0.addLine(to: CGPoint(x: at.x, y: size.height)) }, with: .color(tint.opacity(0.45)), style: StrokeStyle(lineWidth: 1, dash: [2, 3]))
            context.fill(Path(ellipseIn: CGRect(x: at.x - 9, y: at.y - 9, width: 18, height: 18)), with: .color(tint.opacity(0.28)))
            context.fill(Path(ellipseIn: CGRect(x: at.x - 5, y: at.y - 5, width: 10, height: 10)), with: .color(tint))
            context.stroke(Path(ellipseIn: CGRect(x: at.x - 5, y: at.y - 5, width: 10, height: 10)), with: .color(.black.opacity(0.85)), lineWidth: 2)
            let text = context.resolve(Text(label).font(.system(size: 11, weight: .bold, design: .rounded)).foregroundStyle(.black))
            let textSize = text.measure(in: size)
            let width = textSize.width + 12, height: CGFloat = 20
            let left = min(max(4, at.x - width / 2), size.width - width - 4)
            let top = at.y > height + 18 ? at.y - height - 12 : at.y + 12
            context.fill(Path(roundedRect: CGRect(x: left, y: top, width: width, height: height), cornerRadius: 6), with: .color(tint))
            context.draw(text, at: CGPoint(x: left + 6, y: top + height / 2), anchor: .leading)
        }
        .accessibilityLabel("\(label), on the price chart")
    }
}
