import DeskUI
import SwiftUI
import UIKit
import UIKit.UIGestureRecognizerSubclass

/// The two ways Desk draws a price: one clean line, or candles with a scale.
enum ChartMode: String, CaseIterable, Identifiable {
    case line, candles

    static let storageKey = "desk.chart.mode"
    var id: String { rawValue }
}

/// What the finger is reading on a chart. A page's header watches this, so the price and change
/// above the chart follow a scrub while nothing else on the page redraws.
@MainActor @Observable
final class ChartReadout {
    struct Reading: Equatable {
        let price: Double
        let time: Double?
        /// Percent from the range's opening price on a line, from the candle's own open on candles.
        let change: Double?
        let candle: ChartCandle
        /// Seconds one bar covers, which decides whether the time reads to the minute or the day.
        let bar: Double
    }

    var reading: Reading?
}

/// Desk's price chart. One view, two modes, everywhere a token or a market has a chart.
///
/// It draws whatever candles it is handed and keeps the last ones on screen while the next range
/// loads, so changing range morphs the line instead of blanking it.
struct PriceChart: View {
    let candles: [ChartCandle]
    var mode: ChartMode = .candles
    /// How many of the newest candles the line covers; nil covers them all. Candles pan through
    /// everything loaded either way.
    var span: Int? = nil
    var guides: [PriceGuide] = []
    var marks: [ChartMark] = []
    /// A request is out. With nothing drawn yet this shows the skeleton; otherwise the chart dims.
    var loading = false
    /// Said in place of the chart when there is nothing to draw and nothing on its way.
    var emptyText = "No trades in this range yet"
    var readout: ChartReadout? = nil
    var onScrub: ((Bool) -> Void)? = nil
    /// A marker was tapped. Without a handler the tap still shows the marker's label.
    var onMark: ((ChartMark) -> Void)? = nil
    /// The oldest loaded candle came on screen: the moment to fetch older ones.
    var onNearOldest: (() -> Void)? = nil

    @Environment(\.displayScale) private var displayScale
    @Environment(\.accessibilityReduceMotion) private var calm
    @State private var held: [ChartCandle] = []
    /// The span that goes with the candles on screen. A page changes `span` the moment a range is
    /// tapped, before that range's candles arrive; until they do, the old ones keep their own.
    @State private var settledSpan: Int??
    @State private var viewport = ChartViewport(total: 0)
    @State private var scrub: CGPoint?
    @State private var scrubIndex: Int?
    @State private var scrubSize: CGSize = .zero
    @State private var pinnedTime: Double?
    @State private var selectedMark: ChartMark.ID?
    @State private var morph: Morph?
    @State private var panStart: ChartViewport?
    @State private var zoomStart: ChartViewport?
    @State private var coaster = ChartCoaster()
    @State private var haptic = UISelectionFeedbackGenerator()
    /// How many points a finger has read so far; a UI test checks that a scrub really read some.
    @State private var readings = 0

    /// `-chart-state loading` or `empty` on launch holds the chart in that state for a screenshot.
    private static let forcedState: String? = {
        #if DEBUG
        let arguments = ProcessInfo.processInfo.arguments
        if let index = arguments.firstIndex(of: "-chart-state"), arguments.indices.contains(index + 1) { return arguments[index + 1] }
        #endif
        return nil
    }()

    private struct Morph: Equatable {
        let from: [Double]
        let started: Date
        static let duration = 0.42
    }

    private var shown: [ChartCandle] { candles.count > 1 ? candles : held }
    private var shownSpan: Int? { settledSpan ?? span }
    private var refreshing: Bool { !shown.isEmpty && (loading || candles.count < 2) }

    var body: some View {
        GeometryReader { proxy in
            let size = proxy.size
            let scene = Self.forcedState == nil ? ChartScene(mode: mode, candles: shown, span: shownSpan, viewport: viewport,
                                                             guides: guides, size: size) : nil
            ZStack(alignment: .topLeading) {
                if let scene {
                    TimelineView(.animation(paused: morph == nil)) { timeline in
                        ChartPlot(input: .init(
                            mode: mode, candles: shown, span: shownSpan, viewport: viewport, guides: guides,
                            marks: marks, selectedMark: selectedMark, size: size, scale: displayScale,
                            morphFrom: morph?.from,
                            progress: morph.map { min(1, max(0, timeline.date.timeIntervalSince($0.started) / Morph.duration)) } ?? 1,
                            reading: scrub != nil && mode == .line))
                            .equatable()
                    }
                    .opacity(refreshing ? 0.45 : 1)
                    if case .line(let line) = scene, scrub == nil, morph == nil, let head = line.points.last {
                        LiveDot(tint: line.tint)
                            .position(head)
                            .animation(calm ? nil : .smooth(duration: 0.35), value: head)
                            .opacity(refreshing ? 0.45 : 1)
                            .allowsHitTesting(false)
                    }
                    ChartCross(scene: scene, scrub: scrub, pinnedTime: pinnedTime)
                        .allowsHitTesting(false)
                    if case .candles(let frame) = scene, !viewport.isAtLatest {
                        // The chart's own tap recognizer sees this tap first and acts on it; the
                        // button is what VoiceOver and a pointer press.
                        Button(action: jumpToLatest) {
                            Image(systemName: "chevron.right.to.line")
                                .font(.system(size: 12, weight: .bold))
                                .foregroundStyle(DeskColor.nightText.color)
                                .frame(width: 30, height: 30)
                        }
                        .buttonStyle(.plain)
                        .deskGlass(interactive: true, in: Circle())
                        .accessibilityLabel("Back to the latest price")
                        // Padding, not `position`: a positioned view reports the whole chart as
                        // its frame, and a tap aimed at the button lands in the chart's middle.
                        .padding(.leading, Self.jumpButton(in: frame).x - 15)
                        .padding(.top, Self.jumpButton(in: frame).y - 15)
                        .transition(.opacity)
                    }
                } else {
                    ChartPlaceholder(loading: Self.forcedState.map { $0 == "loading" } ?? loading, text: emptyText)
                }
            }
            .frame(width: size.width, height: size.height)
            .contentShape(Rectangle())
            .gesture(ScrubPress { location in read(location, in: scene) })
            .gesture(ChartDrag { phase in drag(phase, in: scene) })
            .gesture(ChartTouch(taps: 1) { location in tap(location, in: scene) })
            .gesture(ChartTouch(taps: 2) { location in doubleTap(location, in: scene) })
            .gesture(ChartZoom { change in zoom(change, in: scene) })
            #if DEBUG
            .task(id: shown.count) { await rehearse(size: size) }
            #endif
        }
        .onChange(of: candles, initial: true) { old, new in settle(from: old, to: new) }
        .onChange(of: mode) { _, _ in
            lift()
            pinnedTime = nil
        }
        .onDisappear {
            coaster.stop()
            lift()
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(spoken)
        .accessibilityValue(mode == .candles ? "\(Int(viewport.visible)) candles\(viewport.isAtLatest ? "" : ", earlier")" : "")
        #if DEBUG
        .accessibilityIdentifier("chart.\(mode.rawValue).\(Int(viewport.visible)).\(viewport.isAtLatest ? "latest" : "earlier").\(readings)")
        #endif
    }

    private var spoken: String {
        guard let last = shown.last else { return "Price chart, loading" }
        return "Price chart, \(mode == .line ? "line" : "candles"). Last price \(PriceAxis.label(last.close))"
    }

    // MARK: Data arriving

    /// New candles: a tick on the same series keeps everything where it is, a different range
    /// morphs the line from the old shape, and older history keeps the same candles on screen.
    private func settle(from old: [ChartCandle], to new: [ChartCandle]) {
        guard new.count > 1 else { return }
        let before = old.count > 1 ? old : held
        held = new
        guard before.count > 1 else {
            settledSpan = span
            viewport = ChartViewport(total: new.count, visible: Self.startingVisible)
            return
        }
        if ChartScene.sameSeries(before, new) {
            let prepended = (before.first?.time).flatMap { first in new.firstIndex { $0.time == first } } ?? 0
            viewport.update(total: new.count, prepended: prepended)
            // A finger resting on the chart reads the candle now under it, not the one that was.
            if let scrub, let scene = ChartScene(mode: mode, candles: new, span: shownSpan, viewport: viewport, guides: guides, size: scrubSize) {
                readout?.reading = scene.reading(at: scene.nearest(scrub.x), y: scrub.y)
            }
            return
        }
        let from = ChartScene.shape(of: ChartScene.lineSamples(before, span: shownSpan))
        settledSpan = span
        viewport = ChartViewport(total: new.count, visible: Self.startingVisible)
        pinnedTime = nil
        selectedMark = nil
        lift()
        guard !calm, mode == .line else { return }
        let started = Date()
        morph = Morph(from: from, started: started)
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(Morph.duration + 0.05))
            if morph?.started == started { morph = nil }
        }
    }

    static let startingVisible: Double = 56

    // MARK: Reading

    private func read(_ location: CGPoint?, in scene: ChartScene?) {
        guard let location, let scene else { lift(); return }
        coaster.stop()
        if scrub == nil {
            haptic.prepare()
            onScrub?(true)
        }
        let index = scene.nearest(location.x)
        if index != scrubIndex {
            haptic.selectionChanged()
            scrubIndex = index
            readings += 1
        }
        scrub = location
        scrubSize = scene.size
        readout?.reading = scene.reading(at: index, y: location.y)
    }

    private func lift() {
        guard scrub != nil || scrubIndex != nil else { return }
        scrub = nil
        scrubIndex = nil
        readout?.reading = nil
        onScrub?(false)
    }

    // MARK: Gestures

    /// A sideways drag reads the line, or moves the candles and lets them coast.
    private func drag(_ phase: ChartDrag.Phase, in scene: ChartScene?) {
        guard let scene else { return }
        switch scene {
        case .line:
            switch phase {
            case .began(let point), .moved(let point, _): read(point, in: scene)
            case .ended: lift()
            }
        case .candles(let frame):
            switch phase {
            case .began:
                coaster.stop()
                panStart = viewport
            case .moved(_, let translation):
                guard var next = panStart else { return }
                next.pan(bySlots: Double(translation / frame.slot))
                viewport = next
                if next.showsOldest { onNearOldest?() }
            case .ended(let velocity):
                panStart = nil
                let slot = frame.slot
                coaster.start(velocity: velocity) { distance in
                    let before = viewport
                    viewport.pan(bySlots: Double(distance / slot))
                    if viewport.showsOldest { onNearOldest?() }
                    return viewport != before
                }
            }
        }
    }

    private func zoom(_ change: ChartZoom.Change?, in scene: ChartScene?) {
        guard case .candles(let frame) = scene, let change else { zoomStart = nil; return }
        coaster.stop()
        let start = zoomStart ?? viewport
        if zoomStart == nil { zoomStart = start }
        var next = start
        next.zoom(by: change.scale, anchor: Double(min(max(change.x / frame.plotWidth, 0), 1)))
        let limit = next.visible == ChartViewport.fewest || next.visible == ChartViewport.most
        if limit, next.visible != viewport.visible { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
        viewport = next
    }

    private static func jumpButton(in frame: CandleFrame) -> CGPoint {
        CGPoint(x: frame.plotWidth - 22, y: frame.priceHeight - 22)
    }

    /// The button and the chart's own tap recognizer can both report the same tap; the second
    /// finds the slide already under way and leaves it alone.
    private func jumpToLatest() {
        guard !coaster.isGliding, !viewport.isAtLatest else { return }
        coaster.stop()
        Haptics.selection()
        var target = viewport
        target.jumpToLatest()
        let from = viewport.end, to = target.end
        guard !calm else { viewport = target; return }
        // The candles slide back rather than cut: the eye keeps its place.
        coaster.glide(duration: 0.32) { progress in
            viewport.pan(bySlots: viewport.end - (from + (to - from) * progress))
        }
    }

    private func tap(_ location: CGPoint, in scene: ChartScene?) {
        guard let scene else { return }
        if case .candles(let frame) = scene, !viewport.isAtLatest || coaster.isGliding {
            let button = Self.jumpButton(in: frame)
            if hypot(location.x - button.x, location.y - button.y) < 26 { jumpToLatest(); return }
        }
        coaster.stop()
        if let mark = scene.mark(at: location, among: marks) {
            Haptics.selection()
            selectedMark = selectedMark == mark.id && onMark == nil ? nil : mark.id
            onMark?(mark)
            return
        }
        selectedMark = nil
        if pinnedTime != nil { pinnedTime = nil }
    }

    /// A double tap pins a candle's reading until the next tap.
    private func doubleTap(_ location: CGPoint, in scene: ChartScene?) {
        guard case .candles(let frame) = scene, location.x <= frame.plotWidth else { return }
        let index = frame.nearest(location.x)
        guard let time = frame.samples[index].time, time != pinnedTime else { pinnedTime = nil; return }
        pinnedTime = time
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
    }

    #if DEBUG
    /// States a simulator cannot be driven into by hand, set from launch flags for screenshots.
    private func rehearse(size: CGSize) async {
        let arguments = ProcessInfo.processInfo.arguments
        func value(_ flag: String) -> Double? {
            guard let index = arguments.firstIndex(of: flag), arguments.indices.contains(index + 1) else { return nil }
            return Double(arguments[index + 1])
        }
        guard shown.count > 1 else { return }
        // After the new candles have settled the window, which would undo anything set here.
        try? await Task.sleep(for: .milliseconds(400))
        if let count = value("-zoom-chart") {
            var next = viewport
            next.zoom(by: next.visible / count, anchor: 1)
            next.jumpToLatest()
            viewport = next
        }
        if let slots = value("-chart-pan") { viewport.pan(bySlots: slots) }
        if arguments.contains("-pin-candle"), pinnedTime == nil, mode == .candles {
            let range = viewport.range
            pinnedTime = shown[max(range.lowerBound, range.upperBound - 9)].time
        }
        if let fraction = value("-chart-scrub") {
            try? await Task.sleep(for: .seconds(2.5))
            let scene = ChartScene(mode: mode, candles: shown, span: shownSpan, viewport: viewport, guides: guides, size: size)
            read(CGPoint(x: size.width * fraction, y: size.height * 0.4), in: scene)
        }
        if arguments.contains("-chart-mark-open"), let mark = marks.first { selectedMark = mark.id }
        if arguments.contains("-chart-jump") {
            try? await Task.sleep(for: .seconds(1))
            jumpToLatest()
        }
        if arguments.contains("-chart-bench") { await ChartBench.run(chart: self, size: size) }
    }

    /// A scripted scrub and pan, timed frame by frame.
    fileprivate func benchStep(_ step: Int, of steps: Int, size: CGSize, panning: Bool) {
        let scene = ChartScene(mode: mode, candles: shown, span: shownSpan, viewport: viewport, guides: guides, size: size)
        if panning {
            viewport.pan(bySlots: step < steps / 2 ? 0.35 : -0.35)
        } else {
            let fraction = abs(Double(step % 120) / 60 - 1)
            read(CGPoint(x: size.width * 0.05 + size.width * 0.8 * fraction, y: size.height * 0.5), in: scene)
        }
    }

    fileprivate func benchEnd() { lift() }
    #endif
}

// MARK: - Geometry

/// Everything about where things sit, worked out once per frame and shared by the drawing, the
/// crosshair and the gestures so they can never disagree.
enum ChartScene {
    case line(LineFrame)
    case candles(CandleFrame)

    var size: CGSize {
        switch self {
        case .line(let frame): frame.size
        case .candles(let frame): frame.size
        }
    }

    static let gutter: CGFloat = 58
    static let timeStrip: CGFloat = 18

    init?(mode: ChartMode, candles: [ChartCandle], span: Int?, viewport: ChartViewport, guides: [PriceGuide], size: CGSize) {
        guard candles.count > 1, size.width > 80, size.height > 60 else { return nil }
        switch mode {
        case .line:
            guard let frame = LineFrame(samples: Self.lineSamples(candles, span: span), guides: guides, size: size) else { return nil }
            self = .line(frame)
        case .candles:
            guard let frame = CandleFrame(samples: candles, viewport: viewport, guides: guides, size: size) else { return nil }
            self = .candles(frame)
        }
    }

    static func lineSamples(_ candles: [ChartCandle], span: Int?) -> [ChartCandle] {
        let within = span.map { $0 > 1 && candles.count > $0 ? candles.suffix($0) : candles[...] } ?? candles[...]
        // A series that opens on bars at zero would start its line on the floor.
        return Array(within.drop { $0.close <= 0 })
    }

    /// Seconds one bar covers, read from the series itself.
    static func bar(_ candles: [ChartCandle]) -> Double {
        var smallest = Double.infinity
        for index in candles.indices.suffix(12).dropFirst() {
            guard let now = candles[index].time, let before = candles[index - 1].time, now > before else { continue }
            smallest = min(smallest, now - before)
        }
        return smallest.isFinite ? smallest : 0
    }

    /// The same range a moment later, or a different one? Decided from the data: the same bar
    /// size, overlapping in time.
    static func sameSeries(_ old: [ChartCandle], _ new: [ChartCandle]) -> Bool {
        let was = bar(old), now = bar(new)
        guard was > 0, now > 0, let oldFirst = old.first?.time, let oldLast = old.last?.time,
              let newFirst = new.first?.time, let newLast = new.last?.time else { return old.count == new.count }
        guard abs(was - now) < min(was, now) * 0.5 else { return false }
        return newFirst <= oldLast && newLast >= oldFirst
    }

    static let shapePoints = 72

    /// A line's shape with its own scale taken out, so two ranges can be blended point for point.
    static func shape(of samples: [ChartCandle]) -> [Double] {
        let closes = samples.map(\.close)
        guard let low = closes.min(), let high = closes.max() else { return [] }
        let span = max(high - low, abs(high) * 1e-9, .leastNonzeroMagnitude)
        return ChartSampler.resample(closes.map { ($0 - low) / span }, count: shapePoints)
    }

    func nearest(_ x: CGFloat) -> Int {
        switch self {
        case .line(let frame): frame.nearest(x)
        case .candles(let frame): frame.nearest(x)
        }
    }

    func reading(at index: Int, y: CGFloat) -> ChartReadout.Reading {
        switch self {
        case .line(let frame):
            let candle = frame.samples[index]
            return .init(price: candle.close, time: candle.time,
                         change: frame.open > 0 ? (candle.close - frame.open) / frame.open * 100 : nil,
                         candle: candle, bar: frame.bar)
        case .candles(let frame):
            let candle = frame.samples[index]
            return .init(price: candle.close, time: candle.time,
                         change: candle.open > 0 ? (candle.close - candle.open) / candle.open * 100 : nil,
                         candle: candle, bar: frame.bar)
        }
    }

    /// Where a marker sits: on its own price if it has one, otherwise on the price at its time.
    func point(of mark: ChartMark) -> CGPoint? {
        switch self {
        case .line(let frame):
            guard let first = frame.samples.first?.time, let last = frame.samples.last?.time, mark.time <= last + frame.bar else { return nil }
            let index = mark.time <= first ? 0 : frame.index(atOrAfter: mark.time)
            return CGPoint(x: frame.xs[index], y: frame.axis.place(mark.price ?? frame.samples[index].close).y)
        case .candles(let frame):
            guard let last = frame.samples.last?.time, mark.time <= last + frame.bar else { return nil }
            let index = frame.index(atOrAfter: mark.time)
            let x = frame.x(index)
            guard x >= -8, x <= frame.plotWidth + 8 else { return nil }
            return CGPoint(x: x, y: frame.axis.place(mark.price ?? frame.samples[index].close).y)
        }
    }

    func mark(at location: CGPoint, among marks: [ChartMark]) -> ChartMark? {
        var best: (ChartMark, CGFloat)?
        for mark in marks {
            guard let point = point(of: mark) else { continue }
            let distance = hypot(point.x - location.x, point.y - location.y)
            if distance < 24, distance < (best?.1 ?? .infinity) { best = (mark, distance) }
        }
        return best?.0
    }
}

struct LineFrame {
    let samples: [ChartCandle]
    let size: CGSize
    /// The band the line may occupy, above the time labels.
    let plot: CGRect
    let axis: PriceAxis
    /// Every sample's x, by time where the series has times, so a quiet hour takes an hour's width.
    let xs: [CGFloat]
    let points: [CGPoint]
    let open: Double
    let bar: Double
    let highest: Int
    let lowest: Int

    var rising: Bool { (samples.last?.close ?? 0) >= open }
    var tint: Color { (rising ? DeskColor.rise : DeskColor.fall).color }

    init?(samples: [ChartCandle], guides: [PriceGuide], size: CGSize) {
        guard samples.count > 1 else { return nil }
        let closes = samples.map(\.close)
        guard let low = closes.min(), let high = closes.max() else { return nil }
        self.samples = samples
        self.size = size
        plot = CGRect(x: 0, y: 0, width: size.width, height: size.height - ChartScene.timeStrip)
        axis = PriceAxis(candleLow: low, candleHigh: high, guides: guides.map(\.value),
                         height: plot.height, topInset: 22, bottomInset: 16, candleShare: 0.8)
        open = samples[0].open > 0 ? samples[0].open : samples[0].close
        bar = ChartScene.bar(samples)
        highest = closes.firstIndex(of: high) ?? 0
        lowest = closes.firstIndex(of: low) ?? 0

        // The newest point stops short of the edge so its dot and halo are never clipped.
        let width = size.width - 10
        let times = samples.compactMap(\.time)
        if times.count == samples.count, let first = times.first, let last = times.last, last > first,
           zip(times, times.dropFirst()).allSatisfy({ $0 < $1 }) {
            xs = times.map { CGFloat(($0 - first) / (last - first)) * width }
        } else {
            xs = samples.indices.map { CGFloat($0) / CGFloat(samples.count - 1) * width }
        }
        let positions = xs
        let scale = axis
        points = ChartSampler.decimate(closes, columns: max(Int(width), 2)).map {
            CGPoint(x: positions[$0.index], y: scale.y($0.value))
        }
    }

    func nearest(_ x: CGFloat) -> Int {
        var low = 0, high = xs.count - 1
        while low < high {
            let middle = (low + high) / 2
            if xs[middle] < x { low = middle + 1 } else { high = middle }
        }
        if low > 0, x - xs[low - 1] < xs[low] - x { return low - 1 }
        return low
    }

    func index(atOrAfter time: Double) -> Int {
        var low = 0, high = samples.count - 1
        while low < high {
            let middle = (low + high) / 2
            if (samples[middle].time ?? 0) < time { low = middle + 1 } else { high = middle }
        }
        return low
    }

    func x(ofTime time: Double) -> CGFloat? {
        guard let first = samples.first?.time, let last = samples.last?.time, last > first, let end = xs.last else { return nil }
        return CGFloat((time - first) / (last - first)) * end
    }
}

struct CandleFrame {
    let samples: [ChartCandle]
    let size: CGSize
    let viewport: ChartViewport
    let range: Range<Int>
    let plotWidth: CGFloat
    /// The price pane's height; volume and the time labels sit below it.
    let priceHeight: CGFloat
    let volumeTop: CGFloat
    let volumeBottom: CGFloat
    let axis: PriceAxis
    let hasVolume: Bool
    let bar: Double
    let slot: CGFloat

    init?(samples: [ChartCandle], viewport: ChartViewport, guides: [PriceGuide], size: CGSize) {
        var window = viewport
        if window.total != samples.count { window.update(total: samples.count) }
        let range = window.range
        guard !range.isEmpty else { return nil }
        self.samples = samples
        self.size = size
        self.viewport = window
        self.range = range
        plotWidth = size.width - ChartScene.gutter
        slot = window.slot(width: plotWidth)
        bar = ChartScene.bar(samples)

        var bodyLow = Double.infinity, bodyHigh = -Double.infinity
        var low = Double.infinity, high = -Double.infinity
        var volume = false
        for index in range {
            let candle = samples[index]
            bodyLow = min(bodyLow, candle.open, candle.close)
            bodyHigh = max(bodyHigh, candle.open, candle.close)
            low = min(low, candle.low)
            high = max(high, candle.high)
            if (candle.volume ?? 0) > 0 { volume = true }
        }
        // One bad swap on a thin pool prints a wick ten times the day's range. The scale follows
        // the bodies and gives wicks room around them; a wick past that runs off the pane.
        let reach = (bodyHigh - bodyLow) * 1.6
        if reach > 0 {
            low = max(low, bodyLow - reach)
            high = min(high, bodyHigh + reach)
        }
        hasVolume = volume
        let below = size.height - ChartScene.timeStrip
        volumeBottom = below
        priceHeight = volume ? (below * 0.8).rounded() : below
        volumeTop = priceHeight + 6
        axis = PriceAxis(candleLow: low, candleHigh: high, guides: guides.map(\.value),
                         height: priceHeight, topInset: 10, bottomInset: 10)
    }

    func x(_ index: Int) -> CGFloat { viewport.x(Double(index), width: plotWidth) }

    func nearest(_ x: CGFloat) -> Int {
        min(max(viewport.index(atX: x, width: plotWidth), range.lowerBound), range.upperBound - 1)
    }

    func index(atOrAfter time: Double) -> Int {
        var low = 0, high = samples.count - 1
        while low < high {
            let middle = (low + high) / 2
            if (samples[middle].time ?? 0) < time { low = middle + 1 } else { high = middle }
        }
        return low
    }

    func pin(_ time: Double?) -> CandlePin? {
        guard let time, let index = samples[range].firstIndex(where: { $0.time == time }) else { return nil }
        let candle = samples[index]
        return CandlePin(candle: candle, x: x(index), anchorY: (axis.y(candle.open) + axis.y(candle.close)) / 2,
                         plot: CGRect(x: 0, y: 0, width: plotWidth, height: priceHeight))
    }
}

// MARK: - The plot

/// The part that only changes when the data, the window or the size does. A scrub moves the
/// crosshair above it and never redraws this.
private struct ChartPlot: View, Equatable {
    struct Input: Equatable {
        let mode: ChartMode
        let candles: [ChartCandle]
        let span: Int?
        let viewport: ChartViewport
        let guides: [PriceGuide]
        let marks: [ChartMark]
        let selectedMark: ChartMark.ID?
        let size: CGSize
        let scale: CGFloat
        let morphFrom: [Double]?
        let progress: Double
        /// A finger is on the line: the plot steps back so the part already read can stand out.
        let reading: Bool
    }

    let input: Input

    nonisolated static func == (left: ChartPlot, right: ChartPlot) -> Bool { left.input == right.input }

    var body: some View {
        Canvas(rendersAsynchronously: false) { context, size in
            #if DEBUG
            let began = CACurrentMediaTime()
            defer { ChartBench.shared.plot.add(CACurrentMediaTime() - began) }
            #endif
            guard let scene = ChartScene(mode: input.mode, candles: input.candles, span: input.span, viewport: input.viewport,
                                         guides: input.guides, size: size) else { return }
            switch scene {
            case .line(let frame):
                ChartPainter.line(frame, in: &context, morphFrom: input.morphFrom, progress: input.progress, faded: input.reading)
            case .candles(let frame):
                ChartPainter.candles(frame, in: &context, scale: input.scale)
            }
            ChartPainter.guides(input.guides, scene: scene, in: &context)
            ChartPainter.marks(input.marks, selected: input.selectedMark, scene: scene, in: &context)
        }
    }
}

@MainActor
enum ChartPainter {
    static let label = Font.system(size: 10, weight: .semibold, design: .rounded).monospacedDigit()
    static let bold = Font.system(size: 10, weight: .bold, design: .rounded).monospacedDigit()

    // MARK: Line

    static func line(_ frame: LineFrame, in context: inout GraphicsContext, morphFrom: [Double]?, progress: Double, faded: Bool) {
        let tint = frame.tint
        var points = frame.points
        let morphing = progress < 1 && morphFrom != nil
        if morphing, let from = morphFrom, from.count == ChartScene.shapePoints, let end = frame.xs.last {
            // Mid-change: the old shape eases into the new one, on the new scale.
            let target = ChartScene.shape(of: frame.samples)
            let eased = 1 - pow(1 - progress, 3)
            let top = frame.axis.topInset, room = frame.axis.usableHeight
            points = zip(from, target).enumerated().map { index, pair in
                let value = pair.0 + (pair.1 - pair.0) * eased
                return CGPoint(x: end * CGFloat(index) / CGFloat(ChartScene.shapePoints - 1), y: top + room * CGFloat(1 - value))
            }
        }
        guard let first = points.first, let last = points.last else { return }

        // The range's opening price: above it the range is up, below it down.
        if !morphing {
            let openY = frame.axis.y(frame.open)
            var reference = Path()
            reference.move(to: CGPoint(x: 0, y: openY))
            reference.addLine(to: CGPoint(x: frame.size.width, y: openY))
            context.stroke(reference, with: .color(.white.opacity(0.16)), style: StrokeStyle(lineWidth: 1, dash: [2, 4]))
        }

        let curve = UpDownChart.curve(through: points)
        var area = curve
        area.addLine(to: CGPoint(x: last.x, y: frame.plot.maxY))
        area.addLine(to: CGPoint(x: first.x, y: frame.plot.maxY))
        area.closeSubpath()
        let strength = faded ? 0.35 : 1.0
        context.fill(area, with: .linearGradient(
            Gradient(colors: [tint.opacity(0.2 * strength), tint.opacity(0.04 * strength), tint.opacity(0)]),
            startPoint: CGPoint(x: 0, y: frame.axis.topInset), endPoint: CGPoint(x: 0, y: frame.plot.maxY)))
        context.stroke(curve, with: .color(tint.opacity(faded ? 0.32 : 1)),
                       style: StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
        guard !morphing else { return }

        if frame.highest != frame.lowest {
            extreme(frame, index: frame.highest, above: true, in: &context)
            extreme(frame, index: frame.lowest, above: false, in: &context)
        }
        timeLabels(start: frame.samples.first?.time, end: frame.samples.last?.time, width: frame.size.width,
                   y: frame.size.height - ChartScene.timeStrip / 2 + 1, in: &context) { frame.x(ofTime: $0) }
    }

    /// The range's high and low, written where they happened.
    private static func extreme(_ frame: LineFrame, index: Int, above: Bool, in context: inout GraphicsContext) {
        let value = frame.samples[index].close
        let resolved = context.resolve(Text(PriceAxis.label(value)).font(label).foregroundStyle(Color.white.opacity(0.55)))
        let width = resolved.measure(in: CGSize(width: 140, height: 20)).width
        let x = min(max(frame.xs[index], width / 2 + 2), frame.size.width - width / 2 - 2)
        context.draw(resolved, at: CGPoint(x: x, y: frame.axis.y(value) + (above ? -11 : 11)), anchor: .center)
    }

    static func timeLabels(start: Double?, end: Double?, width: CGFloat, y: CGFloat, in context: inout GraphicsContext,
                           x: (Double) -> CGFloat?) {
        guard let start, let end, end > start else { return }
        var lastEdge: CGFloat = -.infinity
        for tick in TimeAxis.ticks(from: start, to: end, maxCount: max(2, Int(width / 84))) {
            guard let position = x(tick.time) else { continue }
            let resolved = context.resolve(Text(tick.label).font(label).foregroundStyle(DeskColor.nightMuted.color.opacity(0.85)))
            let half = resolved.measure(in: CGSize(width: 120, height: 20)).width / 2
            guard position - half > lastEdge + 10, position - half >= 0, position + half <= width else { continue }
            context.draw(resolved, at: CGPoint(x: position, y: y), anchor: .center)
            lastEdge = position + half
        }
    }

    // MARK: Candles

    static func candles(_ frame: CandleFrame, in context: inout GraphicsContext, scale: CGFloat) {
        let axis = frame.axis
        let plotWidth = frame.plotWidth
        let rise = DeskColor.rise.color, fall = DeskColor.fall.color

        for tick in axis.ticks(count: 5) {
            let y = (tick.y * scale).rounded() / scale
            var grid = Path()
            grid.move(to: CGPoint(x: 0, y: y))
            grid.addLine(to: CGPoint(x: plotWidth, y: y))
            context.stroke(grid, with: .color(.white.opacity(0.06)), lineWidth: 1 / scale)
            context.draw(Text(tick.label).font(label).foregroundStyle(DeskColor.nightMuted.color),
                         at: CGPoint(x: plotWidth + 8, y: y), anchor: .leading)
        }

        // Every edge lands on a device pixel: a candle half on one and half on the next is a blur.
        let wickPixels: CGFloat = scale >= 3 ? 2 : 1
        var bodyPixels = max(wickPixels, (frame.slot * 0.76 * scale).rounded(.down))
        if Int(bodyPixels) % 2 != Int(wickPixels) % 2 { bodyPixels -= 1 }
        bodyPixels = min(max(bodyPixels, wickPixels), max(wickPixels, (frame.slot * scale).rounded(.down) - 1))
        var risingBodies = Path(), fallingBodies = Path(), risingVolume = Path(), fallingVolume = Path()
        var mostVolume = 0.0
        if frame.hasVolume { for index in frame.range { mostVolume = max(mostVolume, frame.samples[index].volume ?? 0) } }
        let volumeRoom = frame.volumeBottom - frame.volumeTop

        for index in frame.range {
            let candle = frame.samples[index]
            let centre = (frame.x(index) * scale).rounded()
            let wickLeft = (centre - wickPixels / 2).rounded(.down)
            let bodyLeft = wickLeft - (bodyPixels - wickPixels) / 2
            let high = (axis.y(candle.high) * scale).rounded(), low = (axis.y(candle.low) * scale).rounded()
            let open = (axis.y(candle.open) * scale).rounded(), close = (axis.y(candle.close) * scale).rounded()
            let top = min(open, close), bottom = max(max(open, close), top + wickPixels)
            let wick = CGRect(x: wickLeft / scale, y: high / scale, width: wickPixels / scale, height: max(low - high, 1) / scale)
            let body = CGRect(x: bodyLeft / scale, y: top / scale, width: bodyPixels / scale, height: (bottom - top) / scale)
            if candle.isRising {
                risingBodies.addRect(wick)
                risingBodies.addRect(body)
            } else {
                fallingBodies.addRect(wick)
                fallingBodies.addRect(body)
            }
            guard mostVolume > 0, let volume = candle.volume, volume > 0 else { continue }
            let height = max(1, (CGFloat(volume / mostVolume) * volumeRoom * scale).rounded()) / scale
            let bar = CGRect(x: bodyLeft / scale, y: frame.volumeBottom - height, width: bodyPixels / scale, height: height)
            if candle.isRising { risingVolume.addRect(bar) } else { fallingVolume.addRect(bar) }
        }
        var pane = context
        pane.clip(to: Path(CGRect(x: 0, y: 0, width: plotWidth, height: frame.priceHeight)))
        pane.fill(risingBodies, with: .color(rise))
        pane.fill(fallingBodies, with: .color(fall))
        var below = context
        below.clip(to: Path(CGRect(x: 0, y: frame.volumeTop, width: plotWidth, height: volumeRoom)))
        below.fill(risingVolume, with: .color(rise.opacity(0.32)))
        below.fill(fallingVolume, with: .color(fall.opacity(0.32)))

        if let first = frame.samples[frame.range.lowerBound].time, let last = frame.samples[frame.range.upperBound - 1].time {
            timeLabels(start: first, end: last, width: plotWidth, y: frame.size.height - ChartScene.timeStrip / 2 + 1, in: &context) { time in
                frame.x(frame.index(atOrAfter: time))
            }
        }

        if let last = frame.samples.last {
            let placed = axis.place(last.close)
            let y = (placed.y * scale).rounded() / scale
            let tint = last.isRising ? rise : fall
            var line = Path()
            line.move(to: CGPoint(x: 0, y: y))
            line.addLine(to: CGPoint(x: plotWidth, y: y))
            context.stroke(line, with: .color(tint.opacity(0.6)), style: StrokeStyle(lineWidth: 1, dash: [2, 3]))
            axisTag(PriceAxis.label(last.close), y: y, fill: tint, ink: .black, frame: frame, in: &context)
        }
    }

    static func axisTag(_ text: String, y: CGFloat, fill: Color, ink: Color, frame: CandleFrame, in context: inout GraphicsContext) {
        let resolved = context.resolve(Text(text).font(bold).foregroundStyle(ink))
        let measured = resolved.measure(in: CGSize(width: 90, height: 20))
        let tag = CGRect(x: frame.plotWidth + 3, y: y - measured.height / 2 - 3,
                         width: min(ChartScene.gutter - 4, measured.width + 10), height: measured.height + 6)
        context.fill(Path(roundedRect: tag, cornerRadius: 4), with: .color(fill))
        context.draw(resolved, at: CGPoint(x: tag.minX + 5, y: tag.midY), anchor: .leading)
    }

    // MARK: Guides and markers

    /// Entry, liquidation and the like: a dashed line across, named at the left and priced at the
    /// right. Lines that fall close together, or off the scale on the same side, keep their
    /// labels apart instead of printing over each other.
    static func guides(_ guides: [PriceGuide], scene: ChartScene, in context: inout GraphicsContext) {
        guard !guides.isEmpty else { return }
        let axis: PriceAxis, width: CGFloat, floor: CGFloat
        var candleFrame: CandleFrame?
        switch scene {
        case .line(let frame): (axis, width, floor) = (frame.axis, frame.size.width, frame.plot.maxY)
        case .candles(let frame): (axis, width, floor, candleFrame) = (frame.axis, frame.plotWidth, frame.priceHeight, frame)
        }
        let placed = guides.map { ($0, axis.place($0.value)) }.sorted { $0.1.y < $1.1.y }
        var labelY = placed.map(\.1.y)
        let gap: CGFloat = 18
        for index in labelY.indices.dropFirst() where labelY[index] - labelY[index - 1] < gap {
            labelY[index] = labelY[index - 1] + gap
        }
        if let last = labelY.last, last > floor - 9 {
            labelY[labelY.count - 1] = floor - 9
            for index in labelY.indices.dropLast().reversed() where labelY[index + 1] - labelY[index] < gap {
                labelY[index] = labelY[index + 1] - gap
            }
        }
        for (index, entry) in placed.enumerated() {
            let (guide, placement) = entry
            var line = Path()
            line.move(to: CGPoint(x: 0, y: placement.y))
            line.addLine(to: CGPoint(x: width, y: placement.y))
            context.stroke(line, with: .color(guide.tint.opacity(placement.isOffScale ? 0.35 : 0.85)),
                           style: StrokeStyle(lineWidth: 1, dash: [4, 4]))
            let caption = switch placement.offScale {
            case .above: guide.label + " ↑"
            case .below: guide.label + " ↓"
            case nil: guide.label
            }
            let y = labelY[index]
            let resolved = context.resolve(Text(caption).font(bold).foregroundStyle(guide.tint))
            let measured = resolved.measure(in: CGSize(width: 180, height: 40))
            let pill = CGRect(x: 2, y: y - measured.height / 2 - 3, width: measured.width + 12, height: measured.height + 6)
            context.fill(Path(roundedRect: pill, cornerRadius: pill.height / 2), with: .color(.black.opacity(0.82)))
            context.stroke(Path(roundedRect: pill, cornerRadius: pill.height / 2), with: .color(guide.tint.opacity(0.5)), lineWidth: 0.8)
            context.draw(resolved, at: CGPoint(x: pill.midX, y: pill.midY), anchor: .center)
            if let candleFrame {
                axisTag(guide.text, y: y, fill: Color(white: 0.13), ink: guide.tint, frame: candleFrame, in: &context)
            } else {
                let price = context.resolve(Text(guide.text).font(bold).foregroundStyle(guide.tint))
                let size = price.measure(in: CGSize(width: 120, height: 20))
                let tag = CGRect(x: width - size.width - 12, y: y - size.height / 2 - 3, width: size.width + 10, height: size.height + 6)
                context.fill(Path(roundedRect: tag, cornerRadius: 4), with: .color(.black.opacity(0.82)))
                context.draw(price, at: CGPoint(x: tag.midX, y: tag.midY), anchor: .center)
            }
        }
    }

    static func marks(_ marks: [ChartMark], selected: ChartMark.ID?, scene: ChartScene, in context: inout GraphicsContext) {
        guard !marks.isEmpty else { return }
        let width: CGFloat = switch scene {
        case .line(let frame): frame.size.width
        case .candles(let frame): frame.plotWidth
        }
        var open: (ChartMark, CGPoint)?
        for mark in marks {
            guard let point = scene.point(of: mark) else { continue }
            let chosen = mark.id == selected
            let radius: CGFloat = chosen ? 9 : 7.5
            let dot = CGRect(x: point.x - radius, y: point.y - radius, width: radius * 2, height: radius * 2)
            context.fill(Path(ellipseIn: dot.insetBy(dx: -2, dy: -2)), with: .color(.black.opacity(0.75)))
            context.fill(Path(ellipseIn: dot), with: .color(mark.tint))
            context.draw(Text(mark.kind.glyph).font(.system(size: chosen ? 11 : 9.5, weight: .heavy, design: .rounded)).foregroundStyle(.black),
                         at: point, anchor: .center)
            if chosen || marks.count <= 2 { open = open ?? (mark, point) }
            if chosen { open = (mark, point) }
        }
        guard let (mark, point) = open, !mark.label.isEmpty else { return }
        let resolved = context.resolve(Text(mark.label).font(bold).foregroundStyle(mark.tint))
        let measured = resolved.measure(in: CGSize(width: 220, height: 20))
        let pillWidth = measured.width + 14
        let above = point.y > 34
        let pill = CGRect(x: min(max(point.x - pillWidth / 2, 2), max(2, width - pillWidth - 2)),
                          y: above ? point.y - 32 : point.y + 14, width: pillWidth, height: measured.height + 7)
        context.fill(Path(roundedRect: pill, cornerRadius: pill.height / 2), with: .color(.black.opacity(0.86)))
        context.stroke(Path(roundedRect: pill, cornerRadius: pill.height / 2), with: .color(mark.tint.opacity(0.5)), lineWidth: 0.8)
        context.draw(resolved, at: CGPoint(x: pill.midX, y: pill.midY), anchor: .center)
    }
}

// MARK: - The crosshair

/// What follows the finger, and a pinned candle's card. Redrawn on every touch move, so it holds
/// only what moves.
private struct ChartCross: View {
    let scene: ChartScene
    let scrub: CGPoint?
    let pinnedTime: Double?

    var body: some View {
        Canvas(rendersAsynchronously: false) { context, size in
            #if DEBUG
            let began = CACurrentMediaTime()
            defer { if scrub != nil { ChartBench.shared.cross.add(CACurrentMediaTime() - began) } }
            #endif
            switch scene {
            case .line(let frame): if let scrub { line(frame, at: scrub, in: &context) }
            case .candles(let frame):
                frame.pin(pinnedTime)?.draw(in: &context)
                if let scrub { candles(frame, at: scrub, in: &context) }
            }
        }
    }

    private func line(_ frame: LineFrame, at scrub: CGPoint, in context: inout GraphicsContext) {
        let index = frame.nearest(scrub.x)
        let sample = frame.samples[index]
        let point = CGPoint(x: frame.xs[index], y: frame.axis.y(sample.close))
        let tint = frame.tint

        // The stretch already read, back at full strength over the plot that stepped back.
        var read = context
        read.clip(to: Path(CGRect(x: 0, y: 0, width: point.x, height: frame.size.height)))
        read.stroke(UpDownChart.curve(through: frame.points), with: .color(tint),
                    style: StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))

        var hair = Path()
        hair.move(to: CGPoint(x: point.x, y: 18))
        hair.addLine(to: CGPoint(x: point.x, y: frame.plot.maxY))
        context.stroke(hair, with: .color(.white.opacity(0.35)), lineWidth: 1)
        context.fill(Path(ellipseIn: CGRect(x: point.x - 9, y: point.y - 9, width: 18, height: 18)), with: .color(tint.opacity(0.25)))
        context.fill(Path(ellipseIn: CGRect(x: point.x - 5, y: point.y - 5, width: 10, height: 10)), with: .color(.black))
        context.fill(Path(ellipseIn: CGRect(x: point.x - 3.5, y: point.y - 3.5, width: 7, height: 7)), with: .color(tint))

        guard let time = sample.time else { return }
        let stamp = context.resolve(Text(TimeAxis.stamp(time, bar: frame.bar)).font(ChartPainter.bold).foregroundStyle(.white))
        let measured = stamp.measure(in: CGSize(width: 180, height: 20))
        let width = measured.width + 14
        let pill = CGRect(x: min(max(point.x - width / 2, 0), frame.size.width - width), y: 0, width: width, height: measured.height + 6)
        context.fill(Path(roundedRect: pill, cornerRadius: pill.height / 2), with: .color(Color(white: 0.2)))
        context.draw(stamp, at: CGPoint(x: pill.midX, y: pill.midY), anchor: .center)
    }

    private func candles(_ frame: CandleFrame, at scrub: CGPoint, in context: inout GraphicsContext) {
        let candle = frame.samples[frame.nearest(scrub.x)]
        let x = min(max(scrub.x, 0), frame.plotWidth)
        let y = min(max(scrub.y, 0), frame.priceHeight)
        var cross = Path()
        cross.move(to: CGPoint(x: x, y: 0))
        cross.addLine(to: CGPoint(x: x, y: frame.volumeBottom))
        cross.move(to: CGPoint(x: 0, y: y))
        cross.addLine(to: CGPoint(x: frame.plotWidth, y: y))
        context.stroke(cross, with: .color(.white.opacity(0.55)), style: StrokeStyle(lineWidth: 0.8, dash: [3, 3]))
        context.fill(Path(ellipseIn: CGRect(x: x - 3, y: y - 3, width: 6, height: 6)), with: .color(.white))

        ChartPainter.axisTag(PriceAxis.label(frame.axis.value(atY: y)), y: y, fill: Color(white: 0.3), ink: .white, frame: frame, in: &context)

        let tint = (candle.isRising ? DeskColor.rise : DeskColor.fall).color
        var words = "O \(PriceAxis.label(candle.open))  H \(PriceAxis.label(candle.high))  L \(PriceAxis.label(candle.low))  C \(PriceAxis.label(candle.close))"
        if candle.open > 0 { words += String(format: "  %+.2f%%", (candle.close - candle.open) / candle.open * 100) }
        let reading = context.resolve(Text(words).font(ChartPainter.label).foregroundStyle(tint))
        let size = reading.measure(in: CGSize(width: frame.size.width, height: 20))
        context.fill(Path(roundedRect: CGRect(x: 0, y: 0, width: min(size.width + 10, frame.plotWidth), height: size.height + 6), cornerRadius: 5),
                     with: .color(.black.opacity(0.78)))
        context.draw(reading, at: CGPoint(x: 5, y: 3), anchor: .topLeading)

        guard let time = candle.time else { return }
        let stamp = context.resolve(Text(TimeAxis.stamp(time, bar: frame.bar)).font(ChartPainter.bold).foregroundStyle(.white))
        let measured = stamp.measure(in: CGSize(width: 180, height: 20))
        let width = measured.width + 12
        let tag = CGRect(x: min(max(x - width / 2, 0), frame.plotWidth - width), y: frame.size.height - ChartScene.timeStrip,
                         width: width, height: ChartScene.timeStrip)
        context.fill(Path(roundedRect: tag, cornerRadius: 4), with: .color(Color(white: 0.3)))
        context.draw(stamp, at: CGPoint(x: tag.midX, y: tag.midY), anchor: .center)
    }
}

// MARK: - Furniture

/// The newest price on a line: a dot with a slow ring going out from it.
private struct LiveDot: View {
    let tint: Color
    @Environment(\.accessibilityReduceMotion) private var calm
    @State private var out = false

    var body: some View {
        ZStack {
            Circle().fill(tint.opacity(0.4)).frame(width: 9, height: 9)
                .scaleEffect(out ? 3.2 : 1).opacity(out ? 0 : 0.9)
            Circle().fill(Color.black).frame(width: 12, height: 12)
            Circle().fill(tint).frame(width: 8, height: 8)
        }
        .onAppear {
            guard !calm else { return }
            withAnimation(.easeOut(duration: 1.7).repeatForever(autoreverses: false)) { out = true }
        }
    }
}

/// Nothing to draw yet. Loading is a chart's own shape with light passing over it; empty says so.
private struct ChartPlaceholder: View {
    let loading: Bool
    let text: String
    @Environment(\.accessibilityReduceMotion) private var calm

    private static let shape: [CGFloat] = [0.62, 0.55, 0.6, 0.48, 0.52, 0.4, 0.46, 0.5, 0.38, 0.3, 0.36, 0.26, 0.33, 0.42, 0.34, 0.24, 0.28, 0.18]

    var body: some View {
        if loading {
            TimelineView(.animation(minimumInterval: 1 / 30, paused: calm)) { timeline in
                Canvas { context, size in
                    let points = Self.shape.enumerated().map { index, value in
                        CGPoint(x: size.width * CGFloat(index) / CGFloat(Self.shape.count - 1), y: size.height * (0.12 + value * 0.9))
                    }
                    let curve = UpDownChart.curve(through: points)
                    let phase = CGFloat(timeline.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.5) / 1.5)
                    let centre = size.width * (phase * 1.6 - 0.3)
                    context.stroke(curve, with: .linearGradient(
                        Gradient(colors: [.white.opacity(0.08), .white.opacity(0.34), .white.opacity(0.08)]),
                        startPoint: CGPoint(x: centre - size.width * 0.3, y: 0), endPoint: CGPoint(x: centre + size.width * 0.3, y: 0)),
                                   style: StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
                }
            }
            .accessibilityLabel("Loading chart")
        } else {
            VStack(spacing: 8) {
                Image(systemName: "chart.xyaxis.line").font(.system(size: 22, weight: .medium))
                Text(text).font(.system(size: 13, weight: .medium, design: .rounded)).multilineTextAlignment(.center)
            }
            .foregroundStyle(DeskColor.nightMuted.color)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }
}

/// A drag let go keeps moving and slows the way a scroll view does.
@MainActor
final class ChartCoaster {
    private var link: CADisplayLink?
    private var velocity: CGFloat = 0
    private var move: ((CGFloat) -> Bool)?
    private(set) var isGliding = false

    /// `move` is handed each frame's distance and says whether the chart could still go that way.
    func start(velocity: CGFloat, move: @escaping (CGFloat) -> Bool) {
        stop()
        guard abs(velocity) > 80 else { return }
        self.velocity = velocity
        self.move = move
        let link = CADisplayLink(target: self, selector: #selector(step))
        link.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 120, preferred: 120)
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    /// Runs `step` every frame with eased progress from 0 to 1.
    func glide(duration: Double, step: @escaping (Double) -> Void) {
        stop()
        let began = CACurrentMediaTime()
        move = { _ in
            let progress = min(1, (CACurrentMediaTime() - began) / duration)
            step(1 - pow(1 - progress, 3))
            return progress < 1
        }
        isGliding = true
        let link = CADisplayLink(target: self, selector: #selector(glideStep))
        link.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 120, preferred: 120)
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    @objc private func glideStep(_ link: CADisplayLink) {
        if move?(0) != true { stop() }
    }

    func stop() {
        link?.invalidate()
        link = nil
        move = nil
        isGliding = false
    }

    @objc private func step(_ link: CADisplayLink) {
        let elapsed = CGFloat(link.targetTimestamp - link.timestamp)
        velocity *= pow(0.998, elapsed * 1_000)
        guard abs(velocity) > 14, move?(velocity * elapsed) == true else { stop(); return }
    }
}

// MARK: - Gesture recognizers

/// A sideways drag, and only a sideways one: a touch that starts moving up or down fails at once,
/// so the page under the chart still scrolls and a sheet still pulls down. SwiftUI hangs the
/// recognizer on the screen's hosting view and hands it only the touches that land on the chart,
/// so over the chart it is recognised ahead of the swipe back from anywhere on the page; a
/// class-wide failure requirement would hold that swipe back everywhere, chart or not.
struct ChartDrag: UIGestureRecognizerRepresentable {
    enum Phase {
        case began(CGPoint)
        case moved(CGPoint, translation: CGFloat)
        case ended(velocity: CGFloat)
    }

    let onChange: (Phase) -> Void

    final class Sideways: UIPanGestureRecognizer {
        private var start: CGPoint?

        override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
            start = touches.first?.location(in: view)
            super.touchesBegan(touches, with: event)
            // The screen's edge belongs to the swipe back; `view` is the whole screen.
            if let start, start.x < 22 { state = .failed }
        }

        override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
            if state == .possible, let start, let now = touches.first?.location(in: view) {
                let across = abs(now.x - start.x), down = abs(now.y - start.y)
                if down > across, down > 3 { state = .failed; return }
            }
            super.touchesMoved(touches, with: event)
        }

    }

    func makeUIGestureRecognizer(context: Context) -> Sideways {
        let recognizer = Sideways()
        recognizer.maximumNumberOfTouches = 1
        return recognizer
    }

    func handleUIGestureRecognizerAction(_ recognizer: Sideways, context: Context) {
        let point = context.converter.localLocation
        switch recognizer.state {
        case .began: onChange(.began(point))
        case .changed: onChange(.moved(point, translation: context.converter.localTranslation?.x ?? 0))
        case .ended: onChange(.ended(velocity: context.converter.localVelocity?.x ?? 0))
        default: onChange(.ended(velocity: 0))
        }
    }
}

/// A tap or a double tap through UIKit: it cancels nothing, so a flick still scrolls the page.
struct ChartTouch: UIGestureRecognizerRepresentable {
    let taps: Int
    let onTap: (CGPoint) -> Void

    func makeUIGestureRecognizer(context: Context) -> UITapGestureRecognizer {
        let recognizer = UITapGestureRecognizer()
        recognizer.numberOfTapsRequired = taps
        recognizer.cancelsTouchesInView = false
        recognizer.delaysTouchesEnded = false
        return recognizer
    }

    func handleUIGestureRecognizerAction(_ recognizer: UITapGestureRecognizer, context: Context) {
        guard recognizer.state == .ended else { return }
        onTap(context.converter.localLocation)
    }
}

/// A two-finger pinch and where it is centred. Nil when the fingers lift.
struct ChartZoom: UIGestureRecognizerRepresentable {
    struct Change {
        let scale: Double
        let x: CGFloat
    }

    let onChange: (Change?) -> Void

    func makeUIGestureRecognizer(context: Context) -> UIPinchGestureRecognizer { UIPinchGestureRecognizer() }

    func handleUIGestureRecognizerAction(_ recognizer: UIPinchGestureRecognizer, context: Context) {
        switch recognizer.state {
        case .began, .changed: onChange(Change(scale: Double(recognizer.scale), x: context.converter.localLocation.x))
        default: onChange(nil)
        }
    }
}

// MARK: - Measuring

#if DEBUG
/// Draw times and frame pacing for a scripted scrub and pan, written where a test run can read
/// them. `-chart-bench` on launch.
@MainActor
final class ChartBench {
    static let shared = ChartBench()

    struct Tally {
        var total = 0.0, worst = 0.0, count = 0
        mutating func add(_ seconds: Double) { total += seconds; worst = max(worst, seconds); count += 1 }
        var text: String { count == 0 ? "none" : String(format: "avg %.3f ms, worst %.3f ms over %d", total / Double(count) * 1_000, worst * 1_000, count) }
    }

    var plot = Tally()
    var cross = Tally()
    private var ran = false

    static func run(chart: PriceChart, size: CGSize) async {
        guard !shared.ran else { return }
        shared.ran = true
        try? await Task.sleep(for: .seconds(2))
        var lines: [String] = []
        for panning in [false, true] {
            shared.plot = Tally()
            shared.cross = Tally()
            let steps = 360
            var stamps: [Double] = []
            for step in 0..<steps {
                chart.benchStep(step, of: steps, size: size, panning: panning)
                await withCheckedContinuation { continuation in
                    FrameWait.shared.next { stamp in
                        stamps.append(stamp)
                        continuation.resume()
                    }
                }
            }
            chart.benchEnd()
            let gaps = zip(stamps.dropFirst(), stamps).map { $0 - $1 }
            let seconds = (stamps.last ?? 0) - (stamps.first ?? 0)
            let slow = gaps.filter { $0 > 1.5 / Double(UIScreen.main.maximumFramesPerSecond) }.count
            lines.append(String(format: "%@ (%@): %d frames in %.2f s = %.1f fps, %d slow frames, screen %d Hz",
                                panning ? "pan" : "scrub", chart.mode.rawValue, gaps.count, seconds,
                                seconds > 0 ? Double(gaps.count) / seconds : 0, slow, UIScreen.main.maximumFramesPerSecond))
            lines.append("  plot draw: \(shared.plot.text)")
            lines.append("  crosshair draw: \(shared.cross.text)")
        }
        let text = lines.joined(separator: "\n")
        print(text)
        try? text.write(to: FileManager.default.temporaryDirectory.appendingPathComponent("chart-bench-\(chart.mode.rawValue).txt"),
                        atomically: true, encoding: .utf8)
    }
}

@MainActor
private final class FrameWait {
    static let shared = FrameWait()
    private var link: CADisplayLink?
    private var waiting: ((Double) -> Void)?

    func next(_ done: @escaping (Double) -> Void) {
        waiting = done
        if link == nil {
            let link = CADisplayLink(target: self, selector: #selector(tick))
            link.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 120, preferred: 120)
            link.add(to: .main, forMode: .common)
            self.link = link
        }
    }

    @objc private func tick(_ link: CADisplayLink) {
        let done = waiting
        waiting = nil
        if done == nil { link.invalidate(); self.link = nil }
        done?(link.timestamp)
    }
}
#endif
