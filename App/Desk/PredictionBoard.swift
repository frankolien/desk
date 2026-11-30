import DeskUI
import SwiftUI

// The prediction board as Desk's API serves it (`view=board`): what can be bet on, read from
// the venue the bet is placed through, so nothing listed is unbuyable. A match carries its
// teams, the live score and, on its own page, every spread and total as a line.

struct BoardTeam: Decodable, Hashable {
    let name: String
    let short: String
    let color: String?
    let logo: String?

    var logoURL: URL? { logo.flatMap(URL.init(string:)) }
    var tint: Color { Color(boardHex: color) ?? Color.white.opacity(0.16) }
}

/// One thing that can be bought: what its button says, what it costs, and the bet it places.
struct BoardOption: Decodable, Hashable, Identifiable {
    struct Side: Decodable, Hashable { let label: String; let price: Double }
    let label: String
    let name: String
    let price: Double
    let color: String?
    let team: BoardTeam?
    /// The market and side the bets route takes.
    let market: String
    let side: Int
    let token: String?
    /// Both sides of that market, for the ticket, where the person can still switch.
    let pair: [Side]

    var id: String { "\(market):\(side)" }
    /// Priced as all but decided: shown, but not offered.
    var isDecided: Bool { price <= 0.02 || price >= 0.98 }
}

struct BoardScore: Decodable, Hashable {
    let text: String
    let home: Int?
    let away: Int?
    let period: String
    let clock: String
    let ended: Bool
    let live: Bool

    /// "1H · 13", "Q3 · 4:12", or just the period.
    var stage: String { [period, clock].filter { !$0.isEmpty }.joined(separator: " · ") }
}

struct BoardLine: Decodable, Hashable, Identifiable {
    let value: Double
    let label: String
    let options: [BoardOption]
    var id: Double { value }
}

/// A section of a match's page: the result as buttons, a ruler of lines, or a list of answers.
struct BoardGroup: Decodable, Hashable, Identifiable {
    let id: String
    let title: String
    let kind: String
    let options: [BoardOption]?
    let lines: [BoardLine]?
    let main: Int?
    let rules: String?
}

struct BoardChartLine: Decodable, Hashable {
    let label: String
    let color: String
    let token: String
}

struct BoardEvent: Decodable, Identifiable, Hashable {
    let id: String
    let title: String
    let image: String?
    let category: String?
    let sport: String?
    let league: String?
    let leagueName: String?
    let kind: String
    let live: Bool
    let startsAt: Double?
    let endsAt: Double?
    let volume: Double
    let volume24h: Double
    let score: BoardScore?
    let teams: [BoardTeam]
    let options: [BoardOption]
    // Only on the event's own page.
    var groups: [BoardGroup]? = nil
    var chart: [BoardChartLine]? = nil

    var imageURL: URL? { image.flatMap(URL.init(string:)) }
    var isGame: Bool { kind == "game" }
    var starts: Date? { startsAt.map { Date(timeIntervalSince1970: $0 / 1000) } }
    var ends: Date? { endsAt.map { Date(timeIntervalSince1970: $0 / 1000) } }

    /// "Starts in 5h", "Starts tomorrow 20:00", or when a question closes.
    func timing(now: Date = .now) -> String? {
        if live { return nil }
        if isGame, let starts {
            let left = starts.timeIntervalSince(now)
            if left <= 0 { return nil }
            if left < 3_600 { return "Starts in \(max(1, Int(left / 60)))m" }
            if left < 24 * 3_600 { return "Starts in \(Int(left / 3_600))h" }
            return "Starts " + starts.formatted(.dateTime.weekday(.abbreviated).hour().minute())
        }
        return PredictionFormat.ends(ends, now: now)
    }
}

struct BoardRank: Decodable, Identifiable, Hashable {
    let id: String
    let name: String
    let image: String?
    let volume24h: Double
    let rank: Int
    let move: Int
    var imageURL: URL? { image.flatMap(URL.init(string:)) }
}

struct BoardNamed: Decodable, Hashable, Identifiable { let id: String; let name: String }

struct BoardListing: Decodable {
    let events: [BoardEvent]
    let categories: [BoardNamed]
    let sports: [BoardNamed]
    let leagues: [BoardNamed]
    let next: Int?
}

/// What a list is narrowed to. Sport, league and kind only mean something under Sports.
struct BoardFilter: Hashable {
    enum Kind: String, CaseIterable, Identifiable { case games, props; var id: String { rawValue }; var title: String { self == .games ? "Games" : "Props" } }
    var category = "all"
    var sport: String?
    var league: String?
    var kind: Kind = .games
    var liveOnly = false

    var isSports: Bool { category == "sports" }
    var items: [URLQueryItem] {
        var items = [URLQueryItem(name: "view", value: "board"), URLQueryItem(name: "category", value: category)]
        if isSports, let sport {
            items.append(.init(name: "sport", value: sport))
            if let league { items.append(.init(name: "league", value: league)) }
            items.append(.init(name: "kind", value: kind.rawValue))
        }
        if liveOnly { items.append(.init(name: "live", value: "1")) }
        return items
    }
}

enum BoardAPI {
    private struct Detail: Decodable { let event: BoardEvent }
    private struct Top: Decodable { let categories: [BoardRank] }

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

    static func list(_ filter: BoardFilter, start: Int = 0) async throws -> BoardListing {
        try await get(filter.items + (start > 0 ? [URLQueryItem(name: "start", value: String(start))] : []))
    }

    static func event(id: String) async throws -> BoardEvent {
        let detail: Detail = try await get([.init(name: "view", value: "board-event"), .init(name: "id", value: id)])
        return detail.event
    }

    static func top() async throws -> [BoardRank] {
        let top: Top = try await get([.init(name: "view", value: "board-top")])
        return top.categories
    }

    /// The month's best prediction traders on the venue Desk bets through.
    static func leaders() async throws -> [BetLeader] {
        struct Leaders: Decodable { let traders: [BetLeader] }
        let leaders: Leaders = try await get([.init(name: "view", value: "board-leaders")])
        return leaders.traders
    }

    /// Known memecoin traders by profit taken this week.
    static func knownTraders() async throws -> [KnownTrader] {
        struct Known: Decodable { let traders: [KnownTrader] }
        let known: Known = try await get([.init(name: "view", value: "kol-leaders")])
        return known.traders
    }

    /// The week's best across every venue Desk can read a ranking from.
    static func topTraders() async throws -> [GlobalTrader] {
        struct Top: Decodable { let traders: [GlobalTrader] }
        let top: Top = try await get([.init(name: "view", value: "top-traders")])
        return top.traders
    }

    /// What a wallet has open and has closed, on tokens and perps, with its win rate.
    static func traderRecord(address: String) async throws -> TraderLedger {
        try await get([.init(name: "view", value: "trader-record"), .init(name: "address", value: address)])
    }

    /// Where that record is read from, for a caller that keeps the phone's copy of it.
    static func traderRecordURL(address: String) -> URL {
        var components = URLComponents(url: base, resolvingAgainstBaseURL: false)!
        components.queryItems = [.init(name: "view", value: "trader-record"), .init(name: "address", value: address)]
        return components.url!
    }

    /// One position: its fills and the price around them.
    static func traderPosition(address: String, row: TraderPositionRow, range: String) async throws -> TraderPositionDetail {
        var items: [URLQueryItem] = [.init(name: "view", value: "trader-position"), .init(name: "address", value: address),
                                     .init(name: "kind", value: row.kind), .init(name: "chain", value: row.chain), .init(name: "asset", value: row.asset),
                                     .init(name: "range", value: range)]
        if let closed = row.closedAt {
            if let opened = row.openedAt { items.append(.init(name: "at", value: String(Int(opened)))) }
            else { items.append(.init(name: "closed", value: String(Int(closed)))) }
        }
        return try await get(items)
    }

    /// One wallet's record on prediction markets, with its latest bets.
    static func trader(owner: String) async throws -> BetLeader {
        struct One: Decodable { let trader: BetLeader }
        let one: One = try await get([.init(name: "view", value: "board-trader"), .init(name: "owner", value: owner)])
        return one.trader
    }
}

/// The lists the app has read, by what each was narrowed to, so going back to one shows it at
/// once while it is read again.
@MainActor @Observable
final class BoardModel {
    struct Page { var events: [BoardEvent]; var leagues: [BoardNamed]; var sports: [BoardNamed]; var next: Int? }
    private(set) var pages: [BoardFilter: Page] = [:]
    private(set) var failed: Set<BoardFilter> = []
    private(set) var categories: [BoardNamed] = []
    private(set) var top: [BoardRank] = []
    private var loadingMore: Set<BoardFilter> = []

    func load(_ filter: BoardFilter) async {
        do {
            let listing = try await BoardAPI.list(filter)
            // A read of the first page keeps the pages already added below it, by id.
            var events = listing.events
            if let had = pages[filter], had.events.count > events.count {
                let fresh = Set(events.map(\.id))
                events += had.events.filter { !fresh.contains($0.id) }
                pages[filter] = Page(events: events, leagues: listing.leagues.isEmpty ? had.leagues : listing.leagues, sports: listing.sports, next: had.next)
            } else {
                pages[filter] = Page(events: events, leagues: listing.leagues, sports: listing.sports, next: listing.next)
            }
            if !listing.categories.isEmpty { categories = listing.categories }
            failed.remove(filter)
        } catch {
            if !(error is CancellationError), pages[filter] == nil { failed.insert(filter) }
        }
    }

    func loadMore(_ filter: BoardFilter) async {
        guard let page = pages[filter], let next = page.next, !loadingMore.contains(filter) else { return }
        loadingMore.insert(filter)
        defer { loadingMore.remove(filter) }
        guard let listing = try? await BoardAPI.list(filter, start: next) else { return }
        let have = Set(page.events.map(\.id))
        pages[filter]?.events += listing.events.filter { !have.contains($0.id) }
        pages[filter]?.next = listing.next
    }

    func loadTop() async {
        if let fresh = try? await BoardAPI.top(), !fresh.isEmpty { top = fresh }
    }
}

extension Color {
    /// "#144e8c" as a colour; nil for anything else.
    init?(boardHex: String?) {
        guard let boardHex, boardHex.count == 7, boardHex.hasPrefix("#"), let value = UInt32(boardHex.dropFirst(), radix: 16) else { return nil }
        self.init(red: Double((value >> 16) & 0xff) / 255, green: Double((value >> 8) & 0xff) / 255, blue: Double(value & 0xff) / 255)
    }
}

extension Color {
    /// A team's colour as text or a line on the app's dark glass: its own hue, lifted toward
    /// white only as far as it takes to read (a navy crest colour is near-black on black).
    static func boardInk(_ hex: String?) -> Color? {
        guard let hex, hex.count == 7, hex.hasPrefix("#"), let value = UInt32(hex.dropFirst(), radix: 16) else { return nil }
        let r = Double((value >> 16) & 0xff) / 255, g = Double((value >> 8) & 0xff) / 255, b = Double(value & 0xff) / 255
        let light = 0.2126 * r + 0.7152 * g + 0.0722 * b
        let lift = light >= 0.5 ? 0 : (0.5 - light) / (1 - light)
        return Color(red: r + (1 - r) * lift, green: g + (1 - g) * lift, blue: b + (1 - b) * lift)
    }
}

extension BoardOption {
    /// The colour of this side's label: its team's, or the app's own text colour.
    var ink: Color { Color.boardInk(color) ?? DeskColor.nightText.color }
}

extension BetTicket {
    /// The ticket for one button of an event. A match's result is one Yes/No market per team,
    /// so its two sides are named for the team ("BAR", "Not BAR") in place of Yes and No.
    init(event: BoardEvent, option: BoardOption, group: BoardGroup? = nil) {
        let yesNo = option.pair.first?.label == "Yes"
        let named = yesNo && event.isGame
        let labels = named ? [option.label, "Not \(option.label)"] : option.pair.map(\.label)
        let what = yesNo && !event.isGame ? option.name : (group?.id == "result" || group == nil ? "" : group?.title ?? "")
        let when = event.live ? "Live" : event.timing()
        self.init(event: event.id, market: option.pair.count == 2 ? option.market : nil, title: event.title,
                  subtitle: [what.isEmpty ? nil : what, when].compactMap { $0 }.joined(separator: " · "),
                  logo: .image(event.imageURL),
                  first: .init(label: labels.first ?? "Yes", price: option.pair.first?.price ?? 0),
                  second: .init(label: labels.dropFirst().first ?? "No", price: option.pair.dropFirst().first?.price ?? 0))
    }
}
