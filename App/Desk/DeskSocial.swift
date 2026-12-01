import Foundation
import Observation
import Security

/// Desk users following each other (web/api/_follows.mjs). The server only trusts a token it
/// handed out after checking a wallet signature; the token lives in this phone's keychain.
enum SocialAPI {
    struct Failure: Error, LocalizedError {
        let sentence: String
        var reason: String?
        var errorDescription: String? { sentence }
    }

    struct Graph: Decodable, Equatable {
        let address: String
        let onDesk: Bool
        let followers: Int
        let following: Int
        let viewerFollows: Bool
        let followsViewer: Bool
        let mutual: Bool
    }

    struct Person: Decodable, Identifiable, Hashable {
        let address: String
        let name: String?
        let tag: String?
        let avatar: String?
        let followers: Int
        var viewerFollows: Bool
        var id: String { address }
        var handle: String? { tag.map { "@" + $0 } }
    }

    static let endpoint = "https://web-lovat-nine-49.vercel.app/api/activity"
    private struct Refusal: Decodable { let error: String; let reason: String? }

    static func post<Body: Decodable>(_ view: String, _ payload: [String: Any]) async throws -> Body {
        #if DEBUG
        if let demo = SocialDemo.answer(view, payload) { return try JSONDecoder().decode(Body.self, from: demo) }
        #endif
        var request = URLRequest(url: URL(string: "\(endpoint)?view=\(view)")!, timeoutInterval: 30)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: payload)
        return try await send(request)
    }

    static func get<Body: Decodable>(_ view: String, _ query: [String: String?]) async throws -> Body {
        #if DEBUG
        if let demo = SocialDemo.answer(view, query.compactMapValues { $0 }) { return try JSONDecoder().decode(Body.self, from: demo) }
        #endif
        var components = URLComponents(string: endpoint)!
        components.queryItems = [URLQueryItem(name: "view", value: view)] + query.compactMap { key, value in value.map { URLQueryItem(name: key, value: $0) } }
        return try await send(URLRequest(url: components.url!, timeoutInterval: 20))
    }

    private static func send<Body: Decodable>(_ request: URLRequest) async throws -> Body {
        guard let (data, response) = try? await URLSession.shared.data(for: request) else {
            throw Failure(sentence: "Desk couldn't be reached. Try again.")
        }
        guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            let refusal = try? JSONDecoder().decode(Refusal.self, from: data)
            throw Failure(sentence: refusal?.error ?? "That didn't go through. Try again.", reason: refusal?.reason)
        }
        return try JSONDecoder().decode(Body.self, from: data)
    }

    static func graph(_ address: String, viewer: String?) async throws -> Graph {
        try await get("social-graph", ["address": address, "viewer": viewer])
    }

    static func list(_ address: String, which: String, query: String, viewer: String?) async throws -> [Person] {
        struct Answer: Decodable { let rows: [Person] }
        let answer: Answer = try await get("social-follows", ["address": address, "list": which, "q": query.isEmpty ? nil : query, "viewer": viewer])
        return answer.rows
    }

    static func suggested(viewer: String?) async throws -> [Person] {
        struct Answer: Decodable { let rows: [Person] }
        let answer: Answer = try await get("social-suggested", ["viewer": viewer])
        return answer.rows
    }
}

/// This phone's social token, one per wallet, made the first time it's needed.
enum SocialSession {
    private static let service = "com.opia.desk.social"

    static func stored(for address: String) -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: address.lowercased(),
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data, let token = String(data: data, encoding: .utf8), token.count == 64 else { return nil }
        return token
    }

    static func forget(_ address: String) {
        SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                       kSecAttrAccount as String: address.lowercased()] as CFDictionary)
    }

    private static func keep(_ token: String, for address: String) {
        forget(address)
        SecItemAdd([
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: address.lowercased(),
            kSecValueData as String: Data(token.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ] as CFDictionary, nil)
    }

    /// The token, signing in with one Face ID when there's none yet.
    @MainActor
    static func token(model: AppModel) async throws -> String {
        guard let address = model.address?.checksummed else { throw SocialAPI.Failure(sentence: "Open your account first.") }
        if let held = stored(for: address) { return held }
        #if DEBUG
        if SocialDemo.isOn { SocialDemo.me = address.lowercased(); return String(repeating: "d", count: 64) }
        #endif
        let timestamp = Int64(Date.now.timeIntervalSince1970 * 1000)
        let message = "Desk social\n\(address.lowercased())\n\(timestamp)"
        let signature = try await model.signPersonalMessage(message)
        struct Answer: Decodable { let token: String }
        let answer: Answer = try await SocialAPI.post("social-session", ["address": address, "timestamp": timestamp, "signature": signature])
        keep(answer.token, for: address)
        return answer.token
    }

    /// Runs `work` with the token; a token the server no longer knows is dropped and made again once.
    @MainActor
    static func with<T>(model: AppModel, _ work: (String) async throws -> T) async throws -> T {
        let token = try await token(model: model)
        do {
            return try await work(token)
        } catch let failure as SocialAPI.Failure where failure.reason == "session" {
            if let address = model.address?.checksummed { forget(address) }
            return try await work(try await self.token(model: model))
        }
    }
}

/// Follower counts and who-follows-whom, kept for the screens that show them.
@MainActor @Observable
final class SocialGraph {
    static let shared = SocialGraph()

    private(set) var graphs: [String: SocialAPI.Graph] = [:]
    /// Set for a moment after a follow, for the toast.
    var notice: String?

    func graph(_ address: String) -> SocialAPI.Graph? { graphs[address.lowercased()] }

    func load(_ address: String, viewer: String?) async {
        if let fresh = try? await SocialAPI.graph(address, viewer: viewer) { graphs[address.lowercased()] = fresh }
    }

    /// Follows or unfollows a Desk user, and turns their trade alerts on with a follow.
    func setFollowing(_ address: String, _ on: Bool, model: AppModel) async throws {
        struct Answer: Decodable { let following: Bool; let followers: Int }
        let answer: Answer = try await SocialSession.with(model: model) { token in
            try await SocialAPI.post("social-follow", ["token": token, "target": address, "on": on])
        }
        if let old = graphs[address.lowercased()] {
            graphs[address.lowercased()] = SocialAPI.Graph(
                address: old.address, onDesk: old.onDesk, followers: answer.followers, following: old.following,
                viewerFollows: answer.following, followsViewer: old.followsViewer, mutual: answer.following && old.followsViewer)
        }
        if let me = model.address?.checksummed { await load(me, viewer: nil) }
        let directory = TraderDirectory()
        if on {
            await directory.follow(address, name: IdentityDirectory.shared.identity(for: address)?.name ?? "")
            notice = "Following. You'll get their top moves."
        } else {
            directory.unfollowWallet(address)
        }
    }
}

/// Messages between Desk users who follow each other (web/api/_dm.mjs).
enum MessagesAPI {
    struct Message: Decodable, Identifiable, Equatable {
        let id: String
        let from: String
        let at: Double
        let text: String
        var date: Date { Date(timeIntervalSince1970: at / 1000) }
    }

    struct Thread: Decodable {
        let messages: [Message]
        let more: Bool
        let mutual: Bool
        let blocked: Bool
        let blockedByThem: Bool
    }

    struct Conversation: Decodable, Identifiable, Equatable {
        struct Last: Decodable, Equatable { let text: String; let at: Double; let mine: Bool }
        let with: String
        let name: String?
        let tag: String?
        let avatar: String?
        let last: Last?
        let unread: Int
        var id: String { with }
    }

    @MainActor
    static func inbox(model: AppModel) async throws -> (conversations: [Conversation], unread: Int) {
        struct Answer: Decodable { let conversations: [Conversation]; let unread: Int }
        let answer: Answer = try await SocialSession.with(model: model) { try await SocialAPI.post("social-dm-inbox", ["token": $0]) }
        return (answer.conversations, answer.unread)
    }

    @MainActor
    static func thread(with peer: String, before: Double? = nil, model: AppModel) async throws -> Thread {
        try await SocialSession.with(model: model) { token in
            var payload: [String: Any] = ["token": token, "with": peer]
            if let before { payload["before"] = before }
            return try await SocialAPI.post("social-dm-thread", payload)
        }
    }

    @MainActor
    static func send(_ text: String, to peer: String, model: AppModel) async throws -> Message {
        struct Answer: Decodable { let message: Message }
        let answer: Answer = try await SocialSession.with(model: model) { try await SocialAPI.post("social-dm-send", ["token": $0, "to": peer, "text": text]) }
        return answer.message
    }

    @MainActor
    static func block(_ peer: String, on: Bool, model: AppModel) async throws {
        struct Answer: Decodable { let blocked: Bool }
        let _: Answer = try await SocialSession.with(model: model) { try await SocialAPI.post("social-dm-block", ["token": $0, "who": peer, "on": on]) }
    }

    @MainActor
    static func report(_ peer: String, message: String?, model: AppModel) async throws {
        struct Answer: Decodable { let reported: Bool }
        let _: Answer = try await SocialSession.with(model: model) { token in
            var payload: [String: Any] = ["token": token, "who": peer]
            if let message { payload["id"] = message }
            return try await SocialAPI.post("social-dm-report", payload)
        }
    }

    /// Lets new messages push this phone. Does nothing without a push token or a session.
    @MainActor
    static func registerPush(model: AppModel) async {
        guard let address = model.address?.checksummed, let token = SocialSession.stored(for: address),
              let push = TradeAlerts.shared.pushRegistration else { return }
        struct Answer: Decodable { let devices: Int }
        let _: Answer? = try? await SocialAPI.post("social-dm-device", ["token": token, "device": push.token, "environment": push.environment])
    }
}

/// A conversation to open, from a notification or another screen.
@MainActor @Observable
final class MessagesOpenRequest {
    static let shared = MessagesOpenRequest()
    var peer: String?
}

#if DEBUG
/// `-social-demo`: the social screens answered from memory, with test people (all tagged
/// test_*), for screenshots without real accounts or signatures.
enum SocialDemo {
    static var isOn: Bool { ProcessInfo.processInfo.arguments.contains("-social-demo") }
    static let alice = "0x1111111111111111111111111111111111111111"
    static let bob = "0x2222222222222222222222222222222222222222"
    static let carol = "0x3333333333333333333333333333333333333333"
    nonisolated(unsafe) private static var sent: [[String: Any]] = []
    /// The account on this phone, so its own messages sit on its side.
    nonisolated(unsafe) static var me = "0x9999999999999999999999999999999999999999"

    private static func person(_ address: String, _ tag: String, _ followers: Int, _ follows: Bool) -> [String: Any] {
        ["address": address, "name": NSNull(), "tag": tag, "avatar": NSNull(), "followers": followers, "viewerFollows": follows]
    }

    static func answer(_ view: String, _ input: [String: Any]) -> Data? {
        guard isOn else { return nil }
        let now = Date.now.timeIntervalSince1970 * 1000
        let me = Self.me
        let body: Any
        switch view {
        case "social-graph":
            let address = (input["address"] as? String ?? "").lowercased()
            let peer = address == alice
            body = ["address": address, "onDesk": true, "followers": peer ? 128 : 3, "following": peer ? 41 : 2,
                    "viewerFollows": peer, "followsViewer": peer, "mutual": peer]
        case "social-follows":
            body = ["rows": input["list"] as? String == "followers"
                ? [person(alice, "test_alice", 128, true), person(carol, "test_carol", 7, false)]
                : [person(alice, "test_alice", 128, true), person(bob, "test_bob", 12, true)]]
        case "social-suggested":
            body = ["rows": [person(carol, "test_carol", 7, false), person("0x4444444444444444444444444444444444444444", "test_dan", 2, false)]]
        case "social-follow":
            body = ["following": input["on"] as? Bool ?? true, "followers": 129]
        case "social-dm-inbox":
            body = ["conversations": [
                ["with": alice, "name": NSNull(), "tag": "test_alice", "avatar": NSNull(), "last": ["text": "You see SOL holding 72?", "at": now - 120_000, "mine": false], "unread": 2],
                ["with": bob, "name": NSNull(), "tag": "test_bob", "avatar": NSNull(), "last": ["text": "Closed it, +$40", "at": now - 7_200_000, "mine": true], "unread": 0],
            ], "unread": 2]
        case "social-dm-thread":
            let base: [[String: Any]] = [
                ["id": "a", "from": alice, "at": now - 600_000, "text": "gm, you long SOL too?"],
                ["id": "b", "from": me, "at": now - 540_000, "text": "Yeah, 5x with cover at 69."],
                ["id": "c", "from": alice, "at": now - 120_000, "text": "You see SOL holding 72?"],
            ]
            body = ["messages": base + sent, "more": false, "mutual": true, "blocked": false, "blockedByThem": false]
        case "social-dm-send":
            let message: [String: Any] = ["id": UUID().uuidString, "from": me, "at": now, "text": input["text"] as? String ?? ""]
            sent.append(message)
            body = ["message": message]
        case "social-dm-block": body = ["blocked": input["on"] as? Bool ?? true]
        case "social-dm-report": body = ["reported": true]
        case "social-dm-device": body = ["devices": 1]
        case "social-session": body = ["token": String(repeating: "d", count: 64), "address": "", "expiresAt": now]
        default: return nil
        }
        return try? JSONSerialization.data(withJSONObject: body)
    }

    /// Screens to open on launch: -social-lists, -social-messages, -social-chat, -social-profile.
    @MainActor static func openScreens() {
        let arguments = ProcessInfo.processInfo.arguments
        guard isOn else { return }
        if arguments.contains("-social-messages") { DeskMenuLinks.shared.messages?() }
        if arguments.contains("-social-chat") { MessagesOpenRequest.shared.peer = alice }
    }
}
#endif
