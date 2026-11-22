import Foundation

/// What Up and Down cost right now, from the market's own order book as it changes.
///
/// Desk's API reads the same book, but through a cache and a poll, which puts it several
/// seconds behind; in the last minutes of a round that is the difference between 28¢ and 60¢.
/// This listens to the book itself and hands over each side's price the way the API works it
/// out: the middle of the book while the spread is ten cents or less, the last trade when wider.
@MainActor
final class UpDownOdds {
    private var tokens: (up: String, down: String)?
    private var task: URLSessionWebSocketTask?
    private var generation = 0
    /// When the book was last heard: prices this fresh are newer than any the API returns.
    private(set) var heard: Date?
    /// Called on the main actor, at most four times a second, with each side's price.
    var onPrices: ((_ up: Double?, _ down: Double?) -> Void)?

    func follow(up: String, down: String) {
        guard tokens?.up != up || tokens?.down != down else { return }
        tokens = (up, down)
        heard = nil
        connect()
    }

    func stop() {
        generation += 1
        task?.cancel(with: .goingAway, reason: nil)
        task = nil
        tokens = nil
        heard = nil
    }

    private func connect() {
        generation += 1
        let mine = generation
        task?.cancel(with: .goingAway, reason: nil)
        guard let tokens, let url = URL(string: "wss://ws-subscriptions-clob.polymarket.com/ws/market") else { return }
        let task = URLSession.shared.webSocketTask(with: url)
        self.task = task
        task.resume()
        task.send(.string("{\"assets_ids\":[\"\(tokens.up)\",\"\(tokens.down)\"],\"type\":\"market\"}")) { _ in }
        // The book changes hundreds of times a second: it is read off the main actor, and only
        // the two prices come back, a few times a second.
        Task.detached(priority: .utility) { [weak self] in
            var book = Book(up: tokens.up, down: tokens.down)
            var sent = Date.distantPast
            var lastPing = Date.now
            while true {
                guard let message = try? await task.receive() else { break }
                if case .string(let text) = message, book.read(text), Date.now.timeIntervalSince(sent) >= 0.25 {
                    sent = .now
                    let prices = (book.price(of: tokens.up), book.price(of: tokens.down))
                    await self?.deliver(prices.0, prices.1, generation: mine)
                }
                if Date.now.timeIntervalSince(lastPing) > 10 {
                    lastPing = .now
                    task.send(.string("PING")) { _ in }
                }
            }
            try? await Task.sleep(for: .seconds(2))
            await self?.reconnect(generation: mine)
        }
    }

    private func deliver(_ up: Double?, _ down: Double?, generation mine: Int) {
        guard mine == generation, up != nil || down != nil else { return }
        heard = .now
        onPrices?(up, down)
    }

    private func reconnect(generation mine: Int) {
        if mine == generation, tokens != nil { connect() }
    }

    /// The best bid and ask and the last trade on each of the two sides.
    struct Book: Sendable {
        struct Side: Sendable { var bid: Double?; var ask: Double?; var last: Double? }
        private var sides: [String: Side]

        init(up: String, down: String) { sides = [up: Side(), down: Side()] }

        /// Takes in one frame from the socket; true when it changed something.
        mutating func read(_ text: String) -> Bool {
            guard let data = text.data(using: .utf8), let json = try? JSONSerialization.jsonObject(with: data) else { return false }
            let frames = (json as? [[String: Any]]) ?? ((json as? [String: Any]).map { [$0] } ?? [])
            var changed = false
            for frame in frames {
                switch frame["event_type"] as? String {
                case "book":
                    guard let token = frame["asset_id"] as? String, sides[token] != nil else { continue }
                    sides[token]?.bid = Self.prices(frame["bids"]).max()
                    sides[token]?.ask = Self.prices(frame["asks"]).min()
                    changed = true
                case "price_change":
                    for change in frame["price_changes"] as? [[String: Any]] ?? [] {
                        guard let token = change["asset_id"] as? String, sides[token] != nil else { continue }
                        sides[token]?.bid = Self.number(change["best_bid"])
                        sides[token]?.ask = Self.number(change["best_ask"])
                        changed = true
                    }
                case "last_trade_price":
                    guard let token = frame["asset_id"] as? String, sides[token] != nil else { continue }
                    sides[token]?.last = Self.number(frame["price"])
                    changed = true
                default:
                    continue
                }
            }
            return changed
        }

        func price(of token: String) -> Double? {
            guard let side = sides[token] else { return nil }
            if let bid = side.bid, let ask = side.ask, ask >= bid, ask - bid <= 0.1 + 1e-9 { return min(0.99, max(0.01, (bid + ask) / 2)) }
            return side.last.map { min(0.99, max(0.01, $0)) }
        }

        private static func number(_ value: Any?) -> Double? {
            let number = (value as? String).flatMap(Double.init) ?? (value as? Double)
            return number.flatMap { $0 > 0 ? $0 : nil }
        }
        private static func prices(_ levels: Any?) -> [Double] {
            (levels as? [[String: Any]] ?? []).compactMap { number($0["price"]) }
        }
    }
}
