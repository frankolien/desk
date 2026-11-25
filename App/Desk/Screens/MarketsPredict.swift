import DeskUI
import SwiftUI

/// A round of Up or Down as a card: the coin, the window, the live price against the price to
/// beat, the time left, a small live line, and the two sides to bet on straight from here.
struct UpDownRoundCard: View {
    let coin: UpDownCoin
    let window: UpDownWindow
    let onOpen: () -> Void
    let onPick: (UpDownRound, Bool) -> Void

    @State private var model = UpDownModel()

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Button(action: onOpen) { top }
                .buttonStyle(.plain)
            sides
        }
        .padding(16)
        .deskGlass(in: RoundedRectangle(cornerRadius: 24, style: .continuous))
        .task(id: window) {
            model.window = window
            model.coin = coin
            await model.run()
        }
        .onDisappear { model.feed.stop(); model.odds.stop() }
    }

    private var top: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                MarketTokenLogo(symbol: coin.symbol, size: 34)
                VStack(alignment: .leading, spacing: 1) {
                    Text("\(coin.symbol) Up or Down").font(.system(size: 16, weight: .bold, design: .rounded))
                    Text(window.label).font(.system(size: 12, weight: .medium, design: .rounded)).foregroundStyle(DeskColor.nightMuted.color)
                }
                Spacer(minLength: 6)
                if let round = model.round {
                    TimelineView(.periodic(from: .now, by: 1)) { context in
                        let left = max(0, round.endDate.timeIntervalSince(context.date))
                        HStack(spacing: 5) {
                            Circle().fill(DeskColor.fall.color).frame(width: 6, height: 6)
                            Text(UpDownScreen.clock(left)).monospacedDigit()
                        }
                        .font(.system(size: 13, weight: .bold, design: .rounded))
                        .foregroundStyle(left < 60 ? DeskColor.action.color : DeskColor.nightText.color)
                        .padding(.horizontal, 9)
                        .frame(height: 26)
                        .background(Color.white.opacity(0.07), in: Capsule())
                    }
                }
            }
            HStack(alignment: .firstTextBaseline) {
                Text(model.feed.latest.map { (model.feed.isApproximate ? "≈ " : "") + UpDownScreen.usd($0.price) } ?? "—")
                    .font(.system(size: 24, weight: .bold, design: .rounded).monospacedDigit())
                    .contentTransition(.numericText())
                Spacer(minLength: 6)
                if let beat = model.priceToBeat {
                    VStack(alignment: .trailing, spacing: 1) {
                        Text("Target").font(.system(size: 11, weight: .medium, design: .rounded)).foregroundStyle(DeskColor.nightMuted.color)
                        Text(UpDownScreen.usd(beat)).font(.system(size: 13, weight: .semibold, design: .rounded).monospacedDigit())
                    }
                }
            }
            .foregroundStyle(DeskColor.nightText.color)
            if let round = model.round {
                RoundLine(points: model.feed.points, priceToBeat: model.priceToBeat, start: round.startDate, end: round.endDate)
                    .frame(height: 70)
            } else {
                RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Color.white.opacity(0.04)).frame(height: 86)
            }
            if let beat = model.priceToBeat, let now = model.feed.latest?.price {
                let gap = now - beat
                Text(model.feed.tooClose(gap, beat: beat) ? "Too close to call"
                     : "\(UpDownScreen.usd(abs(gap), scale: beat)) \(gap >= 0 ? "above" : "below") target")
                    .font(.system(size: 13, weight: .bold, design: .rounded).monospacedDigit())
                    .foregroundStyle(model.feed.tooClose(gap, beat: beat) ? DeskColor.nightMuted.color : gap >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
            }
        }
        .contentShape(Rectangle())
    }

    @ViewBuilder private var sides: some View {
        if let round = model.round {
            HStack(spacing: 10) {
                UpDownSideButton(side: round.up, isUp: true) { _ in onPick(round, true) }
                UpDownSideButton(side: round.down, isUp: false) { _ in onPick(round, false) }
            }
        } else {
            HStack(spacing: 10) {
                ForEach(0..<2, id: \.self) { _ in
                    Capsule().fill(Color.white.opacity(0.05)).frame(height: 58)
                }
            }
        }
    }
}

/// The round's price so far, small: one line from the open to now over the round's width,
/// green while above the price to beat and red while below, with the price to beat dashed.
struct RoundLine: View {
    let points: [UpDownFeed.Point]
    let priceToBeat: Double?
    let start: Date
    let end: Date

    var body: some View {
        Canvas { context, size in
            let shown = points.filter { $0.time >= start }
            guard shown.count > 1 else { return }
            let prices = shown.map(\.price) + [priceToBeat].compactMap { $0 }
            var low = prices.min()!, high = prices.max()!
            if high - low < (high * 0.0002) { let middle = (high + low) / 2; low = middle - high * 0.0001; high = middle + high * 0.0001 }
            let pad = (high - low) * 0.15
            low -= pad; high += pad
            let span = max(1, end.timeIntervalSince(start))
            func x(_ date: Date) -> CGFloat { size.width * min(1, max(0, date.timeIntervalSince(start) / span)) }
            func y(_ price: Double) -> CGFloat { size.height * (1 - (price - low) / (high - low)) }
            let last = shown.last!
            let above = priceToBeat.map { last.price >= $0 } ?? true
            let tone = above ? DeskColor.rise.color : DeskColor.fall.color
            if let beat = priceToBeat {
                let line = y(beat)
                context.stroke(Path { $0.move(to: CGPoint(x: 0, y: line)); $0.addLine(to: CGPoint(x: size.width, y: line)) },
                               with: .color(.white.opacity(0.35)), style: StrokeStyle(lineWidth: 1, dash: [4, 4]))
            }
            var path = Path()
            for (index, point) in shown.enumerated() {
                let spot = CGPoint(x: x(point.time), y: y(point.price))
                if index == 0 { path.move(to: spot) } else { path.addLine(to: spot) }
            }
            var fill = path
            fill.addLine(to: CGPoint(x: x(last.time), y: size.height))
            fill.addLine(to: CGPoint(x: x(shown[0].time), y: size.height))
            fill.closeSubpath()
            context.fill(fill, with: .linearGradient(Gradient(colors: [tone.opacity(0.22), tone.opacity(0)]), startPoint: .zero, endPoint: CGPoint(x: 0, y: size.height)))
            context.stroke(path, with: .color(tone), style: StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
            let head = CGPoint(x: x(last.time), y: y(last.price))
            context.fill(Path(ellipseIn: CGRect(x: head.x - 4, y: head.y - 4, width: 8, height: 8)), with: .color(tone))
        }
        .accessibilityHidden(true)
    }
}

/// Live crypto rounds, one card a page, swiped sideways, with dots under them.
struct UpDownCarousel: View {
    let onOpen: (UpDownCoin) -> Void
    let onPick: (UpDownRound, Bool) -> Void
    @State private var shown: UpDownCoin? = .btc

    var body: some View {
        VStack(spacing: 10) {
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(spacing: 12) {
                    ForEach(UpDownCoin.allCases) { coin in
                        UpDownRoundCard(coin: coin, window: .five, onOpen: { onOpen(coin) }, onPick: onPick)
                            .containerRelativeFrame(.horizontal)
                            .id(coin)
                    }
                }
                .scrollTargetLayout()
            }
            .scrollTargetBehavior(.viewAligned)
            .scrollPosition(id: $shown)
            .scrollClipDisabled()
            HStack(spacing: 6) {
                ForEach(UpDownCoin.allCases) { coin in
                    Capsule()
                        .fill(shown == coin ? DeskColor.nightText.color : Color.white.opacity(0.22))
                        .frame(width: shown == coin ? 16 : 6, height: 6)
                }
            }
            .animation(.snappy(duration: 0.2), value: shown)
        }
    }
}

/// One category of the board, small: its name to filter to it, and its top few events, each
/// betable from here.
struct PredictCategorySection: View {
    let shelf: BoardShelf
    let events: [BoardEvent]
    let onFilter: () -> Void
    let onOpen: (BoardEvent) -> Void
    let onPick: (BoardEvent, BoardOption) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button(action: onFilter) {
                HStack(spacing: 4) {
                    Text(shelf.rawValue).font(.system(size: 20, weight: .bold, design: .rounded))
                    Image(systemName: "chevron.right").font(.system(size: 14, weight: .bold))
                        .foregroundStyle(DeskColor.nightMuted.color)
                    Spacer()
                }
                .foregroundStyle(DeskColor.nightText.color)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            ForEach(events.prefix(3)) { event in
                if event.isGame && event.teams.count == 2 {
                    BoardGameCard(event: event, open: { onOpen(event) }, pick: { onPick(event, $0) })
                } else {
                    BoardQuestionCard(event: event, open: { onOpen(event) }, pick: { onPick(event, $0) })
                }
            }
        }
    }
}
