import Charts
import DeskUI
import SwiftUI

/// One position of a trader's, as its own page: the price with a dot wherever they bought and
/// sold, what the position made, every fill in order, and a way to trade the same thing.
struct TraderPositionScreen: View {
    let address: String
    let traderName: String
    let row: TraderPositionRow
    let model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var detail: TraderPositionDetail?
    @State private var failed = false
    @State private var range = "trade"
    @State private var selected: TraderPositionDetail.Mark?
    @State private var showsToken = false

    private static let ranges = [("trade", "Trade"), ("1D", "1D"), ("1W", "1W"), ("1M", "1M"), ("3M", "3M"), ("1Y", "1Y")]
    private var position: TraderPositionRow { detail?.position ?? row }

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            VStack(spacing: 0) {
                bar
                ScrollView(showsIndicators: false) {
                    VStack(alignment: .leading, spacing: 0) {
                        header.padding(.top, 14)
                        chart.padding(.top, 14)
                        rangePicker.padding(.top, 10)
                        summary.padding(.top, 16)
                        timeline.padding(.top, 8)
                    }
                    .padding(.horizontal, 20)
                    .padding(.bottom, 24)
                }
            }
        }
        .safeAreaInset(edge: .bottom) { tradeBar }
        .navigationBarBackButtonHidden(true)
        .toolbar(.hidden, for: .navigationBar)
        .navigationDestination(isPresented: $showsToken) {
            if let chainIndex = row.chainIndex {
                SpotTokenPage(target: .init(chainIndex: chainIndex, contract: row.asset, symbol: row.symbol), model: model)
            }
        }
        .task(id: range) { await load() }
    }

    private func load() async {
        for attempt in 0..<2 {
            if let fresh = try? await BoardAPI.traderPosition(address: address, row: row, range: range) {
                withAnimation(.snappy(duration: 0.2)) { detail = fresh; failed = false; selected = nil }
                #if DEBUG
                if ProcessInfo.processInfo.arguments.contains("-position-mark"), let mark = fresh.marks.first { selected = mark }
                #endif
                return
            }
            if Task.isCancelled { return }
            try? await Task.sleep(for: .seconds(1.5 * Double(attempt + 1)))
        }
        failed = detail == nil
    }

    private var bar: some View {
        HStack {
            Button { dismiss() } label: { Image(systemName: "chevron.left").frame(width: 44, height: 44) }
                .deskGlass(interactive: true, in: Circle())
                .accessibilityLabel("Back")
            Spacer()
            HStack(spacing: 8) {
                TraderAvatar(address: address, size: 22)
                Text(traderName).font(.system(size: 15, weight: .semibold, design: .rounded)).lineLimit(1)
            }
            Spacer()
            Color.clear.frame(width: 44, height: 44)
        }
        .font(.system(size: 17, weight: .bold))
        .foregroundStyle(.white)
        .padding(.horizontal, 20)
        .padding(.top, 8)
    }

    private var header: some View {
        HStack(spacing: 12) {
            TraderPositionLogo(symbol: position.symbol, seed: position.asset, url: position.logoURL, size: 42)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 7) {
                    Text(position.symbol).font(.system(size: 19, weight: .bold, design: .rounded)).lineLimit(1)
                    if let badge = position.badge {
                        Text(badge.uppercased())
                            .font(.system(size: 10, weight: .heavy, design: .rounded))
                            .foregroundStyle(position.side == "short" ? DeskColor.fall.color : DeskColor.rise.color)
                            .padding(.horizontal, 7).frame(height: 20)
                            .background(Color.white.opacity(0.08), in: Capsule())
                    }
                }
                Text(position.isPerp ? "Perp on \(position.venue)" : position.venue)
                    .font(.system(size: 13, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
            }
            Spacer(minLength: 8)
            if let price = detail?.price {
                VStack(alignment: .trailing, spacing: 3) {
                    Text(TraderText.price(price)).font(.system(size: 17, weight: .bold, design: .rounded).monospacedDigit())
                    Text("Price").font(.system(size: 12, weight: .medium, design: .rounded)).foregroundStyle(DeskColor.nightMuted.color)
                }
            }
        }
        .foregroundStyle(DeskColor.nightText.color)
    }

    // MARK: the chart

    private struct Point: Identifiable { let time: Date; let price: Double; var id: Date { time } }
    private var points: [Point] {
        (detail?.line ?? []).compactMap { pair in pair.count == 2 ? Point(time: Date(timeIntervalSince1970: pair[0] / 1000), price: pair[1]) : nil }
    }

    /// The price on the line at the candle a dot belongs to.
    private func price(at ms: Double, in points: [Point]) -> Double? {
        let time = Date(timeIntervalSince1970: ms / 1000)
        return points.min { abs($0.time.timeIntervalSince(time)) < abs($1.time.timeIntervalSince(time)) }?.price
    }

    @ViewBuilder private var chart: some View {
        let points = points
        if detail == nil {
            RoundedRectangle(cornerRadius: 16, style: .continuous).fill(Color.white.opacity(0.05)).frame(height: 230)
                .overlay { if failed { Text("This position couldn't be read right now.").font(.system(size: 13, weight: .medium, design: .rounded)).foregroundStyle(DeskColor.nightMuted.color) } else { ProgressView() } }
        } else if points.count < 2 {
            RoundedRectangle(cornerRadius: 16, style: .continuous).fill(Color.white.opacity(0.05)).frame(height: 120)
                .overlay { Text("No price history for \(position.symbol) over this stretch.").font(.system(size: 13, weight: .medium, design: .rounded)).foregroundStyle(DeskColor.nightMuted.color) }
        } else {
            let marks = detail?.marks ?? []
            let low = points.map(\.price).min() ?? 0, high = points.map(\.price).max() ?? 1
            let pad = max((high - low) * 0.12, high * 0.002)
            VStack(alignment: .leading, spacing: 8) {
                Chart {
                    ForEach(points) { point in
                        LineMark(x: .value("Time", point.time), y: .value("Price", point.price))
                            .interpolationMethod(.monotone)
                            .foregroundStyle(DeskColor.nightText.color.opacity(0.9))
                            .lineStyle(StrokeStyle(lineWidth: 1.8, lineCap: .round, lineJoin: .round))
                    }
                    if let selected {
                        RuleMark(x: .value("Time", Date(timeIntervalSince1970: selected.at / 1000)))
                            .foregroundStyle(Color.white.opacity(0.25))
                            .lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 3]))
                    }
                    ForEach(marks) { mark in
                        if let y = price(at: mark.at, in: points) {
                            let x = Date(timeIntervalSince1970: mark.at / 1000)
                            PointMark(x: .value("Time", x), y: .value("Price", y))
                                .symbolSize(selected == mark ? 260 : 150)
                                .foregroundStyle(Color.black)
                            PointMark(x: .value("Time", x), y: .value("Price", y))
                                .symbolSize(selected == mark ? 150 : 80)
                                .foregroundStyle((mark.isBuy ? DeskColor.rise : DeskColor.fall).color)
                        }
                    }
                }
                .chartYScale(domain: (low - pad)...(high + pad))
                .chartXAxis {
                    AxisMarks(values: .automatic(desiredCount: 4)) { _ in
                        AxisValueLabel().font(.system(size: 10, weight: .medium, design: .rounded)).foregroundStyle(DeskColor.nightMuted.color)
                    }
                }
                .chartYAxis {
                    AxisMarks(position: .trailing, values: .automatic(desiredCount: 4)) { _ in
                        AxisGridLine().foregroundStyle(Color.white.opacity(0.06))
                        AxisValueLabel().font(.system(size: 10, weight: .medium, design: .rounded).monospacedDigit()).foregroundStyle(DeskColor.nightMuted.color)
                    }
                }
                .chartOverlay { proxy in
                    GeometryReader { geometry in
                        Rectangle().fill(.clear).contentShape(Rectangle())
                            .onTapGesture { location in
                                guard let frame = proxy.plotFrame.map({ geometry[$0] }) else { return }
                                let nearest = marks.compactMap { mark -> (TraderPositionDetail.Mark, CGFloat)? in
                                    guard let x = proxy.position(forX: Date(timeIntervalSince1970: mark.at / 1000)) else { return nil }
                                    return (mark, abs(x + frame.minX - location.x))
                                }.min { $0.1 < $1.1 }
                                UISelectionFeedbackGenerator().selectionChanged()
                                withAnimation(.snappy(duration: 0.18)) { selected = nearest.flatMap { $0.1 <= 28 ? $0.0 : nil } }
                            }
                    }
                }
                .frame(height: 230)
                .accessibilityLabel("\(position.symbol) price with \(traderName)’s buys and sells marked")

                markLine(marks)
            }
        }
    }

    /// The fill a tapped dot stands for; before any is tapped, what the dots are.
    @ViewBuilder private func markLine(_ marks: [TraderPositionDetail.Mark]) -> some View {
        if let selected {
            HStack(spacing: 8) {
                Circle().fill((selected.isBuy ? DeskColor.rise : DeskColor.fall).color).frame(width: 9, height: 9)
                Text("\(selected.label) \(DisplayCurrency.shared.format(selected.usd))" + (selected.count > 1 ? " in \(selected.count) fills" : ""))
                    .font(.system(size: 13, weight: .semibold, design: .rounded).monospacedDigit())
                    .foregroundStyle(DeskColor.nightText.color)
                Spacer(minLength: 6)
                Text(TraderText.moment(selected.at))
                    .font(.system(size: 12, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
            }
            .padding(.horizontal, 12).frame(height: 36)
            .background(Color.white.opacity(0.07), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        } else if !marks.isEmpty {
            HStack(spacing: 14) {
                legend(position.isPerp ? "Buys" : "Bought", DeskColor.rise.color)
                legend(position.isPerp ? "Sells" : "Sold", DeskColor.fall.color)
                Spacer()
                Text("Tap a dot").font(.system(size: 12, weight: .medium, design: .rounded)).foregroundStyle(DeskColor.nightMuted.color.opacity(0.8))
            }
            .frame(height: 36)
        } else if range != "trade" {
            Text("None of their fills fall in this stretch.")
                .font(.system(size: 12, weight: .medium, design: .rounded)).foregroundStyle(DeskColor.nightMuted.color)
                .frame(height: 36)
        }
    }

    private func legend(_ text: String, _ colour: Color) -> some View {
        HStack(spacing: 6) {
            Circle().fill(colour).frame(width: 8, height: 8)
            Text(text).font(.system(size: 12, weight: .medium, design: .rounded)).foregroundStyle(DeskColor.nightMuted.color)
        }
    }

    private var rangePicker: some View {
        HStack(spacing: 6) {
            ForEach(Self.ranges, id: \.0) { item in
                Button {
                    UISelectionFeedbackGenerator().selectionChanged()
                    range = item.0
                } label: {
                    Text(item.1)
                        .font(.system(size: 12, weight: .bold, design: .rounded))
                        .foregroundStyle(range == item.0 ? DeskColor.night.color : DeskColor.nightMuted.color)
                        .frame(maxWidth: .infinity).frame(height: 30)
                        .background(range == item.0 ? DeskColor.nightText.color : Color.white.opacity(0.06), in: Capsule())
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
            }
        }
    }

    // MARK: what it made, and every fill

    private var summary: some View {
        VStack(spacing: 10) {
            HStack(alignment: .firstTextBaseline) {
                VStack(alignment: .leading, spacing: 3) {
                    if position.isOpen, let value = position.value {
                        Text(DisplayCurrency.shared.format(value)).font(.system(size: 19, weight: .bold, design: .rounded).monospacedDigit())
                        Text("Position").font(.system(size: 12, weight: .medium, design: .rounded)).foregroundStyle(DeskColor.nightMuted.color)
                    } else {
                        Text(position.isOpen ? "Open position" : "Closed position").font(.system(size: 16, weight: .semibold, design: .rounded))
                    }
                }
                Spacer(minLength: 8)
                VStack(alignment: .trailing, spacing: 3) {
                    Text(position.pnl.map { DisplayCurrency.shared.format($0, signed: true) } ?? "—")
                        .font(.system(size: 19, weight: .bold, design: .rounded).monospacedDigit())
                        .foregroundStyle(TraderText.tint(position.pnl))
                        .lineLimit(1).minimumScaleFactor(0.7)
                    if let percent = TraderText.percent(position.pct) {
                        Text(percent).font(.system(size: 12, weight: .semibold, design: .rounded).monospacedDigit()).foregroundStyle(TraderText.tint(position.pct))
                    }
                }
            }
            let facts = facts
            if !facts.isEmpty {
                Divider().overlay(Color.white.opacity(0.08))
                HStack(spacing: 0) {
                    ForEach(facts, id: \.0) { fact in
                        VStack(spacing: 3) {
                            Text(fact.1).font(.system(size: 14, weight: .semibold, design: .rounded).monospacedDigit()).lineLimit(1).minimumScaleFactor(0.7)
                            Text(fact.0).font(.system(size: 11, weight: .medium, design: .rounded)).foregroundStyle(DeskColor.nightMuted.color)
                        }
                        .frame(maxWidth: .infinity)
                    }
                }
            }
        }
        .foregroundStyle(DeskColor.nightText.color)
        .padding(16)
        .deskGlass(in: RoundedRectangle(cornerRadius: 20, style: .continuous))
    }

    private var facts: [(String, String)] {
        var out: [(String, String)] = []
        if position.isPerp {
            if let size = position.value, !position.isOpen { out.append(("Largest size", TraderFormat.compact(size))) }
        } else {
            if let bought = position.bought, bought > 0 { out.append(("Bought", TraderFormat.compact(bought))) }
            if let sold = position.sold, sold > 0 { out.append(("Sold", TraderFormat.compact(sold))) }
        }
        if let opened = position.openedAt {
            let end = position.closedAt ?? Date.now.timeIntervalSince1970 * 1000
            out.append((position.isOpen ? "Held so far" : "Held", TraderText.hold(end - opened)))
        }
        return out
    }

    @ViewBuilder private var timeline: some View {
        if let detail {
            let fills = Array(detail.fills.enumerated())
            let days = fills.reduce(into: [String]()) { days, fill in
                let day = TraderText.day(fill.element.at)
                if days.last != day { days.append(day) }
            }
            if fills.isEmpty {
                Text("Their fills in this position are no longer on record.")
                    .font(.system(size: 13, weight: .medium, design: .rounded)).foregroundStyle(DeskColor.nightMuted.color)
                    .padding(.top, 14)
            }
            ForEach(days, id: \.self) { day in
                Text(day)
                    .font(.system(size: 13, weight: .bold, design: .rounded))
                    .foregroundStyle(DeskColor.nightText.color)
                    .padding(.top, 18).padding(.bottom, 4)
                ForEach(fills.filter { TraderText.day($0.element.at) == day }, id: \.offset) { _, fill in
                    HStack(spacing: 12) {
                        TraderAvatar(address: address, size: 30)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(fill.label).font(.system(size: 15, weight: .semibold, design: .rounded)).foregroundStyle(DeskColor.nightText.color)
                            Text(Date(timeIntervalSince1970: fill.at / 1000).formatted(date: .omitted, time: .shortened)
                                 + (fill.price.map { " · at \(TraderText.price($0))" } ?? ""))
                                .font(.system(size: 12, weight: .medium, design: .rounded).monospacedDigit())
                                .foregroundStyle(DeskColor.nightMuted.color)
                        }
                        Spacer(minLength: 8)
                        Text(DisplayCurrency.shared.format(fill.usd))
                            .font(.system(size: 15, weight: .semibold, design: .rounded).monospacedDigit())
                            .foregroundStyle((fill.side == "buy" ? DeskColor.rise : DeskColor.fall).color)
                    }
                    .frame(height: 52)
                    .overlay(alignment: .bottom) { Rectangle().fill(Color.white.opacity(0.07)).frame(height: 0.5).padding(.leading, 42) }
                }
            }
            if let total = detail.position.fills, total > fills.count, !fills.isEmpty {
                Text("The latest \(fills.count) of \(total) fills.")
                    .font(.system(size: 12, weight: .medium, design: .rounded)).foregroundStyle(DeskColor.nightMuted.color.opacity(0.8))
                    .padding(.top, 12)
            }
        }
    }

    // MARK: trading the same thing

    /// Perpl's open markets by symbol, as the market list last saved them.
    private var listedPerps: Set<String> {
        Set(((UserDefaults.standard.dictionary(forKey: "desk.marketSymbols") as? [String: String]) ?? [:]).values.map { $0.uppercased() })
    }

    @ViewBuilder private var tradeBar: some View {
        Group {
            if row.isPerp {
                if listedPerps.contains(row.symbol.uppercased()) {
                    Button("Trade \(row.symbol) on Desk") {
                        MarketOpenRequest.shared.open(row.symbol)
                    }
                    .deskGlassAction()
                } else {
                    cannot("Desk doesn't list \(row.symbol) perps yet.")
                }
            } else if row.chainIndex != nil {
                Button("Trade \(row.symbol)") { showsToken = true }.deskGlassAction()
            } else {
                cannot("Desk can't trade tokens on \(row.venue) yet.")
            }
        }
        .padding(.horizontal, 20)
        .padding(.top, 8)
        .padding(.bottom, 6)
    }

    private func cannot(_ text: String) -> some View {
        Text(text)
            .font(.system(size: 13, weight: .medium, design: .rounded))
            .foregroundStyle(DeskColor.nightMuted.color)
            .frame(maxWidth: .infinity).frame(height: 44)
            .deskGlass(in: Capsule())
    }
}
