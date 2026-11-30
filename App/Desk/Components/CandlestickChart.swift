import DeskUI
import SwiftUI

struct PriceGuide: Identifiable, Hashable {
    let label: String
    let value: Double
    let text: String
    let tint: Color

    var id: String { label }
}

/// A moment on the chart: a buy, a sell, or a note. It sits at its time, on its own price if it
/// has one and on the price at that time if not. Tapping it shows its label and tells the page.
struct ChartMark: Identifiable, Hashable {
    enum Kind: Hashable {
        case buy, sell, note

        var glyph: String {
            switch self {
            case .buy: "B"
            case .sell: "S"
            case .note: "+"
            }
        }
    }

    let time: Double
    var price: Double? = nil
    let label: String
    let tint: Color
    var kind: Kind = .note

    var id: String { "\(kind)|\(time)|\(label)" }

    static func buy(time: Double, price: Double? = nil, label: String) -> ChartMark {
        ChartMark(time: time, price: price, label: label, tint: DeskColor.rise.color, kind: .buy)
    }

    static func sell(time: Double, price: Double? = nil, label: String) -> ChartMark {
        ChartMark(time: time, price: price, label: label, tint: DeskColor.fall.color, kind: .sell)
    }
}

/// The chart in whichever mode the person last chose, for pages that hand it candles and nothing
/// else. Pages with their own range control use `PriceChart` directly.
struct CandlestickChart: View {
    let candles: [ChartCandle]
    var guides: [PriceGuide]
    var marks: [ChartMark]
    var onMark: ((ChartMark) -> Void)?
    var onScrub: ((Bool) -> Void)?
    @ChartModeChoice(default: .candles) private var mode

    init(candles: [ChartCandle], guides: [PriceGuide] = [], marks: [ChartMark] = [],
         onScrub: ((Bool) -> Void)? = nil, onMark: ((ChartMark) -> Void)? = nil) {
        self.candles = candles
        self.guides = guides
        self.marks = marks
        self.onMark = onMark
        self.onScrub = onScrub
    }

    var body: some View {
        PriceChart(candles: candles, mode: mode, guides: guides, marks: marks, loading: candles.isEmpty,
                   onScrub: onScrub, onMark: onMark)
    }
}

extension MarketModel.Candle {
    /// The venue's integers, scaled for drawing only.
    func chartCandle(scale: Double) -> ChartCandle {
        ChartCandle(
            open: Double(o) / scale, high: Double(h) / scale,
            low: Double(l) / scale, close: Double(c) / scale,
            volume: Double(v), time: t > 100_000_000_000 ? Double(t) / 1_000 : Double(t))
    }
}

struct CandleIntervalRail: View {
    let market: MarketModel

    /// Only resolutions Perpl serves: 60, 300, 900, 1,800, 3,600, 7,200, 14,400, 28,800,
    /// 43,200 and 86,400 seconds. It answers 180 with a 400, which read as an empty chart.
    static let intervals = [(60, "1m"), (300, "5m"), (900, "15m"), (1_800, "30m"),
                            (3_600, "1H"), (7_200, "2H"), (14_400, "4H"), (86_400, "1D")]

    var body: some View {
        HStack {
            ForEach(Self.intervals, id: \.0) { seconds, label in
                let selected = market.candleIntervalSeconds == seconds
                Button { market.selectCandleInterval(seconds) } label: {
                    Text(label)
                        .foregroundStyle(selected ? DeskColor.nightText.color : DeskColor.nightMuted.color)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 8)
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .modifier(SelectedIntervalGlass(selected: selected))
            }
        }
        .font(.system(size: 13, weight: .bold, design: .rounded))
    }
}

struct SelectedIntervalGlass: ViewModifier {
    let selected: Bool

    func body(content: Content) -> some View {
        if selected { content.deskGlass(in: Capsule()) } else { content }
    }
}

/// Hold, then slide, to read candles. UIKit's long press rather than SwiftUI's: it fails the moment
/// a finger moves before the hold completes, so a flick that starts on the chart still scrolls the
/// page or drags its sheet down. SwiftUI's sequenced long press held every touch on the chart.
struct ScrubPress: UIGestureRecognizerRepresentable {
    var minimumDuration: TimeInterval = 0.18
    let onChange: (CGPoint?) -> Void

    func makeUIGestureRecognizer(context: Context) -> UILongPressGestureRecognizer {
        let recognizer = UILongPressGestureRecognizer()
        recognizer.minimumPressDuration = minimumDuration
        return recognizer
    }

    func handleUIGestureRecognizerAction(_ recognizer: UILongPressGestureRecognizer, context: Context) {
        switch recognizer.state {
        case .began, .changed: onChange(context.converter.localLocation)
        default: onChange(nil)
        }
    }
}

/// One candle's reading, held on the chart: a marker through the candle and a card beside it.
/// The card is measured with UIKit so a tap can be tested against it outside a draw pass.
struct CandlePin {
    static let stamp: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateFormat = "d MMM HH:mm"
        return formatter
    }()

    private static let font: UIFont = {
        let base = UIFont.monospacedDigitSystemFont(ofSize: 10, weight: .semibold)
        return UIFont(descriptor: base.fontDescriptor.withDesign(.rounded) ?? base.fontDescriptor, size: 10)
    }()

    let x: CGFloat
    let plot: CGRect
    let card: CGRect
    private let body: String
    private let delta: String
    private let rising: Bool

    init(candle: ChartCandle, x: CGFloat, anchorY: CGFloat, plot: CGRect) {
        var lines: [String] = []
        if let time = candle.time { lines.append(Self.stamp.string(from: Date(timeIntervalSince1970: time))) }
        lines.append("O \(PriceAxis.label(candle.open))   H \(PriceAxis.label(candle.high))")
        lines.append("L \(PriceAxis.label(candle.low))   C \(PriceAxis.label(candle.close))")
        body = lines.joined(separator: "\n")
        let percent = candle.open > 0 ? (candle.close - candle.open) / candle.open * 100 : 0
        rising = percent >= 0
        delta = String(format: "%@%.2f%%", rising ? "+" : Direction.minus, abs(percent))

        let bodySize = Self.measure(body)
        let deltaSize = Self.measure(delta)
        let size = CGSize(width: max(bodySize.width, deltaSize.width) + 16,
                          height: bodySize.height + deltaSize.height + 16)
        var origin = CGPoint(x: x + 12, y: anchorY - size.height / 2)
        if origin.x + size.width > plot.maxX - 2 { origin.x = x - 12 - size.width }
        origin.x = max(origin.x, 2)
        origin.y = min(max(origin.y, plot.minY + 2), plot.maxY - size.height - 2)
        card = CGRect(origin: origin, size: size)
        self.x = x
        self.plot = plot
    }

    func draw(in context: inout GraphicsContext) {
        var marker = Path()
        marker.move(to: CGPoint(x: x, y: plot.minY))
        marker.addLine(to: CGPoint(x: x, y: plot.maxY))
        context.stroke(marker, with: .color(DeskColor.identity.color.opacity(0.8)), lineWidth: 1)
        context.fill(Path(roundedRect: card, cornerRadius: 8), with: .color(Color(white: 0.12).opacity(0.96)))
        context.stroke(Path(roundedRect: card, cornerRadius: 8), with: .color(DeskColor.identity.color.opacity(0.5)), lineWidth: 0.8)
        let font = Font(Self.font)
        context.draw(Text(body).font(font).foregroundStyle(.white),
                     at: CGPoint(x: card.minX + 8, y: card.minY + 8), anchor: .topLeading)
        context.draw(Text(delta).font(font).foregroundStyle(rising ? DeskColor.rise.color : DeskColor.fall.color),
                     at: CGPoint(x: card.minX + 8, y: card.maxY - 8), anchor: .bottomLeading)
    }

    private static func measure(_ text: String) -> CGSize {
        (text as NSString).boundingRect(
            with: CGSize(width: 240, height: 120), options: [.usesLineFragmentOrigin],
            attributes: [.font: font], context: nil).size
    }

}
