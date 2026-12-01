import Foundation
import Observation

/// One perp per asset, on the venue the server picked for it (web/api/_perps-all.mjs): the
/// one that trades it most, kept there until another venue clearly takes over.
struct PerpListing: Decodable, Identifiable, Equatable, Hashable {
    enum Venue: String, Decodable { case jupiter, phoenix, perpl }

    struct Elsewhere: Decodable, Equatable, Hashable {
        let venue: String
        let symbol: String
        let volume: Double
    }

    let symbol: String
    /// The venue's own name for it, which its market page and ticket take.
    let venueSymbol: String
    let name: String
    let kind: PhoenixMarket.Kind
    let logo: String?
    let price: Double?
    let change: Double?
    let volume: Double
    let venue: Venue
    let maxLeverage: Double
    let cover: Bool
    let alsoOn: [Elsewhere]

    var id: String { symbol }

    func matches(_ query: String) -> Bool {
        let needle = query.trimmingCharacters(in: .whitespaces).lowercased()
        return needle.isEmpty || symbol.lowercased().contains(needle) || name.lowercased().contains(needle)
    }
}

@MainActor @Observable
final class PerpsAll {
    static let shared = PerpsAll()

    private(set) var listings: [PerpListing] = []
    private(set) var failed = false

    func listing(_ symbol: String) -> PerpListing? {
        let wanted = symbol.uppercased()
        return listings.first { $0.symbol.uppercased() == wanted }
    }

    func load() async {
        struct Body: Decodable { let markets: [PerpListing] }
        var components = URLComponents(url: SolanaPerpsAPI.base, resolvingAgainstBaseURL: false)!
        components.queryItems = [.init(name: "view", value: "perps-all")]
        let request = URLRequest(url: components.url!, timeoutInterval: 30)
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              (response as? HTTPURLResponse)?.statusCode == 200,
              let body = try? JSONDecoder().decode(Body.self, from: data), !body.markets.isEmpty else {
            if listings.isEmpty { failed = true }
            return
        }
        if body.markets != listings { listings = body.markets }
        failed = false
    }

    func keepFresh(every seconds: Double = 30) async {
        while !Task.isCancelled {
            await load()
            try? await Task.sleep(for: .seconds(seconds))
        }
    }
}
