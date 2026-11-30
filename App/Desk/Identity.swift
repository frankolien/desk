import Foundation
import Observation

struct Identity: Codable, Hashable, Sendable {
    let address: String
    let name: String?
    let source: String?
    let avatar: String?
    let bio: String?
    let x: String?
    let farcaster: String?
    let perplAccount: String?
    /// The wallet's free Desk tag, without the @.
    var tag: String? = nil

    var avatarURL: URL? { avatar.flatMap(URL.init(string:)) }
    /// "@frank", when the wallet has claimed a Desk tag.
    var handle: String? { tag.map { "@" + $0 } }
    var isEmpty: Bool { name == nil && avatar == nil && perplAccount == nil }

    var sourceLabel: String? {
        switch source {
        case "desk": "Desk"
        case "nad": "Nad Name Service"
        case "nadfun": "nad.fun"
        case "ens": "ENS"
        case "sns": "Solana Name Service"
        case "farcaster": "Farcaster"
        case "kol": "Known trader"
        default: nil
        }
    }

    var profileURL: URL? {
        switch source {
        case "nad": URL(string: "https://app.nad.domains/name/\(name ?? "")")
        case "nadfun": URL(string: "https://nad.fun/profile/\(address)")
        case "ens": URL(string: "https://app.ens.domains/\(name ?? "")")
        case "farcaster": farcaster.flatMap { URL(string: "https://warpcast.com/\($0)") }
        default: nil
        }
    }

    var xURL: URL? { x.flatMap { URL(string: "https://x.com/\($0)") } }
}

/// One of the wallets a typed name might mean: which service knows it by that name, and what
/// it holds, so two wallets with one name can be told apart.
struct NameCandidate: Decodable, Hashable, Sendable {
    let address: String
    let source: String
    let chain: String
    let name: String?
    let portfolio: Double?

    var service: String {
        switch source {
        case "ens": "ENS"
        case "sns": "Solana Name Service"
        case "nad": "Nad Name Service"
        case "farcaster": "Farcaster"
        case "desk": "Desk"
        default: chain == "solana" ? "Solana wallet" : "Wallet"
        }
    }
}

@MainActor
@Observable
final class IdentityDirectory {
    enum NameResult {
        case wallet(address: String, identity: Identity?)
        case solana(name: String, address: String)
        /// More than one wallet answers to the name: the person searching picks.
        case several([NameCandidate])
        case notFound
        case unavailable
    }
    static let shared = IdentityDirectory()

    private(set) var identities: [String: Identity] = [:]
    private var fetchedAt: [String: Date] = [:]
    private var inFlight: Set<String> = []
    private var pinned: Set<String> = []

    private static let endpoint = "https://web-lovat-nine-49.vercel.app/api/traders"
    private static var lookupEndpoint: String {
        #if DEBUG
        let arguments = ProcessInfo.processInfo.arguments
        if let index = arguments.firstIndex(of: "-api-base"), index + 1 < arguments.count { return arguments[index + 1] + "/api/traders" }
        #endif
        return endpoint
    }
    private static let maxAge: TimeInterval = 86_400
    private static let batch = 50

    private struct Entry: Codable { let identity: Identity; let at: Date }
    private struct Response: Decodable { let identities: [String: Identity] }

    private static var file: URL {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("desk.identities.json")
    }

    init() {
        guard let data = try? Data(contentsOf: Self.file),
              let stored = try? JSONDecoder().decode([String: Entry].self, from: data) else { return }
        for (address, entry) in stored {
            identities[address] = entry.identity
            fetchedAt[address] = entry.at
        }
    }

    private func key(for address: String) -> String { address.hasPrefix("0x") ? address.lowercased() : address }

    func identity(for address: String) -> Identity? { identities[key(for: address)] }
    func name(for address: String) -> String? { identity(for: address)?.name }

    @discardableResult
    func rememberSolana(name: String, address: String) -> Identity {
        let identity = Identity(address: address, name: name, source: "sns", avatar: nil,
                                bio: nil, x: nil, farcaster: nil, perplAccount: nil)
        identities[address] = identity
        fetchedAt[address] = .now
        persist()
        return identity
    }

    func refresh(_ address: String) async {
        let key = key(for: address)
        fetchedAt[key] = nil
        pinned.remove(key)
        await resolve([key], fresh: true)
    }

    func resolve(_ addresses: [String], fresh: Bool = false) async {
        let now = Date.now
        var wanted: [String] = []
        var seen: Set<String> = []
        for raw in addresses {
            let address = key(for: raw)
            let evm = address.count == 42 && address.hasPrefix("0x")
            // Solana wallets have names too (.sol, through Bonfida's reverse lookup).
            guard evm || TrackedWallets.isSolana(address), seen.insert(address).inserted, !inFlight.contains(address) else { continue }
            if !fresh, let at = fetchedAt[address], now.timeIntervalSince(at) < Self.maxAge { continue }
            wanted.append(address)
        }
        guard !wanted.isEmpty else { return }
        inFlight.formUnion(wanted)
        defer { inFlight.subtract(wanted) }

        for start in stride(from: 0, to: wanted.count, by: Self.batch) {
            let chunk = Array(wanted[start..<min(start + Self.batch, wanted.count)]).sorted()
            var components = URLComponents(string: Self.endpoint)!
            components.queryItems = [
                URLQueryItem(name: "view", value: "identity"),
                URLQueryItem(name: "addresses", value: chunk.joined(separator: ",")),
            ]
            if fresh { components.queryItems?.append(URLQueryItem(name: "fresh", value: "1")) }
            guard let url = components.url,
                  let (data, _) = try? await ResponseCache.shared.data(from: url, maxStale: fresh ? 0 : 3_600),
                  let body = try? JSONDecoder().decode(Response.self, from: data) else { continue }
            for (address, identity) in body.identities where !pinned.contains(key(for: address)) {
                let key = key(for: address)
                // A searched .sol name may not be the owner's primary domain. Do not
                // replace that verified forward lookup with an empty reverse result.
                if identity.name == nil, identities[key]?.source == "sns", identities[key]?.name != nil {
                    fetchedAt[key] = now
                    continue
                }
                identities[key] = identity
                fetchedAt[key] = now
            }
        }
        persist()
    }

    private struct LookupResponse: Decodable {
        let address: String?
        let identity: Identity?
        let name: String?
        let chain: String?
        let candidates: [NameCandidate]?
    }

    func lookup(_ query: String) async -> NameResult {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count >= 3 else { return .notFound }
        // Solana wallets are people too, now that their tokens and perps trade here.
        if TrackedWallets.isSolana(trimmed) { return .wallet(address: trimmed, identity: identity(for: trimmed)) }
        if TrackedWallets.isEVM(trimmed) {
            return .wallet(address: trimmed.lowercased(), identity: identity(for: trimmed))
        }
        var components = URLComponents(string: Self.lookupEndpoint)!
        components.queryItems = [URLQueryItem(name: "view", value: "lookup"), URLQueryItem(name: "q", value: trimmed)]
        guard let url = components.url,
              let (data, response) = try? await URLSession.shared.data(from: url),
              let status = (response as? HTTPURLResponse)?.statusCode else { return .unavailable }
        if status == 404 { return .notFound }
        guard status == 200,
              let body = try? JSONDecoder().decode(LookupResponse.self, from: data),
              let address = body.address else { return .unavailable }
        if let many = body.candidates, many.count > 1 { return .several(many) }
        if body.chain == "solana" { return .solana(name: body.name ?? trimmed, address: address) }
        if let identity = body.identity {
            identities[address.lowercased()] = identity
            fetchedAt[address.lowercased()] = .now
            persist()
        }
        return .wallet(address: address, identity: body.identity)
    }

    enum TagAvailability { case free, taken(owner: String), invalid(String), unknown }

    /// Is this tag free? Asked as the person types it into their profile.
    func tagAvailability(_ tag: String) async -> TagAvailability {
        struct Answer: Decodable { let tag: String?; let available: Bool?; let address: String?; let reason: String? }
        var components = URLComponents(string: Self.endpoint)!
        components.queryItems = [URLQueryItem(name: "view", value: "tag"), URLQueryItem(name: "q", value: tag)]
        guard let url = components.url,
              let (data, response) = try? await URLSession.shared.data(from: url),
              (response as? HTTPURLResponse)?.statusCode == 200,
              let answer = try? JSONDecoder().decode(Answer.self, from: data) else { return .unknown }
        if let reason = answer.reason { return .invalid(reason) }
        if answer.available == true { return .free }
        if let owner = answer.address { return .taken(owner: owner) }
        return .unknown
    }

    func matches(_ query: String, limit: Int = 3) -> [Identity] {
        let wanted = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard wanted.count >= 2 else { return [] }
        return Array(identities.values.filter { ($0.name ?? "").lowercased().contains(wanted) || ($0.tag ?? "").lowercased().contains(wanted.replacingOccurrences(of: "@", with: "")) }.prefix(limit))
    }

    private func persist() {
        var stored: [String: Entry] = [:]
        for (address, identity) in identities {
            stored[address] = Entry(identity: identity, at: fetchedAt[address] ?? .now)
        }
        guard let data = try? JSONEncoder().encode(stored) else { return }
        try? data.write(to: Self.file, options: .atomic)
    }

    #if DEBUG
    func seedForReview(_ address: String, name: String, source: String, avatar: String?, bio: String? = nil, x: String? = nil, perplAccount: String? = nil) {
        identities[address.lowercased()] = Identity(address: address.lowercased(), name: name, source: source,
                                                    avatar: avatar, bio: bio, x: x, farcaster: nil, perplAccount: perplAccount)
        fetchedAt[address.lowercased()] = .now
        pinned.insert(address.lowercased())
    }
    #endif
}

/// A face for a wallet that hasn't given itself a picture: its animal on a gradient of two
/// colours of its own, the same on every screen and every phone, worked out from its address
/// alone. A real picture always wins. Names are never made up: a wallet without one of its own
/// is shown by its short address.
enum Persona {
    private static let animals: [(String, String)] = [
        ("Otter", "🦦"), ("Fox", "🦊"), ("Falcon", "🦅"), ("Wolf", "🐺"), ("Tiger", "🐯"), ("Panda", "🐼"),
        ("Koala", "🐨"), ("Lion", "🦁"), ("Owl", "🦉"), ("Shark", "🦈"), ("Dolphin", "🐬"), ("Whale", "🐳"),
        ("Octopus", "🐙"), ("Penguin", "🐧"), ("Frog", "🐸"), ("Turtle", "🐢"), ("Bear", "🐻"), ("Rabbit", "🐰"),
        ("Hamster", "🐹"), ("Monkey", "🐵"), ("Unicorn", "🦄"), ("Dragon", "🐉"), ("Eagle", "🦅"), ("Parrot", "🦜"),
        ("Flamingo", "🦩"), ("Peacock", "🦚"), ("Swan", "🦢"), ("Hedgehog", "🦔"), ("Sloth", "🦥"), ("Raccoon", "🦝"),
        ("Badger", "🦡"), ("Bison", "🦬"), ("Zebra", "🦓"), ("Giraffe", "🦒"), ("Camel", "🐫"), ("Llama", "🦙"),
        ("Kangaroo", "🦘"), ("Hippo", "🦛"), ("Rhino", "🦏"), ("Elephant", "🐘"), ("Gorilla", "🦍"), ("Leopard", "🐆"),
        ("Crab", "🦀"), ("Lobster", "🦞"), ("Squid", "🦑"), ("Seal", "🦭"), ("Beaver", "🦫"), ("Bat", "🦇"),
        ("Butterfly", "🦋"), ("Bee", "🐝"), ("Ladybug", "🐞"), ("Snail", "🐌"), ("Chick", "🐥"), ("Rooster", "🐓"),
        ("Cat", "🐱"), ("Dog", "🐶"), ("Mouse", "🐭"), ("Pig", "🐷"), ("Cow", "🐮"), ("Horse", "🐴"),
        ("Deer", "🦌"), ("Boar", "🐗"), ("Lizard", "🦎"), ("Puffer", "🐡"),
    ]

    /// A 64-bit hash of the address, the same on every device (FNV-1a).
    private static func hash(_ address: String) -> UInt64 {
        let key = address.hasPrefix("0x") ? address.lowercased() : address
        var value: UInt64 = 0xcbf2_9ce4_8422_2325
        for byte in key.utf8 { value = (value ^ UInt64(byte)) &* 0x0000_0100_0000_01b3 }
        return value
    }

    /// "5Lz6…888Q": a wallet with no name of its own is shown by its address. (A made-up name
    /// was tried on 24 Nov 2026 and dropped: it read as a person who doesn't exist.)
    static func short(_ address: String) -> String {
        address.count > 12 ? "\(address.prefix(4))…\(address.suffix(4))" : address
    }

    static func emoji(_ address: String) -> String { animals[Int((hash(address) >> 16) % UInt64(animals.count))].1 }

    /// Two hues for the avatar's background, picked to sit well on the app's black.
    static func hues(_ address: String) -> (Double, Double) {
        let base = Double((hash(address) >> 32) % 360) / 360
        return (base, (base + 0.11).truncatingRemainder(dividingBy: 1))
    }
}

extension IdentityDirectory {
    /// The name to show for a wallet: its own when it has one, else its Persona.
    func displayName(for address: String) -> String {
        let identity = identity(for: address)
        return identity?.name ?? identity?.handle ?? Persona.short(address)
    }

    /// Whether the name shown is the wallet's own, not one Desk made up for it.
    func hasOwnName(_ address: String) -> Bool {
        let identity = identity(for: address)
        return identity?.name != nil || identity?.handle != nil
    }
}
