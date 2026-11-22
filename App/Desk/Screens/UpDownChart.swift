import DeskUI
import SwiftUI

/// The chart for an Up or Down round. The whole width is the round, start to close, so how
/// far the line has travelled is how much time is gone. The line is the price the round is
/// settled on, with the price to beat drawn across it: green and filled above that line, red
/// below. A dot marks now. Everything eases between frames, so a new price glides to its
/// place instead of jumping, and the scale never snaps.
struct UpDownChart: View {
    let points: [UpDownFeed.Point]
    /// The part of the round from before the screen was open, drawn fainter.
    var rough: [UpDownFeed.Point] = []
    let priceToBeat: Double?
    let start: Date
    let end: Date

    @Environment(\.accessibilityReduceMotion) private var calm
    @State private var motion = Motion()

    /// What eases from frame to frame: the two ends of the scale and the price at the dot.
    final class Motion {
        var low: Double?
        var high: Double?
        var shown: Double?
        var frame: Date?
        var round: Date?
    }

    /// How much of the width shows the minutes before the round opened.
    private static let lead = 0.12
    private static let ink = Color(red: 0.016, green: 0.086, blue: 0.043)

    var body: some View {
        TimelineView(.animation) { timeline in
            Canvas(rendersAsynchronously: false) { context, size in
                draw(in: &context, size: size, at: timeline.date)
            }
        }
        .overlay {
            if points.isEmpty && rough.isEmpty { ProgressView().tint(.white) }
        }
        .accessibilityElement()
        .accessibilityLabel(spoken)
    }

    private var spoken: String {
        guard let last = points.last?.price else { return "Price chart, loading" }
        guard let priceToBeat else { return "Price chart. Now \(Self.dollars(last))" }
        let gap = last - priceToBeat
        return "Price chart. Now \(Self.dollars(last)), \(Self.dollars(abs(gap), scale: priceToBeat)) \(gap >= 0 ? "above" : "below") the price to beat"
    }

    // MARK: Drawing

    private func draw(in context: inout GraphicsContext, size: CGSize, at date: Date) {
        let duration = end.timeIntervalSince(start)
        guard duration > 0, size.width > 120, size.height > 80 else { return }
        // A new round starts from its own scale instead of gliding in from the last one's.
        if motion.round != start {
            motion.round = start
            motion.low = nil; motion.high = nil; motion.shown = nil
        }
        let elapsed = min(0.1, max(0, motion.frame.map { date.timeIntervalSince($0) } ?? 0.016))
        motion.frame = date

        let from = start.addingTimeInterval(-duration * Self.lead)
        let exact = points.filter { $0.time >= from && $0.time <= end.addingTimeInterval(1) }
        let firstHeard = exact.first?.time ?? .distantFuture
        let faint = rough.filter { $0.time >= from && $0.time < firstHeard.addingTimeInterval(-0.5) }

        // The price at the dot eases to the latest one; with nothing heard yet there is no dot.
        if let live = exact.last?.price {
            if let shown = motion.shown, !calm { motion.shown = shown + (live - shown) * (1 - exp(-elapsed / 0.14)) } else { motion.shown = live }
        } else {
            motion.shown = nil
        }

        // The scale holds the line and the price to beat with room around them, and eases as they move.
        var values = faint.map(\.price) + exact.map(\.price)
        if let priceToBeat { values.append(priceToBeat) }
        guard var low = values.min(), var high = values.max() else { return }
        let least = (priceToBeat ?? low) * 0.0005
        if high - low < least {
            let middle = (high + low) / 2
            low = middle - least / 2; high = middle + least / 2
        }
        let pad = (high - low) * 0.22
        low -= pad; high += pad
        let ease = calm ? 1 : 1 - exp(-elapsed / 0.26)
        let bottomValue = motion.low.map { $0 + (low - $0) * ease } ?? low
        let topValue = motion.high.map { $0 + (high - $0) * ease } ?? high
        motion.low = bottomValue; motion.high = topValue
        guard topValue > bottomValue else { return }

        // The scale is as wide as the widest price it has to show.
        let widest = context.resolve(label(Self.dollars(priceToBeat ?? exact.last?.price ?? low), weight: .bold))
        let axis = ceil(widest.measure(in: size).width) + 16
        let foot: CGFloat = 22, top: CGFloat = 10
        let plot = CGRect(x: 0, y: top, width: size.width - axis, height: size.height - foot - top)
        let span = end.timeIntervalSince(from)
        func x(_ time: Date) -> CGFloat { plot.width * time.timeIntervalSince(from) / span }
        func y(_ price: Double) -> CGFloat { plot.minY + plot.height * (1 - (price - bottomValue) / (topValue - bottomValue)) }

        // Grid and its numbers: a line about every 34 points, so the scale reads all the way down.
        let step = Self.niceStep(topValue - bottomValue, lines: max(4, Int((plot.height / 34).rounded())))
        // A number that would sit under one of the two tags on the scale is left out.
        let tags = [priceToBeat, motion.shown].compactMap { $0 }.map { y($0) }
        var tick = (bottomValue / step).rounded(.up) * step
        while tick < topValue {
            let line = y(tick).rounded() + 0.5
            context.stroke(Path { $0.move(to: CGPoint(x: 0, y: line)); $0.addLine(to: CGPoint(x: plot.width, y: line)) }, with: .color(.white.opacity(0.05)), lineWidth: 1)
            if !tags.contains(where: { abs($0 - line) < 15 }) {
                context.draw(label(Self.dollars(tick, whole: step >= 1), weight: .medium).foregroundStyle(.white.opacity(0.36)), at: CGPoint(x: plot.width + 8, y: line), anchor: .leading)
            }
            tick += step
        }
        context.stroke(Path { $0.move(to: CGPoint(x: plot.width + 0.5, y: 0)); $0.addLine(to: CGPoint(x: plot.width + 0.5, y: plot.maxY)) }, with: .color(.white.opacity(0.08)), lineWidth: 1)

        // Time along the bottom: the start, the close, and a minute between them where there is room.
        let baseline = size.height - foot / 2
        let startLabel = context.resolve(label(Self.clock(start), weight: .medium).foregroundStyle(.white.opacity(0.36)))
        let closeLabel = context.resolve(label(Self.clock(end), weight: .medium).foregroundStyle(.white.opacity(0.36)))
        let startRight = x(start) + 4 + startLabel.measure(in: size).width
        let closeLeft = plot.width - 4 - closeLabel.measure(in: size).width
        context.draw(startLabel, at: CGPoint(x: x(start) + 4, y: baseline), anchor: .leading)
        context.draw(closeLabel, at: CGPoint(x: plot.width - 4, y: baseline), anchor: .trailing)
        let every: TimeInterval = duration > 8 * 60 ? 300 : 60
        var minute = start.addingTimeInterval(every)
        while minute < end {
            let text = context.resolve(label(Self.clock(minute), weight: .medium).foregroundStyle(.white.opacity(0.36)))
            let half = text.measure(in: size).width / 2
            if x(minute) - half > startRight + 8, x(minute) + half < closeLeft - 8 { context.draw(text, at: CGPoint(x: x(minute), y: baseline), anchor: .center) }
            minute = minute.addingTimeInterval(every)
        }
        let opening = x(start).rounded() + 0.5
        context.stroke(Path { $0.move(to: CGPoint(x: opening, y: plot.minY)); $0.addLine(to: CGPoint(x: opening, y: plot.maxY)) }, with: .color(.white.opacity(0.12)), style: StrokeStyle(lineWidth: 1, dash: [2, 4]))

        // The final minute, set apart: the round is decided by the average price inside it.
        let finalStart = x(end.addingTimeInterval(-60))
        context.fill(Path(CGRect(x: finalStart, y: plot.minY, width: plot.width - finalStart, height: plot.height)), with: .color(.white.opacity(0.04)))
        context.stroke(Path { $0.move(to: CGPoint(x: finalStart.rounded() + 0.5, y: plot.minY)); $0.addLine(to: CGPoint(x: finalStart.rounded() + 0.5, y: plot.maxY)) }, with: .color(.white.opacity(0.14)), style: StrokeStyle(lineWidth: 1, dash: [2, 4]))
        context.draw(label("Final min", weight: .semibold).foregroundStyle(.white.opacity(0.42)), at: CGPoint(x: (finalStart + plot.width) / 2, y: plot.minY + 9), anchor: .center)

        // The line: what came before the screen was open, then what was heard, then the dot.
        let rise = DeskColor.rise.color, fall = DeskColor.fall.color
        let faintPath = faint.map { CGPoint(x: x($0.time), y: y($0.price)) }
        var heardPath = exact.map { CGPoint(x: x($0.time), y: y($0.price)) }
        var head: CGPoint?
        if let shown = motion.shown, let last = exact.last {
            // The dot keeps moving with the clock between prices; the feed runs a moment behind it.
            let now = min(end, max(last.time, min(date.addingTimeInterval(-1.2), last.time.addingTimeInterval(3))))
            let point = CGPoint(x: x(now), y: y(shown))
            // The last heard point glides with the dot, so the line never kinks behind it.
            while heardPath.count > 1, let tail = heardPath.last, tail.x >= point.x - 0.5 { heardPath.removeLast() }
            heardPath.append(point)
            head = point
        }
        let all = faintPath + heardPath
        let curve = Self.curve(through: all)
        let target = priceToBeat.map { y($0) }
        let winning = (motion.shown ?? priceToBeat ?? 0) >= (priceToBeat ?? 0)
        let tone = winning ? rise : fall

        var clipped = context
        clipped.clip(to: Path(plot.insetBy(dx: 0, dy: -4)))
        /// The part of the plot above the price to beat, and the part below it.
        func bands(from left: CGFloat, to right: CGFloat) -> [(color: Color, up: Bool, rect: CGRect)] {
            guard let target else { return [(tone, winning, CGRect(x: left, y: plot.minY - 4, width: right - left, height: plot.height + 8))] }
            return [(rise, true, CGRect(x: left, y: plot.minY - 4, width: right - left, height: max(0, target - plot.minY + 4))),
                    (fall, false, CGRect(x: left, y: target, width: right - left, height: max(0, plot.maxY + 4 - target)))]
        }
        if all.count > 1, let target, let first = all.first, let last = all.last {
            // Filled between the line and the price to beat: green where Up is winning, red where not.
            var area = curve
            area.addLine(to: CGPoint(x: last.x, y: target))
            area.addLine(to: CGPoint(x: first.x, y: target))
            area.closeSubpath()
            for band in bands(from: 0, to: plot.width) {
                var layer = clipped
                layer.clip(to: Path(band.rect))
                let shade = Gradient(colors: [band.color.opacity(band.up ? 0.26 : 0.04), band.color.opacity(band.up ? 0.04 : 0.26)])
                layer.fill(area, with: .linearGradient(shade, startPoint: CGPoint(x: 0, y: band.rect.minY), endPoint: CGPoint(x: 0, y: band.rect.maxY)))
            }
        }
        // One curve, stroked fainter up to the first price that was heard.
        let split: CGFloat = !faintPath.isEmpty && !heardPath.isEmpty ? heardPath[0].x : faintPath.isEmpty ? 0 : plot.width
        for (left, right, opacity) in [(CGFloat(0), split, 0.4), (split, plot.width, 1.0)] where all.count > 1 && right > left {
            for band in bands(from: left, to: right) {
                var layer = clipped
                layer.clip(to: Path(band.rect))
                layer.stroke(curve, with: .color(band.color.opacity(opacity)), style: StrokeStyle(lineWidth: 2.25, lineCap: .round, lineJoin: .round))
            }
        }

        // The price to beat, across the whole round.
        if let target, let priceToBeat {
            let line = target.rounded() + 0.5
            context.stroke(Path { $0.move(to: CGPoint(x: 0, y: line)); $0.addLine(to: CGPoint(x: plot.width, y: line)) }, with: .color(.white.opacity(0.5)), style: StrokeStyle(lineWidth: 1, dash: [5, 5]))
            // The label keeps to the side of the round the line isn't on.
            let onRight = (head?.x ?? 0) < plot.width * 0.55
            pill(&context, "Price to beat", at: CGPoint(x: onRight ? plot.width - 6 : 6, y: target), trailing: onRight, fill: .white.opacity(0.92), ink: .black)
            pill(&context, Self.dollars(priceToBeat), at: CGPoint(x: plot.width + 3, y: target), trailing: false, fill: .white.opacity(0.92), ink: .black)
        }

        // Inside the final minute: the average so far, which is the number the round settles on.
        let closing = exact.filter { $0.time >= end.addingTimeInterval(-60) && $0.time <= end }
        if let priceToBeat, !closing.isEmpty {
            let average = closing.map(\.price).reduce(0, +) / Double(closing.count)
            let wins = average >= priceToBeat, line = y(average).rounded() + 0.5
            context.stroke(Path { $0.move(to: CGPoint(x: finalStart, y: line)); $0.addLine(to: CGPoint(x: plot.width, y: line)) }, with: .color(wins ? rise : fall), lineWidth: 2)
            pill(&context, "avg", at: CGPoint(x: finalStart + 3, y: line + (wins ? -11 : 11)), trailing: false, fill: wins ? rise : fall, ink: Self.ink)
        }

        guard let head, let shown = motion.shown else { return }
        let settled = date >= end
        if !settled, head.x < plot.width - 2 {
            // From the dot to the close, level: where the round ends if nothing moves.
            context.stroke(Path { $0.move(to: CGPoint(x: head.x + 8, y: head.y)); $0.addLine(to: CGPoint(x: plot.width, y: head.y)) }, with: .color(tone.opacity(0.35)), style: StrokeStyle(lineWidth: 1, dash: [2, 4]))
        }
        func disc(_ radius: CGFloat) -> Path { Path(ellipseIn: CGRect(x: head.x - radius, y: head.y - radius, width: radius * 2, height: radius * 2)) }
        if !calm, !settled {
            let phase = date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.6) / 1.6
            context.fill(disc(5 + phase * 13), with: .color(tone.opacity(0.32 * (1 - phase))))
        }
        context.fill(disc(7), with: .color(tone.opacity(0.25)))
        context.fill(disc(4.5), with: .color(tone))
        context.stroke(disc(4.5), with: .color(.black.opacity(0.9)), lineWidth: 2)
        // The price at the dot, on the scale; it steps aside when it would sit on the price to beat's tag.
        var tag = head.y
        if let target, abs(tag - target) < 20 { tag = target + (tag >= target ? 20 : -20) }
        pill(&context, Self.dollars(shown, scale: priceToBeat), at: CGPoint(x: plot.width + 3, y: tag), trailing: false, fill: tone, ink: Self.ink)
    }

    private func label(_ text: String, weight: Font.Weight) -> Text {
        Text(text).font(.system(size: 11, weight: weight, design: .rounded).monospacedDigit())
    }

    private func pill(_ context: inout GraphicsContext, _ text: String, at point: CGPoint, trailing: Bool, fill: Color, ink: Color) {
        let resolved = context.resolve(label(text, weight: .bold).foregroundStyle(ink))
        let width = ceil(resolved.measure(in: CGSize(width: 400, height: 40)).width) + 10, height: CGFloat = 18
        let left = trailing ? point.x - width : point.x
        context.fill(Path(roundedRect: CGRect(x: left, y: point.y - height / 2, width: width, height: height), cornerRadius: 5), with: .color(fill))
        context.draw(resolved, at: CGPoint(x: left + 5, y: point.y), anchor: .leading)
    }

    // MARK: Geometry and words

    /// A curve through every point that never swings past one (monotone cubic): prices a second
    /// apart join as one flowing line, and no bend shows a price that wasn't there.
    static func curve(through points: [CGPoint]) -> Path {
        var path = Path()
        guard let first = points.first else { return path }
        path.move(to: first)
        guard points.count > 2 else {
            if points.count == 2 { path.addLine(to: points[1]) }
            return path
        }
        let count = points.count
        var slope: [CGFloat] = []
        for index in 0..<(count - 1) {
            slope.append((points[index + 1].y - points[index].y) / max(0.000_001, points[index + 1].x - points[index].x))
        }
        var tangent = [CGFloat](repeating: 0, count: count)
        tangent[0] = slope[0]
        tangent[count - 1] = slope[count - 2]
        for index in 1..<(count - 1) {
            tangent[index] = slope[index - 1] * slope[index] <= 0 ? 0 : (slope[index - 1] + slope[index]) / 2
        }
        for index in 0..<(count - 1) {
            guard slope[index] != 0 else { tangent[index] = 0; tangent[index + 1] = 0; continue }
            let before = tangent[index] / slope[index], after = tangent[index + 1] / slope[index]
            let reach = before * before + after * after
            if reach > 9 {
                let scale = 3 / reach.squareRoot()
                tangent[index] = scale * before * slope[index]
                tangent[index + 1] = scale * after * slope[index]
            }
        }
        for index in 0..<(count - 1) {
            let third = (points[index + 1].x - points[index].x) / 3
            path.addCurve(to: points[index + 1],
                          control1: CGPoint(x: points[index].x + third, y: points[index].y + tangent[index] * third),
                          control2: CGPoint(x: points[index + 1].x - third, y: points[index + 1].y - tangent[index + 1] * third))
        }
        return path
    }

    /// The round step (1, 2, 2.5 or 5 times a power of ten) that puts about `lines` of them across `span`.
    static func niceStep(_ span: Double, lines: Int) -> Double {
        let raw = span / Double(max(1, lines))
        guard raw > 0, raw.isFinite else { return 1 }
        let power = pow(10, floor(log10(raw))), unit = raw / power
        return (unit > 5 ? 10 : unit > 2.5 ? 5 : unit > 2 ? 2.5 : unit > 1 ? 2 : 1) * power
    }

    /// The time as the phone writes it, without AM or PM: "9:20", or "21:20" on a 24-hour clock.
    static func clock(_ date: Date) -> String {
        let text = date.formatted(date: .omitted, time: .shortened).filter { $0.isNumber || $0 == ":" || $0 == "." }
        return text.hasPrefix("0") && text.count > 4 ? String(text.dropFirst()) : text
    }

    /// Dollars at the precision the coin needs (five places under $1, four under $10, two
    /// above), or to the dollar for a scale whose steps are whole dollars.
    static func dollars(_ value: Double, scale: Double? = nil, whole: Bool = false) -> String {
        let reference = scale ?? value
        let digits = whole ? 0 : reference < 1 ? 5 : reference < 10 ? 4 : 2
        return "$" + value.formatted(.number.precision(.fractionLength(digits)))
    }
}
