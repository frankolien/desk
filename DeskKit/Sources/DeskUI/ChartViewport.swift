import CoreGraphics
import Foundation

/// The slice of a candle series on screen, in fractional candles so a pan glides instead of
/// stepping a whole candle at a time.
public struct ChartViewport: Sendable, Equatable {
    public static let fewest: Double = 12
    public static let most: Double = 320

    public private(set) var total: Int
    /// How many candle slots span the plot's width.
    public private(set) var visible: Double
    /// The slot at the right edge. Past `total` it leaves room after the newest candle.
    public private(set) var end: Double

    public init(total: Int, visible: Double = 60) {
        self.total = max(total, 0)
        self.visible = min(max(visible, Self.fewest), Self.most)
        self.end = Double(self.total) + Self.room(for: self.visible)
        clamp()
    }

    /// The breathing room after the newest candle, so it never sits against the price scale.
    static func room(for visible: Double) -> Double { max(2, (visible * 0.05).rounded()) }

    public var start: Double { end - visible }
    public var isAtLatest: Bool { end >= Double(total) + Self.room(for: visible) - 0.5 }
    /// True once the oldest loaded candle is on screen: the moment to ask for older ones.
    public var showsOldest: Bool { start <= 1 }

    /// Candles at least partly on screen.
    public var range: Range<Int> {
        let first = min(max(Int(start.rounded(.down)), 0), total)
        let last = min(max(Int(end.rounded(.up)), first), total)
        return first..<last
    }

    public func slot(width: CGFloat) -> CGFloat { width / CGFloat(visible) }

    /// The centre of a candle.
    public func x(_ index: Double, width: CGFloat) -> CGFloat {
        CGFloat(index + 0.5 - start) * slot(width: width)
    }

    /// The candle under a point, which may be before the first or after the last.
    public func index(atX x: CGFloat, width: CGFloat) -> Int {
        Int((Double(x / slot(width: width)) + start).rounded(.down))
    }

    /// A positive distance drags the chart right, bringing older candles in.
    public mutating func pan(bySlots slots: Double) {
        end -= slots
        clamp()
    }

    /// `factor` above one zooms in. `anchor` is where the fingers are, 0 at the left edge and 1
    /// at the right, and the candle under it stays under it.
    public mutating func zoom(by factor: Double, anchor: Double) {
        guard factor > 0, factor.isFinite else { return }
        let held = start + visible * anchor
        let target = min(max(visible / factor, Self.fewest), min(Self.most, max(Double(total) * 1.2, Self.fewest)))
        visible = target
        end = held + visible * (1 - anchor)
        clamp()
    }

    public mutating func jumpToLatest() {
        end = Double(total) + Self.room(for: visible)
        clamp()
    }

    /// A series that grew at its newest end keeps the view pinned there; one that grew at its
    /// oldest end keeps the same candles on screen.
    public mutating func update(total newTotal: Int, prepended: Int = 0) {
        let stuck = isAtLatest
        total = max(newTotal, 0)
        if stuck { end = Double(total) + Self.room(for: visible) } else { end += Double(prepended) }
        clamp()
    }

    private mutating func clamp() {
        visible = min(max(visible, Self.fewest), Self.most)
        let oldest = min(visible, Double(total) + Self.room(for: visible))
        let newest = Double(total) + max(Self.room(for: visible), visible * 0.4)
        end = min(max(end, oldest), max(newest, oldest))
    }
}

/// Fewer points than pixels: a line of ten thousand samples drawn into four hundred points
/// keeps each column's extremes and nothing else, so no spike is lost and nothing is drawn twice.
public enum ChartSampler {
    public struct Sample: Sendable, Equatable {
        /// Position in the source series; the x of the point.
        public let index: Int
        public let value: Double
    }

    public static func decimate(_ values: [Double], columns: Int) -> [Sample] {
        guard columns > 1, values.count > columns * 2 else {
            return values.enumerated().map { Sample(index: $0.offset, value: $0.element) }
        }
        var samples: [Sample] = []
        samples.reserveCapacity(columns * 2 + 2)
        samples.append(Sample(index: 0, value: values[0]))
        let inner = values.count - 2
        for column in 0..<columns {
            let from = 1 + inner * column / columns
            let to = 1 + inner * (column + 1) / columns
            guard to > from else { continue }
            var low = from, high = from
            for index in from..<to {
                if values[index] < values[low] { low = index }
                if values[index] > values[high] { high = index }
            }
            if low == high {
                samples.append(Sample(index: low, value: values[low]))
            } else {
                let first = min(low, high), second = max(low, high)
                samples.append(Sample(index: first, value: values[first]))
                samples.append(Sample(index: second, value: values[second]))
            }
        }
        samples.append(Sample(index: values.count - 1, value: values[values.count - 1]))
        return samples
    }

    /// A series resampled to a fixed number of evenly spaced values, so two series of different
    /// lengths can be blended point for point.
    public static func resample(_ values: [Double], count: Int) -> [Double] {
        guard count > 1, let first = values.first else { return values }
        guard values.count > 1 else { return Array(repeating: first, count: count) }
        return (0..<count).map { step in
            let position = Double(step) / Double(count - 1) * Double(values.count - 1)
            let lower = Int(position.rounded(.down))
            let upper = min(lower + 1, values.count - 1)
            let fraction = position - Double(lower)
            return values[lower] + (values[upper] - values[lower]) * fraction
        }
    }
}

/// Where a chart's time labels go: on round times, in the reader's own clock, never more than fit.
public enum TimeAxis {
    public struct Tick: Sendable, Equatable {
        public let time: Double
        public let label: String
    }

    static let steps: [Double] = [60, 300, 900, 1_800, 3_600, 7_200, 14_400, 21_600, 43_200,
                                  86_400, 172_800, 604_800, 1_209_600, 2_592_000, 7_776_000, 15_552_000, 31_536_000]

    public static func ticks(from start: Double, to end: Double, maxCount: Int, timeZone: TimeZone = .current) -> [Tick] {
        guard end > start, maxCount > 0 else { return [] }
        let span = end - start
        let step = steps.first { span / $0 <= Double(maxCount) } ?? steps[steps.count - 1]
        let offset = Double(timeZone.secondsFromGMT(for: Date(timeIntervalSince1970: end)))
        // Round in local time, so a day's tick is the reader's midnight rather than UTC's.
        var time = ((start + offset) / step).rounded(.up) * step - offset
        var ticks: [Tick] = []
        while time <= end, ticks.count <= maxCount + 1 {
            ticks.append(Tick(time: time, label: label(time, step: step, span: span, timeZone: timeZone)))
            time += step
        }
        return ticks
    }

    /// A reading under the finger: precise to the minute inside a day's bars, to the day beyond.
    public static func stamp(_ time: Double, bar: Double, timeZone: TimeZone = .current) -> String {
        formatter(bar >= 86_400 ? "d MMM yyyy" : "d MMM, HH:mm", timeZone).string(from: Date(timeIntervalSince1970: time))
    }

    static func label(_ time: Double, step: Double, span: Double, timeZone: TimeZone) -> String {
        let date = Date(timeIntervalSince1970: time)
        // Years in full: "Dec 21" reads as the twenty-first of December.
        if step >= 31_536_000 { return formatter("yyyy", timeZone).string(from: date) }
        if step >= 2_592_000 { return formatter(span > 31_536_000 ? "MMM yyyy" : "MMM", timeZone).string(from: date) }
        if step >= 86_400 { return formatter("d MMM", timeZone).string(from: date) }
        let seconds = Int(time) + timeZone.secondsFromGMT(for: date)
        // Midnight reads as its date, so a multi-day window says which day each stretch is.
        if seconds % 86_400 == 0 { return formatter("d MMM", timeZone).string(from: date) }
        return formatter("HH:mm", timeZone).string(from: date)
    }

    // Both are safe to share across threads; neither is marked Sendable.
    nonisolated(unsafe) private static let cache = NSCache<NSString, DateFormatter>()

    private static func formatter(_ format: String, _ timeZone: TimeZone) -> DateFormatter {
        let key = "\(format)|\(timeZone.identifier)" as NSString
        if let cached = cache.object(forKey: key) { return cached }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = timeZone
        formatter.dateFormat = format
        cache.setObject(formatter, forKey: key)
        return formatter
    }
}
