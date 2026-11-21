import Charts
import DeskUI
import SwiftUI
import UIKit

// MARK: Data

/// A prediction market as Desk's server reads it from Polymarket (web/api/_predictions.mjs):
/// one question, an answer per market, each a pair of sides priced in dollars.
struct PredictionEvent: Decodable, Identifiable, Hashable {
    struct Side: Decodable, Hashable { let label: String; let price: Double; let token: String }
    struct Outcome: Decodable, Identifiable, Hashable {
        let id: String
        let label: String
        let chance: Double?
        let sides: [Side]
    }

    let id: String
    let title: String
    let image: String?
    let category: String?
    let volume: Double
    let volume24h: Double
    let endsAt: Double?
    let count: Int
    let outcomes: [Outcome]
    var rules: String?
    /// Being played right now (a game in progress).
    var live: Bool?

    var imageURL: URL? { image.flatMap(URL.init(string:)) }
    var ends: Date? { endsAt.map { Date(timeIntervalSince1970: $0 / 1000) } }
}

enum PredictionCategory: String, CaseIterable, Identifiable {
    case trending = "Trending", soon = "Live & soon", sports = "Sports", crypto = "Crypto", politics = "Politics", tech = "Tech"
    case finance = "Finance", culture = "Culture", esports = "Esports", weather = "Weather"
    var id: String { self == .soon ? "soon" : rawValue.lowercased() }
}

enum PredictionRange: String, CaseIterable, Identifiable {
    case fourHours = "4H", day = "1D", week = "1W", all = "ALL"
    var id: String { rawValue }
}

enum PredictionFormat {
    /// A price in cents, as prediction markets quote it: 24¢, 0.7¢, 100¢.
    static func cents(_ price: Double) -> String {
        let cents = price * 100
        if cents > 0, cents < 1 { return String(format: "%.1f¢", cents) }
        return "\(Int(cents.rounded()))¢"
    }

    static func volume(_ value: Double) -> String {
        if value >= 1_000_000 { return String(format: "$%.1fM", value / 1_000_000) }
        if value >= 1_000 { return String(format: "$%.1fK", value / 1_000) }
        return String(format: "$%.0f", value)
    }

    static func ends(_ date: Date?, now: Date = .now) -> String? {
        guard let date else { return nil }
        if date < now { return "Ended " + date.formatted(.dateTime.day().month(.abbreviated).year()) }
        let left = date.timeIntervalSince(now)
        if left < 3_600 { return "Ends in \(max(1, Int(left / 60))) min" }
        let calendar = Calendar.current
        if calendar.isDate(date, inSameDayAs: now) { return "Ends " + date.formatted(date: .omitted, time: .shortened) }
        if let tomorrow = calendar.date(byAdding: .day, value: 1, to: now), calendar.isDate(date, inSameDayAs: tomorrow) {
            return "Ends tomorrow " + date.formatted(date: .omitted, time: .shortened)
        }
        if left < 6 * 86_400 { return "Ends " + date.formatted(.dateTime.weekday(.abbreviated).hour().minute()) }
        return "Ends " + date.formatted(.dateTime.day().month(.abbreviated).year())
    }
}

enum PredictionAPI {
    private struct Listing: Decodable { let events: [PredictionEvent] }
    private struct Detail: Decodable { let event: PredictionEvent }
    struct History: Decodable {
        struct Series: Decodable { let token: String; let points: [[Double]] }
        let series: [Series]
    }

    private static var base: URL {
        #if DEBUG
        let arguments = ProcessInfo.processInfo.arguments
        if let index = arguments.firstIndex(of: "-api-base"), index + 1 < arguments.count, let url = URL(string: arguments[index + 1] + "/api/market-snapshot") { return url }
        #endif
        return URL(string: "https://web-lovat-nine-49.vercel.app/api/market-snapshot")!
    }

    private static func get<Body: Decodable>(_ items: [URLQueryItem]) async throws -> Body {
        var components = URLComponents(url: base, resolvingAgainstBaseURL: false)!
        components.queryItems = items
        let (data, response) = try await URLSession.shared.data(for: URLRequest(url: components.url!, timeoutInterval: 20))
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        return try JSONDecoder().decode(Body.self, from: data)
    }

    static func events(_ category: PredictionCategory) async throws -> [PredictionEvent] {
        let listing: Listing = try await get([.init(name: "view", value: "predictions"), .init(name: "category", value: category.id)])
        return listing.events
    }

    static func event(id: String) async throws -> PredictionEvent {
        let detail: Detail = try await get([.init(name: "view", value: "prediction"), .init(name: "id", value: id)])
        return detail.event
    }

    static func history(tokens: [String], range: PredictionRange) async throws -> History {
        try await get([.init(name: "view", value: "prediction-history"), .init(name: "tokens", value: tokens.joined(separator: ",")), .init(name: "range", value: range.rawValue)])
    }

    static func upDown(coin: UpDownCoin, window: UpDownWindow) async throws -> UpDownRound {
        struct Body: Decodable { let round: UpDownRound }
        let body: Body = try await get([.init(name: "view", value: "updown"), .init(name: "coin", value: coin.rawValue), .init(name: "window", value: window.rawValue)])
        return body.round
    }
}

@MainActor @Observable
final class PredictionsModel {
    private(set) var lists: [PredictionCategory: [PredictionEvent]] = [:]
    private(set) var failed: Set<PredictionCategory> = []

    func load(_ category: PredictionCategory) async {
        do {
            lists[category] = try await PredictionAPI.events(category)
            failed.remove(category)
        } catch {
            if lists[category] == nil { failed.insert(category) }
        }
    }
}

// MARK: Pieces

struct PredictionImage: View {
    let url: URL?
    var size: CGFloat = 40

    var body: some View {
        RemoteImage(url: url, fill: true) {
            ZStack {
                Color.white.opacity(0.08)
                Image(systemName: "chart.line.uptrend.xyaxis")
                    .font(.system(size: size * 0.4, weight: .semibold))
                    .foregroundStyle(DeskColor.nightMuted.color)
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: size * 0.24, style: .continuous))
    }
}

/// One side's price as a pill: green for the first side, red for the second.
struct PredictionPill: View {
    let side: PredictionEvent.Side
    let first: Bool
    var width: CGFloat? = 92

    var body: some View {
        HStack(spacing: 5) {
            Text(side.label).lineLimit(1)
            Text(PredictionFormat.cents(side.price)).monospacedDigit()
        }
        .font(.system(size: 13, weight: .bold, design: .rounded))
        .minimumScaleFactor(0.7)
        .foregroundStyle((first ? DeskColor.rise : DeskColor.fall).color)
        .padding(.horizontal, 10)
        .frame(width: width, height: 36)
        .background((first ? DeskColor.rise : DeskColor.fall).color.opacity(0.14), in: Capsule())
        .contentShape(Capsule())
    }
}

/// The card in Hot Predictions: the question and its two leading answers.
struct HotPredictionCard: View {
    let event: PredictionEvent

    /// Whose chance the percentage is: a match's side by name, a Yes/No answer by its label.
    private static func caption(_ outcome: PredictionEvent.Outcome) -> String {
        let side = outcome.sides.first?.label ?? ""
        if outcome.label.isEmpty { return side }
        return side == "Yes" ? outcome.label : "\(side) · \(outcome.label)"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                PredictionImage(url: event.imageURL, size: 34)
                VStack(alignment: .leading, spacing: 1) {
                    Text(event.title)
                        .font(.system(size: 15, weight: .bold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                        .lineLimit(1)
                    Text("\(PredictionFormat.volume(event.volume24h)) today")
                        .font(.system(size: 13, weight: .medium, design: .rounded).monospacedDigit())
                        .foregroundStyle(DeskColor.nightMuted.color)
                }
                Spacer(minLength: 0)
            }
            Rectangle().fill(Color.white.opacity(0.08)).frame(height: 0.5).padding(.vertical, 10)
            VStack(spacing: 6) {
                ForEach(event.outcomes.prefix(2)) { outcome in
                    HStack(spacing: 8) {
                        Text(Self.caption(outcome))
                            .font(.system(size: 13, weight: .medium, design: .rounded))
                            .foregroundStyle(DeskColor.nightMuted.color)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        if let chance = outcome.chance {
                            Text("\(Int((chance * 100).rounded()))%")
                                .font(.system(size: 13, weight: .bold, design: .rounded).monospacedDigit())
                                .foregroundStyle(DeskColor.nightText.color)
                        }
                    }
                }
            }
        }
        .padding(14)
        .frame(width: 262)
        .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 22, style: .continuous).stroke(Color.white.opacity(0.07), lineWidth: 0.5))
        .contentShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
    }
}

/// The card in the Predictions list: the question, its three leading answers with both
/// prices, and what's left of it.
struct PredictionEventCard: View {
    let event: PredictionEvent

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 12) {
                PredictionImage(url: event.imageURL, size: 40)
                Text(event.title)
                    .font(.system(size: 16, weight: .bold, design: .rounded))
                    .foregroundStyle(DeskColor.nightText.color)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                Spacer(minLength: 0)
            }
            VStack(spacing: 8) {
                ForEach(event.outcomes.prefix(3)) { outcome in PredictionOutcomeRow(outcome: outcome) }
            }
            HStack(spacing: 8) {
                if event.count > 3 {
                    Text("+\(event.count - 3) more")
                        .font(.system(size: 12, weight: .bold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                        .padding(.horizontal, 9)
                        .frame(height: 24)
                        .background(Color.white.opacity(0.08), in: Capsule())
                }
                Text("\(PredictionFormat.volume(event.volume)) Vol")
                Spacer(minLength: 4)
                if event.live == true {
                    Label("Live", systemImage: "circle.fill")
                        .labelStyle(PredictionLiveLabel())
                        .foregroundStyle(DeskColor.fall.color)
                } else if let ends = PredictionFormat.ends(event.ends) {
                    Text(ends)
                }
            }
            .font(.system(size: 12, weight: .medium, design: .rounded).monospacedDigit())
            .foregroundStyle(DeskColor.nightMuted.color)
        }
        .padding(14)
        .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 22, style: .continuous).stroke(Color.white.opacity(0.07), lineWidth: 0.5))
        .contentShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
    }
}

/// A small dot before the word, for a game being played now.
struct PredictionLiveLabel: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 5) {
            configuration.icon.font(.system(size: 6))
            configuration.title.font(.system(size: 12, weight: .bold, design: .rounded))
        }
    }
}

struct PredictionOutcomeRow: View {
    let outcome: PredictionEvent.Outcome
    var onPick: ((PredictionEvent.Side, Bool) -> Void)?

    var body: some View {
        HStack(spacing: 8) {
            Text(outcome.label)
                .font(.system(size: 14, weight: .semibold, design: .rounded))
                .foregroundStyle(DeskColor.nightText.color)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
            Spacer(minLength: 4)
            ForEach(Array(outcome.sides.enumerated()), id: \.offset) { index, side in
                // A lone question has no answer label, so its two pills share the row evenly.
                let pill = PredictionPill(side: side, first: index == 0, width: outcome.label.isEmpty ? nil : 92)
                    .frame(maxWidth: outcome.label.isEmpty ? .infinity : nil)
                if let onPick {
                    Button { onPick(side, index == 0) } label: { pill }.buttonStyle(.plain)
                } else {
                    pill
                }
            }
        }
    }
}

// MARK: Detail

struct PredictionDetailScreen: View {
    let summary: PredictionEvent
    let app: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var event: PredictionEvent?
    @State private var range: PredictionRange = .all
    @State private var lines: [Line] = []
    @State private var scrubbed: Date?
    @State private var showsAll = false
    @State private var pick: Pick?

    struct Line: Identifiable {
        let id: String
        let label: String
        let color: Color
        let points: [(date: Date, price: Double)]
    }

    struct Pick: Identifiable {
        let outcome: PredictionEvent.Outcome
        let side: PredictionEvent.Side
        let first: Bool
        var id: String { side.token }
    }

    private static let palette: [Color] = [
        Color(red: 0.72, green: 0.92, blue: 0.42), Color(red: 0.20, green: 0.72, blue: 0.96),
        Color(red: 1.00, green: 0.45, blue: 0.66), Color(red: 1.00, green: 0.66, blue: 0.15),
    ]

    private var shown: PredictionEvent { event ?? summary }
    private var account: PredictionsAccount { .shared }
    /// The answers the chart draws: the four leading ones, by the first side's token.
    private var charted: [PredictionEvent.Outcome] { Array(shown.outcomes.prefix(4)) }

    var body: some View {
        ZStack(alignment: .top) {
            Color.black.ignoresSafeArea()
            DeskAurora().ignoresSafeArea()
            ScrollView(showsIndicators: false) {
                VStack(alignment: .leading, spacing: 18) {
                    Button { dismiss() } label: {
                        Image(systemName: "chevron.left")
                            .font(.system(size: 18, weight: .bold))
                            .foregroundStyle(DeskColor.nightText.color)
                            .frame(width: 44, height: 44, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Back")

                    header
                    chart
                    answers
                    if account.bets.contains(where: { $0.event == shown.id }) {
                        VStack(alignment: .leading, spacing: 6) {
                            Text("Your bets")
                                .font(.system(size: 18, weight: .bold, design: .rounded))
                                .foregroundStyle(DeskColor.nightText.color)
                            YourBets(app: app, including: { [id = shown.id] in $0.event == id }, empty: nil)
                        }
                    }
                    RecentBetResults(including: { [id = shown.id] in $0.event == id })
                    if let rules = shown.rules, !rules.isEmpty { rulesSection(rules) }
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 40)
            }
            #if DEBUG
            .defaultScrollAnchor(ProcessInfo.processInfo.arguments.contains("-updown-bets") ? .bottom : .top)
            #endif
        }
        .toolbar(.hidden, for: .navigationBar)
        .toolbar(.hidden, for: .tabBar)
        .task { await refresh() }
        .task {
            account.bind(wallet: app.address?.checksummed)
            while !Task.isCancelled {
                await account.refresh()
                try? await Task.sleep(for: .seconds(account.running > 0 ? 5 : 20))
            }
        }
        #if DEBUG
        .task {
            guard ProcessInfo.processInfo.arguments.contains("-event-ticket") else { return }
            try? await Task.sleep(for: .seconds(2))
            if let outcome = shown.outcomes.first, let side = outcome.sides.first { pick = Pick(outcome: outcome, side: side, first: true) }
        }
        #endif
        .task(id: "\(range.rawValue)-\(charted.map(\.id).joined())") { await loadLines() }
        .sheet(item: $pick) { pick in
            // The event refreshes while the sheet is up; the ticket follows its live prices.
            let outcome = shown.outcomes.first { $0.id == pick.outcome.id } ?? pick.outcome
            BetTicketSheet(app: app, ticket: BetTicket(event: shown, outcome: outcome), first: pick.first)
                .presentationDragIndicator(.visible)
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 12) {
                PredictionImage(url: shown.imageURL, size: 52)
                Text(shown.title)
                    .font(.system(size: 20, weight: .bold, design: .rounded))
                    .foregroundStyle(DeskColor.nightText.color)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Text([Optional("\(PredictionFormat.volume(shown.volume)) Vol"), PredictionFormat.ends(shown.ends)].compactMap { $0 }.joined(separator: " · "))
                .font(.system(size: 13, weight: .medium, design: .rounded).monospacedDigit())
                .foregroundStyle(DeskColor.nightMuted.color)
        }
    }

    private var chart: some View {
        VStack(alignment: .leading, spacing: 10) {
            Picker("Range", selection: $range) {
                ForEach(PredictionRange.allCases) { Text($0.rawValue).tag($0) }
            }
            .pickerStyle(.segmented)

            if lines.contains(where: { $0.points.count > 1 }) {
                Chart {
                    ForEach(lines) { line in
                        ForEach(line.points, id: \.date) { point in
                            LineMark(x: .value("Time", point.date), y: .value("Chance", point.price * 100), series: .value("Answer", line.id))
                                .foregroundStyle(line.color)
                                .interpolationMethod(.stepEnd)
                        }
                    }
                    if let scrubbed {
                        RuleMark(x: .value("Time", scrubbed)).foregroundStyle(Color.white.opacity(0.25)).lineStyle(.init(lineWidth: 1))
                    }
                }
                .chartYAxis {
                    AxisMarks(position: .trailing) { value in
                        AxisGridLine().foregroundStyle(Color.white.opacity(0.06))
                        AxisValueLabel { if let percent = value.as(Double.self) { Text("\(Int(percent))%") } }
                            .foregroundStyle(DeskColor.nightMuted.color)
                    }
                }
                .chartXAxis {
                    AxisMarks(values: .automatic(desiredCount: 4)) { _ in
                        AxisValueLabel(format: range == .fourHours || range == .day ? .dateTime.hour().minute() : .dateTime.day().month(.abbreviated))
                            .foregroundStyle(DeskColor.nightMuted.color)
                    }
                }
                .chartXSelection(value: $scrubbed)
                .frame(height: 190)
            } else {
                RoundedRectangle(cornerRadius: 16, style: .continuous).fill(Color.white.opacity(0.04)).frame(height: 190)
            }

            // The legend reads the moment under the finger, or now.
            VStack(alignment: .leading, spacing: 6) {
                ForEach(lines) { line in
                    HStack(spacing: 8) {
                        Circle().fill(line.color).frame(width: 8, height: 8)
                        Text(line.label).lineLimit(1)
                        Spacer(minLength: 4)
                        if let price = price(of: line) {
                            Text(String(format: "%.1f%%", price * 100)).monospacedDigit().foregroundStyle(DeskColor.nightText.color)
                        }
                    }
                    .font(.system(size: 13, weight: .semibold, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
                }
                if let scrubbed {
                    Text(scrubbed.formatted(.dateTime.day().month(.abbreviated).hour().minute()))
                        .font(.system(size: 12, weight: .medium, design: .rounded).monospacedDigit())
                        .foregroundStyle(DeskColor.nightMuted.color)
                }
            }
        }
    }

    private func price(of line: Line) -> Double? {
        guard let scrubbed else { return line.points.last?.price }
        return line.points.last(where: { $0.date <= scrubbed })?.price ?? line.points.first?.price
    }

    private var answers: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Make your prediction")
                .font(.system(size: 18, weight: .bold, design: .rounded))
                .foregroundStyle(DeskColor.nightText.color)
            VStack(spacing: 10) {
                ForEach(showsAll ? shown.outcomes : Array(shown.outcomes.prefix(5))) { outcome in
                    PredictionOutcomeRow(outcome: outcome) { side, first in
                        UISelectionFeedbackGenerator().selectionChanged()
                        pick = Pick(outcome: outcome, side: side, first: first)
                    }
                }
            }
            if shown.outcomes.count > 5 {
                Button { withAnimation(.snappy(duration: 0.25)) { showsAll.toggle() } } label: {
                    Text(showsAll ? "Show less" : "Show \(shown.outcomes.count - 5) more")
                        .font(.system(size: 14, weight: .semibold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                        .frame(maxWidth: .infinity)
                        .frame(height: 40)
                        .background(Color.white.opacity(0.06), in: Capsule())
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func rulesSection(_ rules: String) -> some View {
        DisclosureGroup {
            Text(rules)
                .font(.system(size: 13, weight: .regular, design: .rounded))
                .foregroundStyle(DeskColor.nightMuted.color)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, 8)
        } label: {
            Text("Rules")
                .font(.system(size: 18, weight: .bold, design: .rounded))
                .foregroundStyle(DeskColor.nightText.color)
        }
        .tint(DeskColor.nightMuted.color)
    }

    /// The full event, then again every twenty seconds while the page is open.
    private func refresh() async {
        while !Task.isCancelled {
            if let fresh = try? await PredictionAPI.event(id: summary.id) { event = fresh }
            try? await Task.sleep(for: .seconds(20))
        }
    }

    private func loadLines() async {
        let outcomes = charted
        guard let history = try? await PredictionAPI.history(tokens: outcomes.compactMap { $0.sides.first?.token }, range: range) else { return }
        let single = outcomes.count == 1
        lines = outcomes.enumerated().compactMap { index, outcome in
            guard let token = outcome.sides.first?.token, let series = history.series.first(where: { $0.token == token }) else { return nil }
            let points = series.points.compactMap { $0.count == 2 ? (date: Date(timeIntervalSince1970: $0[0]), price: $0[1]) : nil }
            let label = single || outcome.label.isEmpty ? (outcome.sides.first?.label ?? "Yes") : outcome.label
            return Line(id: token, label: label, color: Self.palette[index % Self.palette.count], points: points)
        }
    }
}

extension BetTicket {
    /// One answer of an event: its two sides (Yes and No, or a match's two teams).
    init(event: PredictionEvent, outcome: PredictionEvent.Outcome) {
        let first = outcome.sides.first, second = outcome.sides.dropFirst().first
        let ends = PredictionFormat.ends(event.ends)
        self.init(event: event.id, market: outcome.sides.count == 2 ? outcome.id : nil, title: event.title,
                  subtitle: [outcome.label.isEmpty ? nil : outcome.label, ends].compactMap { $0 }.joined(separator: " · "),
                  logo: .image(event.imageURL),
                  first: .init(label: first?.label ?? "Yes", price: first?.price ?? 0),
                  second: .init(label: second?.label ?? "No", price: second?.price ?? 0))
    }
}
