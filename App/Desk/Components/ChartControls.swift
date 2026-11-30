import DeskUI
import SwiftUI

/// The chart mode the person chose, shared by every chart. Until they choose, each page falls back
/// to its own default: a line for a coin, candles for a perp.
@propertyWrapper
struct ChartModeChoice: DynamicProperty {
    @AppStorage(ChartMode.storageKey) private var stored = ""
    private let fallback: ChartMode

    init(default fallback: ChartMode) { self.fallback = fallback }

    var wrappedValue: ChartMode {
        get { ChartMode(rawValue: stored) ?? fallback }
        nonmutating set { stored = newValue.rawValue }
    }

    var projectedValue: Binding<ChartMode> {
        Binding(get: { wrappedValue }, set: { wrappedValue = $0 })
    }
}

/// One stretch of history a chart can show. It is the same data in both modes: a line names it by
/// the time it covers, candles by the size of one bar, so switching mode never fetches anything.
struct ChartSeries: Identifiable, Hashable {
    /// What the data source calls the bar.
    let id: String
    /// What a line calls it: "1D".
    let range: String
    /// What candles call it: "15m".
    let bar: String
    /// How many bars make up the range.
    let span: Int
    /// How many bars to ask for, so candles have history to pan back through.
    let load: Int

    func label(_ mode: ChartMode) -> String { mode == .line ? range : bar }

    #if DEBUG
    /// `-chart-range 1W` on launch: the range a screenshot run asks for, by either of its names.
    static func rehearsed(in catalog: [ChartSeries]) -> ChartSeries? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "-chart-range"), arguments.indices.contains(index + 1) else { return nil }
        return catalog.first { $0.range == arguments[index + 1] || $0.bar == arguments[index + 1] }
    }
    #endif

    /// The move across the range, in percent, from the candles that make it up.
    func change(_ candles: [ChartCandle]) -> Double? {
        let within = candles.suffix(span)
        guard let first = within.first, let last = within.last, within.count > 1 else { return nil }
        let open = first.open > 0 ? first.open : first.close
        return open > 0 ? (last.close - open) / open * 100 : nil
    }
}

/// The row under a chart: the ranges, the rarer ones behind a menu, and the line or candles switch.
struct ChartRail: View {
    let series: [ChartSeries]
    var more: [ChartSeries] = []
    let selection: String
    @Binding var mode: ChartMode
    let onSelect: (ChartSeries) -> Void

    private var extra: ChartSeries? { more.first { $0.id == selection } }

    var body: some View {
        HStack(spacing: 6) {
            HStack(spacing: 0) {
                ForEach(series) { item in chip(item, selected: item.id == selection) }
                if !more.isEmpty {
                    Menu {
                        ForEach(more) { item in
                            Button { pick(item) } label: {
                                if item.id == selection { Label(item.label(mode), systemImage: "checkmark") } else { Text(item.label(mode)) }
                            }
                        }
                    } label: {
                        Group {
                            if let extra {
                                HStack(spacing: 2) {
                                    Text(extra.label(mode)).lineLimit(1).fixedSize()
                                    Image(systemName: "chevron.down").font(.system(size: 8, weight: .heavy))
                                }
                            } else {
                                Image(systemName: "ellipsis").font(.system(size: 13, weight: .heavy)).frame(height: 16)
                            }
                        }
                        .foregroundStyle(extra == nil ? DeskColor.nightMuted.color : DeskColor.nightText.color)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 8)
                        .contentShape(Capsule())
                    }
                    .modifier(SelectedIntervalGlass(selected: extra != nil))
                    .accessibilityLabel("More ranges")
                }
            }
            .font(.system(size: 13, weight: .bold, design: .rounded))
            ChartModeToggle(mode: $mode)
        }
    }

    private func chip(_ item: ChartSeries, selected: Bool) -> some View {
        Button { pick(item) } label: {
            Text(item.label(mode))
                .lineLimit(1)
                .fixedSize()
                .foregroundStyle(selected ? DeskColor.nightText.color : DeskColor.nightMuted.color)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 8)
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .modifier(SelectedIntervalGlass(selected: selected))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func pick(_ item: ChartSeries) {
        guard item.id != selection else { return }
        Haptics.selection()
        onSelect(item)
    }
}

/// Line or candles, as two small drawings of each.
struct ChartModeToggle: View {
    @Binding var mode: ChartMode
    @Namespace private var space

    var body: some View {
        HStack(spacing: 0) {
            ForEach(ChartMode.allCases) { item in
                Button {
                    guard mode != item else { return }
                    Haptics.selection()
                    withAnimation(.snappy(duration: 0.22)) { mode = item }
                } label: {
                    ChartModeGlyph(mode: item)
                        .stroke(mode == item ? DeskColor.nightText.color : DeskColor.nightMuted.color,
                                style: StrokeStyle(lineWidth: 1.7, lineCap: .round, lineJoin: .round))
                        .frame(width: 18, height: 14)
                        .frame(width: 36, height: 30)
                        .background {
                            if mode == item {
                                Capsule().fill(Color.white.opacity(0.14)).matchedGeometryEffect(id: "mode", in: space)
                            }
                        }
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(item == .line ? "Line chart" : "Candlestick chart")
                .accessibilityAddTraits(mode == item ? .isSelected : [])
            }
        }
        .padding(2)
        .background(Color.white.opacity(0.07), in: Capsule())
    }
}

private struct ChartModeGlyph: Shape {
    let mode: ChartMode

    func path(in rect: CGRect) -> Path {
        var path = Path()
        func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: rect.minX + rect.width * x, y: rect.minY + rect.height * y) }
        switch mode {
        case .line:
            path.move(to: point(0, 0.82))
            path.addLine(to: point(0.3, 0.38))
            path.addLine(to: point(0.56, 0.66))
            path.addLine(to: point(1, 0.1))
        case .candles:
            for (x, top, bottom, high, low) in [(0.18, 0.42, 0.86, 0.2, 1.0), (0.82, 0.14, 0.6, 0.0, 0.82)] as [(CGFloat, CGFloat, CGFloat, CGFloat, CGFloat)] {
                path.move(to: point(x, high))
                path.addLine(to: point(x, top))
                path.move(to: point(x, bottom))
                path.addLine(to: point(x, low))
                path.addRoundedRect(in: CGRect(x: rect.minX + rect.width * x - 2.6, y: rect.minY + rect.height * top,
                                               width: 5.2, height: rect.height * (bottom - top)), cornerSize: CGSize(width: 1.2, height: 1.2))
            }
        }
        return path
    }
}

extension ChartReadout.Reading {
    /// When the reading is from, to the minute inside a day's bars and to the day beyond.
    var stamp: String? { time.map { TimeAxis.stamp($0, bar: bar) } }
}
