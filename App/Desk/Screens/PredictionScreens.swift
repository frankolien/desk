import Charts
import DeskUI
import SwiftUI
import UIKit

// MARK: Data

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

    static func history(tokens: [String], range: PredictionRange) async throws -> History {
        try await get([.init(name: "view", value: "prediction-history"), .init(name: "tokens", value: tokens.joined(separator: ",")), .init(name: "range", value: range.rawValue)])
    }

    static func upDown(coin: UpDownCoin, window: UpDownWindow) async throws -> UpDownRound {
        struct Body: Decodable { let round: UpDownRound }
        let body: Body = try await get([.init(name: "view", value: "updown"), .init(name: "coin", value: coin.rawValue), .init(name: "window", value: window.rawValue)])
        return body.round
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
