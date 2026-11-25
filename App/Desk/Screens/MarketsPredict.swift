import DeskUI
import SwiftUI

/// A round of Up or Down as a card: the coin, the window, the live price against the price to
/// beat, the time left, a small live line, and the two sides to bet on straight from here.
struct UpDownRoundCard: View {
    let coin: UpDownCoin
    let window: UpDownWindow
    let onOpen: () -> Void
    let onPick: (UpDownRound, Bool) -> Void
    /// Owned by the carousel, so a card that scrolls off keeps its round, its line and its
    /// prices, and swiping back finds it live instead of loading again.
    let model: UpDownModel

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Button(action: onOpen) { top }
                .buttonStyle(.plain)
            sides
        }
        .padding(16)
        .deskGlass(in: RoundedRectangle(cornerRadius: 24, style: .continuous))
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
                    .frame(height: 78)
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

/// The round's price so far, small, drawn like the full Up or Down chart without its labels:
/// one smooth curve (the same monotone cubic) over the round's width, green above the price to
/// beat and red below it, the price to beat dashed, and a pulsing dot at now. The scale and the
/// dot ease between frames, so a new price glides in instead of jumping.
struct RoundLine: View {
    let points: [UpDownFeed.Point]
    let priceToBeat: Double?
    let start: Date
    let end: Date

    @Environment(\.accessibilityReduceMotion) private var calm
    @State private var motion = UpDownChart.Motion()

    var body: some View {
        TimelineView(.animation) { timeline in
            Canvas(rendersAsynchronously: false) { context, size in draw(in: &context, size: size, at: timeline.date) }
        }
        .accessibilityHidden(true)
    }

    private func draw(in context: inout GraphicsContext, size: CGSize, at date: Date) {
        let span = end.timeIntervalSince(start)
        guard span > 0, size.width > 40, size.height > 20 else { return }
        if motion.round != start { motion.round = start; motion.low = nil; motion.high = nil; motion.shown = nil }
        let elapsed = min(0.1, max(0, motion.frame.map { date.timeIntervalSince($0) } ?? 0.016))
        motion.frame = date
        let heard = points.filter { $0.time >= start.addingTimeInterval(-1) && $0.time <= end.addingTimeInterval(1) }
        guard let live = heard.last?.price else { return }
        if let shown = motion.shown, !calm { motion.shown = shown + (live - shown) * (1 - exp(-elapsed / 0.14)) } else { motion.shown = live }

        var values = heard.map(\.price)
        if let priceToBeat { values.append(priceToBeat) }
        guard var low = values.min(), var high = values.max() else { return }
        let least = (priceToBeat ?? low) * 0.0004
        if high - low < least { let middle = (high + low) / 2; low = middle - least / 2; high = middle + least / 2 }
        let pad = (high - low) * 0.18
        low -= pad; high += pad
        let ease = calm ? 1 : 1 - exp(-elapsed / 0.26)
        let bottom = motion.low.map { $0 + (low - $0) * ease } ?? low
        let top = motion.high.map { $0 + (high - $0) * ease } ?? high
        motion.low = bottom; motion.high = top
        guard top > bottom else { return }

        let inset: CGFloat = 8
        let plot = CGRect(x: 0, y: inset, width: size.width - inset, height: size.height - inset * 2)
        func x(_ time: Date) -> CGFloat { plot.width * min(1, max(0, time.timeIntervalSince(start) / span)) }
        func y(_ price: Double) -> CGFloat { plot.minY + plot.height * (1 - (price - bottom) / (top - bottom)) }

        var line = heard.map { CGPoint(x: x($0.time), y: y($0.price)) }
        let shown = motion.shown ?? live
        let now = min(end, max(heard.last!.time, min(date.addingTimeInterval(-1.2), heard.last!.time.addingTimeInterval(3))))
        let head = CGPoint(x: x(now), y: y(shown))
        while line.count > 1, let tail = line.last, tail.x >= head.x - 0.5 { line.removeLast() }
        line.append(head)
        let curve = UpDownChart.curve(through: line)
        let rise = DeskColor.rise.color, fall = DeskColor.fall.color
        let target = priceToBeat.map { y($0) }
        let winning = priceToBeat.map { shown >= $0 } ?? true
        let tone = winning ? rise : fall

        func bands() -> [(Color, Bool, CGRect)] {
            guard let target else { return [(tone, winning, CGRect(x: 0, y: 0, width: size.width, height: size.height))] }
            return [(rise, true, CGRect(x: 0, y: 0, width: size.width, height: max(0, target))),
                    (fall, false, CGRect(x: 0, y: target, width: size.width, height: max(0, size.height - target)))]
        }
        if line.count > 1, let target, let first = line.first, let last = line.last {
            var area = curve
            area.addLine(to: CGPoint(x: last.x, y: target))
            area.addLine(to: CGPoint(x: first.x, y: target))
            area.closeSubpath()
            for (color, up, rect) in bands() {
                var layer = context
                layer.clip(to: Path(rect))
                layer.fill(area, with: .linearGradient(Gradient(colors: [color.opacity(up ? 0.24 : 0.03), color.opacity(up ? 0.03 : 0.24)]),
                                                       startPoint: CGPoint(x: 0, y: rect.minY), endPoint: CGPoint(x: 0, y: rect.maxY)))
            }
        }
        if let target {
            let level = target.rounded() + 0.5
            context.stroke(Path { $0.move(to: CGPoint(x: 0, y: level)); $0.addLine(to: CGPoint(x: size.width, y: level)) },
                           with: .color(.white.opacity(0.4)), style: StrokeStyle(lineWidth: 1, dash: [4, 4]))
        }
        if line.count > 1 {
            for (color, _, rect) in bands() {
                var layer = context
                layer.clip(to: Path(rect))
                layer.stroke(curve, with: .color(color), style: StrokeStyle(lineWidth: 2.25, lineCap: .round, lineJoin: .round))
            }
        }
        func disc(_ radius: CGFloat) -> Path { Path(ellipseIn: CGRect(x: head.x - radius, y: head.y - radius, width: radius * 2, height: radius * 2)) }
        if !calm, date < end {
            let phase = date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.6) / 1.6
            context.fill(disc(4 + phase * 10), with: .color(tone.opacity(0.32 * (1 - phase))))
        }
        context.fill(disc(4), with: .color(tone))
        context.stroke(disc(4), with: .color(.black.opacity(0.9)), lineWidth: 1.5)
    }
}

/// Live crypto rounds, one card a page, swiped sideways, with dots under them. All four rounds
/// are read and followed from the moment the carousel shows, and keep running while it does,
/// so a swipe lands on a live card, never a loading one. Each model polls every few seconds and
/// picks up the next round as soon as the current one ends, so a rollover doesn't blank a card.
struct UpDownCarousel: View {
    let onOpen: (UpDownCoin) -> Void
    let onPick: (UpDownRound, Bool) -> Void
    @State private var shown: UpDownCoin? = .btc
    /// Made once, when the carousel first runs: a model set to a coin opens its feed at once, and
    /// a @State default is built again (and thrown away) every time the view is.
    @State private var rounds = CarouselRounds()
    private var models: [UpDownCoin: UpDownModel] { rounds.models }

    var body: some View {
        VStack(spacing: 10) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 12) {
                    ForEach(UpDownCoin.allCases) { coin in
                        Group {
                            if let model = models[coin] {
                                UpDownRoundCard(coin: coin, window: .five, onOpen: { onOpen(coin) }, onPick: onPick, model: model)
                            } else {
                                RoundedRectangle(cornerRadius: 24, style: .continuous).fill(Color.white.opacity(0.05)).frame(height: 300)
                            }
                        }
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
        .task {
            rounds.make()
            await rounds.runAll()
        }
        #if DEBUG
        .task {
            // Swipes to the second round after a while, to show it is live when it arrives.
            guard ProcessInfo.processInfo.arguments.contains("-markets-swipe") else { return }
            try? await Task.sleep(for: .seconds(12))
            withAnimation(.snappy) { shown = .eth }
        }
        #endif
        .onDisappear { for model in models.values { model.feed.stop(); model.odds.stop() } }
    }
}

@MainActor @Observable
final class CarouselRounds {
    private(set) var models: [UpDownCoin: UpDownModel] = [:]

    /// Every round followed at once, for as long as the carousel shows; stopped together.
    func runAll() async {
        let tasks = models.values.map { model in
            Task { @MainActor in
                if model.window != .five { model.window = .five }
                await model.run()
            }
        }
        await withTaskCancellationHandler {
            for task in tasks { await task.value }
        } onCancel: {
            for task in tasks { task.cancel() }
        }
    }

    func make() {
        guard models.isEmpty else { return }
        models = Dictionary(uniqueKeysWithValues: UpDownCoin.allCases.map { coin in
            let model = UpDownModel()
            model.coin = coin
            return (coin, model)
        })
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
