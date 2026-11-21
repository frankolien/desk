import DeskUI
import SwiftUI
import UIKit

// MARK: - First time on perps

extension View {
    /// Shows the perps intro the first time any perp market is opened, then never again.
    func perpsIntro() -> some View { modifier(PerpsIntroGate()) }
}

private struct PerpsIntroGate: ViewModifier {
    @AppStorage("desk.perpsIntro.seen") private var seen = false
    @State private var showing = false

    func body(content: Content) -> some View {
        content
            .task {
                var due = !seen
                #if DEBUG
                if ProcessInfo.processInfo.arguments.contains("-perps-intro") { due = true }
                #endif
                guard due else { return }
                try? await Task.sleep(for: .milliseconds(350))
                showing = true
            }
            .sheet(isPresented: $showing, onDismiss: { seen = true }) {
                PerpsIntroSheet { showing = false }
            }
    }
}

/// Five pages on what leverage is: a long, a short, what it can make, how it's lost, and what
/// Desk offers. Every chart draws itself and every number counts as it does.
struct PerpsIntroSheet: View {
    let done: () -> Void
    @State private var page = 0
    #if DEBUG
    private let start = ProcessInfo.processInfo.arguments.firstIndex(of: "-perps-intro-page")
        .flatMap { Int(ProcessInfo.processInfo.arguments[$0 + 1]) }
    #endif

    private static let pages = 5

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Spacer()
                Button(action: done) {
                    Image(systemName: "xmark")
                        .font(.system(size: 15, weight: .bold))
                        .frame(width: 40, height: 40)
                        .contentShape(Circle())
                }
                .buttonStyle(DeskPressStyle())
                .deskGlass(interactive: true, in: Circle())
                .accessibilityLabel("Close")
            }
            .padding(.horizontal, 18)
            .padding(.top, 16)

            TabView(selection: $page) {
                IntroChartPage(kind: .long, active: page == 0).tag(0)
                IntroChartPage(kind: .short, active: page == 1).tag(1)
                IntroCalculatorPage(active: page == 2).tag(2)
                IntroChartPage(kind: .liquidation, active: page == 3).tag(3)
                IntroSummaryPage(active: page == 4).tag(4)
            }
            .tabViewStyle(.page(indexDisplayMode: .never))

            HStack(spacing: 7) {
                ForEach(0..<Self.pages, id: \.self) { index in
                    Capsule()
                        .fill(index == page ? DeskColor.nightText.color : Color.white.opacity(0.22))
                        .frame(width: index == page ? 18 : 7, height: 7)
                }
            }
            .animation(.snappy, value: page)
            .padding(.bottom, 18)

            Button {
                Haptics.selection()
                if page == Self.pages - 1 { done() } else { withAnimation(.snappy) { page += 1 } }
            } label: {
                Text(page == Self.pages - 1 ? "Let's go" : "Next")
                    .font(.system(size: 17, weight: .bold, design: .rounded))
                    .frame(maxWidth: .infinity)
            }
            .deskGlassAction()
            .padding(.horizontal, 20)

            Text("Leverage can lose everything you put in. Examples are illustrative, not advice.")
                .font(.system(size: 11, weight: .medium, design: .rounded))
                .foregroundStyle(DeskColor.nightMuted.color)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 30)
                .padding(.top, 10)
                .padding(.bottom, 6)
        }
        .foregroundStyle(DeskColor.nightText.color)
        .background(DeskColor.night.color.ignoresSafeArea())
        .preferredColorScheme(.dark)
        .presentationDetents([.large])
        .presentationDragIndicator(.hidden)
        #if DEBUG
        .onAppear { if let start { page = start } }
        #endif
    }
}

// MARK: - The chart pages

/// A long, a short, or a long running into its liquidation, drawn over three and a half seconds
/// with the money it makes or loses counting above it.
private struct IntroChartPage: View {
    enum Kind { case long, short, liquidation }
    let kind: Kind
    let active: Bool
    @State private var began = Date.now

    private static let duration = 3.6
    /// A $100 trade at 20x: every 1% the price moves is $20.
    private static let stake = 100.0
    private static let leverage = 20.0

    private var points: [Double] {
        switch kind {
        case .long: IntroSeries.make(seed: 7, from: 0.34, to: 0.86, wiggle: 0.07, dip: 0.45)
        case .short: IntroSeries.make(seed: 19, from: 0.72, to: 0.18, wiggle: 0.07, dip: 0.5)
        case .liquidation: IntroSeries.make(seed: 3, from: 0.76, to: 0.2, wiggle: 0.05, dip: 0.3, floor: 0.2)
        }
    }

    /// Where the trade was opened, on the chart's 0 to 1 scale.
    private var entry: Double { points.first ?? 0.5 }
    /// How much the price moves per unit of chart height: the liquidation page is scaled so the
    /// drop to its line is exactly the 5% that wipes out a 20x long.
    private var span: Double { kind == .liquidation ? 0.05 / (0.76 - 0.2) : 0.06 }
    private var isLong: Bool { kind != .short }

    var body: some View {
        VStack(spacing: 0) {
            TimelineView(.animation(paused: !active)) { context in
                let progress = min(1, max(0, context.date.timeIntervalSince(began) / Self.duration))
                let y = IntroSeries.value(points, at: progress)
                let move = (y - entry) * span * (isLong ? 1 : -1)
                let tint = move >= 0 ? DeskColor.rise.color : DeskColor.fall.color
                VStack(spacing: 18) {
                    Group {
                        if kind == .liquidation {
                            let lost = max(-1, move * Self.leverage)
                            Text((lost < 0 ? "−" : "+") + String(format: "%.0f%%", abs(lost * 100)))
                        } else {
                            Text(Self.dollars(move * Self.leverage * Self.stake))
                        }
                    }
                    .font(.system(size: 46, weight: .bold, design: .rounded).monospacedDigit())
                    .foregroundStyle(tint)
                    .frame(height: 56)

                    IntroChart(points: points, progress: progress, tint: tint,
                               guide: entry, guideLabel: isLong ? "LONG" : "SHORT",
                               danger: kind == .liquidation ? 0.2 : nil)
                        .frame(height: 230)
                }
            }
            .padding(.top, 8)

            Spacer(minLength: 16)
            VStack(spacing: 10) {
                Text(title)
                    .font(.system(size: 26, weight: .bold, design: .rounded))
                Text(subtitle)
                    .font(.system(size: 16, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 28)
            Spacer(minLength: 16)
        }
        .onChange(of: active, initial: true) { _, now in if now { began = .now } }
    }

    private var title: String {
        switch kind {
        case .long: "Long: win when it rises"
        case .short: "Short: win when it falls"
        case .liquidation: "Watch the liquidation line"
        }
    }

    private var subtitle: String {
        switch kind {
        case .long: "Go long when you think the price is going up. Leverage multiplies the move: at 20x, a 1% rise is 20% on your money."
        case .short: "Go short when you think the price is going down. Every 1% it falls pays you, the same way a rise pays a long."
        case .liquidation: "Leverage works both ways. At 20x, a 5% move against you takes everything you put in, and the trade closes on its own."
        }
    }

    static func dollars(_ value: Double) -> String {
        (value < 0 ? "−$" : "+$") + String(format: "%.2f", abs(value))
    }
}

/// A made-up price path for the intro: a drift from `from` to `to` with steady wiggles and one
/// dip against the move, the same every time (seeded), so the story reads the same.
enum IntroSeries {
    static func make(seed: UInt64, from: Double, to: Double, wiggle: Double, dip: Double, floor: Double = 0.04, count: Int = 64) -> [Double] {
        var state = seed &* 6364136223846793005 &+ 1442695040888963407
        func next() -> Double {
            state = state &* 6364136223846793005 &+ 1442695040888963407
            return Double(state >> 33) / Double(1 << 31) - 0.5
        }
        var points: [Double] = []
        var noise = 0.0
        for index in 0..<count {
            let t = Double(index) / Double(count - 1)
            noise = noise * 0.72 + next() * wiggle
            // One pull against the trade around `dip`, so the drawing has a scare in it.
            let scare = -0.12 * (to - from) / abs(to - from + 0.0001) * exp(-pow((t - dip) / 0.07, 2))
            let base = from + (to - from) * (t * t * (3 - 2 * t))
            let fade = min(1, t * 6) * min(1, (1 - t) * 6)
            points.append(min(0.96, max(floor, base + (noise + scare) * fade)))
        }
        points[count - 1] = to
        return points
    }

    /// The path's height `progress` of the way along, between its points.
    static func value(_ points: [Double], at progress: Double) -> Double {
        guard points.count > 1 else { return points.first ?? 0 }
        let position = progress * Double(points.count - 1)
        let index = min(points.count - 2, Int(position))
        let fraction = position - Double(index)
        return points[index] + (points[index + 1] - points[index]) * fraction
    }
}

/// A line that draws itself left to right, its fill following, a glowing dot at its head, a
/// dashed line where the trade opened and, for the liquidation page, a red one where it ends.
private struct IntroChart: View {
    let points: [Double]
    let progress: Double
    let tint: Color
    let guide: Double
    let guideLabel: String
    var danger: Double? = nil

    var body: some View {
        GeometryReader { geometry in
            let width = geometry.size.width, height = geometry.size.height
            // The line stops short of the right edge, where the level labels sit.
            let drawn = drawnPoints(width: width * 0.8, height: height)
            let head = drawn.last ?? .zero
            ZStack(alignment: .topLeading) {
                level(guide, label: guideLabel, color: DeskColor.nightMuted.color, width: width, height: height)
                if let danger { level(danger, label: "LIQ. PRICE", color: DeskColor.fall.color, width: width, height: height) }
                Path { path in
                    guard let first = drawn.first else { return }
                    path.move(to: CGPoint(x: first.x, y: height))
                    for point in drawn { path.addLine(to: point) }
                    path.addLine(to: CGPoint(x: head.x, y: height))
                    path.closeSubpath()
                }
                .fill(LinearGradient(colors: [tint.opacity(0.32), tint.opacity(0)], startPoint: .top, endPoint: .bottom))
                Path { path in path.addLines(drawn) }
                    .stroke(tint, style: StrokeStyle(lineWidth: 2.6, lineCap: .round, lineJoin: .round))
                Circle()
                    .fill(tint)
                    .frame(width: 11, height: 11)
                    .background(Circle().fill(tint.opacity(0.3)).frame(width: 26, height: 26))
                    .position(head)
            }
        }
        .padding(.horizontal, 6)
    }

    private func drawnPoints(width: CGFloat, height: CGFloat) -> [CGPoint] {
        let count = points.count
        let position = progress * Double(count - 1)
        let whole = Int(position)
        var drawn = (0...min(whole, count - 1)).map { CGPoint(x: width * Double($0) / Double(count - 1), y: height * (1 - points[$0])) }
        if whole < count - 1 {
            let x = width * position / Double(count - 1)
            drawn.append(CGPoint(x: x, y: height * (1 - IntroSeries.value(points, at: progress))))
        }
        return drawn
    }

    private func level(_ value: Double, label: String, color: Color, width: CGFloat, height: CGFloat) -> some View {
        let y = height * (1 - value)
        return ZStack(alignment: .trailing) {
            Path { path in
                path.move(to: CGPoint(x: 0, y: y))
                path.addLine(to: CGPoint(x: width, y: y))
            }
            .stroke(color.opacity(0.7), style: StrokeStyle(lineWidth: 1, dash: [4, 4]))
            Text(label)
                .font(.system(size: 10, weight: .heavy, design: .rounded))
                .foregroundStyle(color)
                .padding(.horizontal, 7)
                .frame(height: 20)
                .background(DeskColor.night.color, in: Capsule())
                .overlay(Capsule().stroke(color.opacity(0.6), lineWidth: 1))
                .position(x: width - 34, y: y)
        }
    }
}

// MARK: - What it can make

/// "$10 → $X": a trade's side, stake, leverage and price move, worked out as they change, with
/// what the same move the other way would cost.
private struct IntroCalculatorPage: View {
    let active: Bool
    @State private var long = true
    @State private var stake = 10.0
    @State private var leverage = 2.0
    @State private var move = 0.10
    @State private var played = false

    private static let maximum = 50.0
    private static let stakes: [Double] = [10, 25, 100]
    private static let moves: [Double] = [0.01, 0.02, 0.05, 0.10]

    private var whole: Int { Int(leverage.rounded()) }
    private var result: Double { max(0, stake * (1 + Double(whole) * move)) }
    /// How far against the trade wipes it out: the whole stake, before fees.
    private var wipeout: Double { 1 / Double(whole) }

    var body: some View {
        VStack(spacing: 0) {
            Text("What can it make?")
                .font(.system(size: 17, weight: .semibold, design: .rounded))
                .padding(.top, 2)
            HStack(spacing: 10) {
                Text("$\(Int(stake))").foregroundStyle(DeskColor.nightMuted.color)
                Image(systemName: "arrow.right").font(.system(size: 26, weight: .bold)).foregroundStyle(DeskColor.nightMuted.color)
                Text(Self.money(result)).foregroundStyle(DeskColor.rise.color)
                    .contentTransition(.numericText(value: result))
            }
            .font(.system(size: 44, weight: .bold, design: .rounded).monospacedDigit())
            .lineLimit(1)
            .minimumScaleFactor(0.6)
            .padding(.top, 14)
            .animation(.snappy(duration: 0.25), value: result)

            Text("The more you borrow, the bigger the win, and the smaller the move that wipes you out.")
                .font(.system(size: 15, weight: .medium, design: .rounded))
                .foregroundStyle(DeskColor.nightMuted.color)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 26)
                .padding(.top, 8)

            VStack(spacing: 14) {
                row("Trade") {
                    Menu {
                        Button("Long") { long = true }
                        Button("Short") { long = false }
                    } label: { Label(long ? "Long" : "Short", systemImage: "arrow.left.arrow.right").labelStyle(TrailingIcon()) }
                }
                row("Amount") {
                    Menu {
                        ForEach(Self.stakes, id: \.self) { value in Button("$\(Int(value))") { stake = value } }
                    } label: { Label(String(format: "$%.2f", stake), systemImage: "chevron.down").labelStyle(TrailingIcon()) }
                }
                row("Leverage") { Text("\(whole)x").contentTransition(.numericText(value: Double(whole))) }
                row("Price move") {
                    Menu {
                        ForEach(Self.moves, id: \.self) { value in
                            Button(String(format: "%@%.0f%%", long ? "+" : "−", value * 100)) { move = value }
                        }
                    } label: {
                        Label(String(format: "%@%.0f%%", long ? "+" : "−", move * 100), systemImage: "chevron.down")
                            .labelStyle(TrailingIcon())
                            .foregroundStyle(long ? DeskColor.rise.color : DeskColor.fall.color)
                    }
                }
            }
            .font(.system(size: 16, weight: .semibold, design: .rounded).monospacedDigit())
            .tint(DeskColor.nightText.color)
            .padding(.horizontal, 24)
            .padding(.top, 22)

            Spacer(minLength: 12)

            HStack {
                stepper("minus") { leverage = max(2, Double(whole - 1)) }
                Spacer()
                Text("\(whole)x")
                    .font(.system(size: 46, weight: .bold, design: .rounded).monospacedDigit())
                    .contentTransition(.numericText(value: Double(whole)))
                    .animation(.snappy(duration: 0.2), value: whole)
                Spacer()
                stepper("plus") { leverage = min(Self.maximum, Double(whole + 1)) }
            }
            .padding(.horizontal, 24)

            LeverageScale(leverage: $leverage, maximum: Self.maximum)
                .padding(.horizontal, 24)
                .padding(.top, 10)

            Text(String(format: "Wiped out if it moves %@%% the other way.", Self.percent(wipeout * 100)))
                .font(.system(size: 13, weight: .semibold, design: .rounded).monospacedDigit())
                .foregroundStyle(leverage >= 20 ? DeskColor.fall.color : DeskColor.nightMuted.color)
                .padding(.top, 12)
            Spacer(minLength: 8)
        }
        .onChange(of: active, initial: true) { _, now in
            guard now, !played else { return }
            played = true
            // Run the leverage up once, so the numbers roll before anyone touches them.
            Task {
                for step in [3.0, 5, 8, 12, 16, 20, 25] {
                    try? await Task.sleep(for: .milliseconds(170))
                    withAnimation(.snappy(duration: 0.2)) { leverage = step }
                }
            }
        }
        .onChange(of: whole) { Haptics.selection() }
    }

    private func row<Value: View>(_ title: String, @ViewBuilder value: () -> Value) -> some View {
        HStack {
            Text(title).foregroundStyle(DeskColor.nightText.color)
            Spacer()
            value()
        }
    }

    private func stepper(_ symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 16, weight: .bold))
                .frame(width: 64, height: 40)
                .contentShape(Capsule())
        }
        .buttonStyle(DeskPressStyle())
        .deskGlass(interactive: true, in: Capsule())
    }

    static func money(_ value: Double) -> String {
        value >= 1_000 ? "$" + value.formatted(.number.precision(.fractionLength(0))) : String(format: "$%.2f", value)
    }

    static func percent(_ value: Double) -> String {
        value < 10 ? String(format: "%.1f", value) : String(format: "%.0f", value)
    }
}

private struct TrailingIcon: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 6) {
            configuration.title
            configuration.icon.font(.system(size: 12, weight: .bold)).foregroundStyle(DeskColor.nightMuted.color)
        }
    }
}

/// A leverage slider on a log scale, so 2x to 10x get as much room as 10x to 50x, with stops
/// marked. The track turns from gold to red as it climbs.
private struct LeverageScale: View {
    @Binding var leverage: Double
    let maximum: Double
    private let stops: [Double] = [2, 5, 10, 25, 50]

    private func position(_ value: Double) -> Double { log(value / 2) / log(maximum / 2) }
    private func value(_ position: Double) -> Double { 2 * pow(maximum / 2, min(1, max(0, position))) }

    var body: some View {
        VStack(spacing: 8) {
            GeometryReader { geometry in
                let width = geometry.size.width
                let at = position(leverage) * width
                let hot = leverage >= 20 ? DeskColor.fall.color : DeskColor.action.color
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.white.opacity(0.12)).frame(height: 8)
                    Capsule().fill(LinearGradient(colors: [DeskColor.action.color, hot], startPoint: .leading, endPoint: .trailing))
                        .frame(width: max(8, at), height: 8)
                    ForEach(stops.dropFirst().dropLast(), id: \.self) { stop in
                        Rectangle().fill(Color.white.opacity(0.35)).frame(width: 1.5, height: 14).offset(x: position(stop) * width)
                    }
                    Circle()
                        .fill(hot)
                        .frame(width: 26, height: 26)
                        .overlay(Circle().stroke(Color.white.opacity(0.85), lineWidth: 2))
                        .shadow(color: hot.opacity(0.5), radius: 8)
                        .offset(x: at - 13)
                }
                .frame(height: 28)
                .contentShape(Rectangle())
                .gesture(DragGesture(minimumDistance: 0).onChanged { drag in
                    leverage = value(drag.location.x / width).rounded()
                })
            }
            .frame(height: 28)
            GeometryReader { geometry in
                ForEach(stops, id: \.self) { stop in
                    Text("\(Int(stop))x")
                        .font(.system(size: 12, weight: .semibold, design: .rounded))
                        .foregroundStyle(DeskColor.nightMuted.color)
                        .fixedSize()
                        .position(x: min(geometry.size.width - 12, max(10, position(stop) * geometry.size.width)), y: 8)
                }
            }
            .frame(height: 16)
        }
        .accessibilityElement()
        .accessibilityLabel("Leverage")
        .accessibilityValue("\(Int(leverage))x")
        .accessibilityAdjustableAction { direction in
            leverage = direction == .increment ? min(maximum, leverage + 1) : max(2, leverage - 1)
        }
    }
}

// MARK: - The short version

/// The three things to remember, plainly, and nothing else.
private struct IntroSummaryPage: View {
    let active: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Spacer(minLength: 20)
            Text("The short version")
                .font(.system(size: 30, weight: .bold, design: .rounded))
                .padding(.bottom, 30)
            VStack(alignment: .leading, spacing: 26) {
                point("arrow.up.right", DeskColor.rise.color, "Long wins when it goes up", "Short wins when it goes down.")
                point("multiply", DeskColor.nightText.color, "Leverage multiplies both ways", "At 10x, a 1% move is 10% of your money, up or down.")
                point("xmark", DeskColor.fall.color, "Too far against you, it closes", "That's liquidation: what you put in is gone.")
            }
            Spacer(minLength: 20)
        }
        .padding(.horizontal, 28)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func point(_ symbol: String, _ tint: Color, _ title: String, _ detail: String) -> some View {
        HStack(alignment: .top, spacing: 16) {
            Image(systemName: symbol)
                .font(.system(size: 15, weight: .bold))
                .foregroundStyle(tint)
                .frame(width: 36, height: 36)
                .background(Color.white.opacity(0.07), in: Circle())
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.system(size: 18, weight: .bold, design: .rounded))
                Text(detail)
                    .font(.system(size: 15, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}
