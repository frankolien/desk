import DeskUI
import SwiftUI
import UIKit

/// Reactions and comments on the feed's posts, and a Desk trader's own trades posted to it
/// (web/api/_social.mjs). People are known by this phone's install secret, as in the rooms.
@MainActor @Observable
final class PulseSocial {
    static let shared = PulseSocial()

    struct Counts: Decodable, Equatable {
        var reactions: [String: Int]
        var comments: Int
        var mine: [String]
    }
    struct Comment: Decodable, Identifiable, Equatable {
        let id: String
        let at: Double
        let who: String
        let address: String?
        let name: String?
        let text: String
        var date: Date { Date(timeIntervalSince1970: at / 1000) }
    }

    static let emojis: [(key: String, glyph: String)] = [("fire", "🔥"), ("rocket", "🚀"), ("eyes", "👀"), ("laugh", "😂")]
    private static let endpoint = "https://web-lovat-nine-49.vercel.app/api/activity"
    private struct Refusal: Decodable { let error: String }

    private(set) var counts: [String: Counts] = [:]
    /// Posts this phone shared, shown at the top until the feed carries them.
    private(set) var ownPosts: [PulsePost] = []

    func counts(for id: String) -> Counts { counts[id] ?? Counts(reactions: [:], comments: 0, mine: []) }

    private static func post<Body: Decodable>(_ view: String, _ payload: [String: Any]) async throws -> Body {
        var request = URLRequest(url: URL(string: "\(endpoint)?view=\(view)")!, timeoutInterval: 30)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: payload)
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            throw BetsAPI.Failure(sentence: (try? JSONDecoder().decode(Refusal.self, from: data))?.error ?? "That didn't go through. Try again.", reason: nil)
        }
        return try JSONDecoder().decode(Body.self, from: data)
    }

    func load(_ ids: [String]) async {
        guard !ids.isEmpty, let install = InstallSecret.value() else { return }
        struct Answer: Decodable { let counts: [String: Counts] }
        guard let answer: Answer = try? await Self.post("social", ["ids": Array(ids.prefix(150)), "install": install]) else { return }
        // A reaction tapped while this was on its way keeps what the tap set.
        for id in ids where !pendingReactions.contains(id) { counts[id] = answer.counts[id] }
    }

    private var pendingReactions: Set<String> = []

    /// On at once on screen; put back if the server says otherwise.
    func toggle(_ emoji: String, on id: String) {
        guard let install = InstallSecret.value() else { return }
        var now = counts(for: id)
        let was = now.mine.contains(emoji)
        now.mine = was ? now.mine.filter { $0 != emoji } : now.mine + [emoji]
        now.reactions[emoji] = max(0, (now.reactions[emoji] ?? 0) + (was ? -1 : 1))
        counts[id] = now
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        pendingReactions.insert(id)
        Task {
            struct Answer: Decodable { let on: Bool; let count: Int }
            defer { pendingReactions.remove(id) }
            guard let answer: Answer = try? await Self.post("social-react", ["id": id, "emoji": emoji, "install": install]) else {
                var back = counts(for: id)
                back.mine = was ? back.mine + [emoji] : back.mine.filter { $0 != emoji }
                back.reactions[emoji] = max(0, (back.reactions[emoji] ?? 0) + (was ? 1 : -1))
                counts[id] = back
                return
            }
            var settled = counts(for: id)
            settled.reactions[emoji] = answer.count
            settled.mine = answer.on ? Array(Set(settled.mine + [emoji])) : settled.mine.filter { $0 != emoji }
            counts[id] = settled
        }
    }

    func comments(on id: String) async -> [Comment] {
        var components = URLComponents(string: Self.endpoint)!
        components.queryItems = [.init(name: "view", value: "social-comments"), .init(name: "post", value: id)]
        struct Answer: Decodable { let comments: [Comment] }
        guard let url = components.url, let (data, response) = try? await URLSession.shared.data(from: url),
              (response as? HTTPURLResponse)?.statusCode == 200,
              let answer = try? JSONDecoder().decode(Answer.self, from: data) else { return [] }
        return answer.comments.filter { !Moderation.blockedWhos.contains($0.who) }
    }

    func comment(_ text: String, on id: String, address: String?, name: String?) async throws -> Comment {
        guard let install = InstallSecret.value() else { throw BetsAPI.Failure(sentence: "This phone can't comment yet.", reason: nil) }
        var payload: [String: Any] = ["id": id, "install": install, "text": text]
        if let address { payload["address"] = address }
        if let name { payload["name"] = name }
        struct Answer: Decodable { let comment: Comment }
        let answer: Answer = try await Self.post("social-comment", payload)
        var now = counts(for: id)
        now.comments += 1
        counts[id] = now
        return answer.comment
    }

    /// Posts this trader's own bet or perp opening to the feed. Desk's server checks the venue
    /// has it first, so this can take a few seconds after the trade.
    func share(kind: String, owner: String, address: String, event: String? = nil, market: String? = nil, note: String) async throws {
        guard let install = InstallSecret.value() else { throw BetsAPI.Failure(sentence: "This phone can't post yet.", reason: nil) }
        var payload: [String: Any] = ["install": install, "address": address, "owner": owner, "kind": kind, "note": note]
        if let event { payload["event"] = event }
        if let market { payload["market"] = market }
        if let name = IdentityDirectory.shared.identity(for: address)?.handle { payload["name"] = name }
        struct Answer: Decodable { let post: PulsePost }
        // The venue can take a few seconds to list a fresh trade: three tries, a little apart.
        var last: Error?
        for attempt in 0..<3 {
            do {
                let answer: Answer = try await Self.post("social-share", payload)
                ownPosts.insert(answer.post, at: 0)
                return
            } catch { last = error }
            try? await Task.sleep(for: .seconds(4 * Double(attempt + 1)))
        }
        throw last ?? BetsAPI.Failure(sentence: "That didn't post. Try again.", reason: nil)
    }

    /// The feed's posts with this phone's own shares first, until the feed carries them.
    /// Read while the feed draws, so it changes nothing.
    func merged(_ posts: [PulsePost]) -> [PulsePost] {
        let carried = Set(posts.map(\.id))
        return ownPosts.filter { !carried.contains($0.id) } + posts
    }
}

/// Under a card: the four reactions with their counts, and the comments.
struct PulseReactions: View {
    let post: PulsePost
    let onComments: () -> Void
    private var social: PulseSocial { .shared }

    var body: some View {
        let counts = social.counts(for: post.id)
        HStack(spacing: 6) {
            ForEach(PulseSocial.emojis, id: \.key) { emoji in
                let mine = counts.mine.contains(emoji.key)
                let count = counts.reactions[emoji.key] ?? 0
                Button { social.toggle(emoji.key, on: post.id) } label: {
                    HStack(spacing: 4) {
                        Text(emoji.glyph).font(.system(size: 15))
                        if count > 0 {
                            Text("\(count)").font(.system(size: 13, weight: .semibold, design: .rounded).monospacedDigit())
                                .contentTransition(.numericText())
                        }
                    }
                    .foregroundStyle(mine ? DeskColor.nightText.color : DeskColor.nightMuted.color)
                    .padding(.horizontal, 9)
                    .frame(height: 30)
                    .background(mine ? DeskColor.action.color.opacity(0.22) : Color.white.opacity(0.06), in: Capsule())
                    .overlay(Capsule().stroke(mine ? DeskColor.action.color.opacity(0.5) : .clear, lineWidth: 1))
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(emoji.key), \(count)")
            }
            Spacer(minLength: 4)
            Button(action: onComments) {
                HStack(spacing: 5) {
                    Image(systemName: "bubble.left").font(.system(size: 14, weight: .semibold))
                    Text(counts.comments > 0 ? "\(counts.comments)" : "Reply")
                        .font(.system(size: 13, weight: .semibold, design: .rounded).monospacedDigit())
                }
                .foregroundStyle(DeskColor.nightMuted.color)
                .padding(.horizontal, 10)
                .frame(height: 30)
                .background(Color.white.opacity(0.06), in: Capsule())
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
        }
        .animation(.snappy(duration: 0.18), value: counts)
    }
}

/// A post's comments, newest at the bottom, with a field to add one.
struct PulseCommentsSheet: View {
    let post: PulsePost
    let model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var comments: [PulseSocial.Comment] = []
    @State private var loaded = false
    @State private var draft = ""
    @State private var sending = false
    @State private var problem: String?
    @FocusState private var typing: Bool

    private var address: String? { model.address?.checksummed }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 16) {
                        if !loaded {
                            ProgressView().frame(maxWidth: .infinity).padding(.top, 40)
                        } else if comments.isEmpty {
                            Text("No replies yet. Say what you think of this one.")
                                .font(.system(size: 14, weight: .medium, design: .rounded))
                                .foregroundStyle(DeskColor.nightMuted.color)
                                .frame(maxWidth: .infinity)
                                .padding(.top, 40)
                        }
                        ForEach(comments) { row($0) }
                    }
                    .padding(16)
                }
                .defaultScrollAnchor(.bottom)
                composer
            }
            .background(Color.black.ignoresSafeArea())
            .navigationTitle(post.headline)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .preferredColorScheme(.dark)
        .presentationDetents([.medium, .large])
        .task {
            comments = await PulseSocial.shared.comments(on: post.id)
            loaded = true
        }
    }

    private func row(_ comment: PulseSocial.Comment) -> some View {
        HStack(alignment: .top, spacing: 10) {
            TraderAvatar(address: comment.address ?? comment.who, size: 32)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(comment.name ?? comment.address.map { IdentityDirectory.shared.displayName(for: $0) } ?? Persona.nickname(comment.who))
                        .font(.system(size: 14, weight: .semibold, design: .rounded))
                    Text(PulseTime.ago(comment.date))
                        .font(.system(size: 12, weight: .medium, design: .rounded))
                        .foregroundStyle(DeskColor.nightMuted.color)
                }
                Text(comment.text)
                    .font(.system(size: 15, design: .rounded))
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
        }
        .contextMenu {
            Button("Report", systemImage: "flag") {
                Task { _ = await Moderation.reportMessage(ChatMessage(id: comment.id, at: Int64(comment.at), who: comment.who, address: comment.address, name: comment.name, text: comment.text), market: "FEED") }
            }
            Button("Block", systemImage: "hand.raised", role: .destructive) {
                Moderation.block(comment.who)
                comments.removeAll { $0.who == comment.who }
            }
        }
    }

    private var composer: some View {
        VStack(spacing: 6) {
            if let problem {
                Text(problem).font(.footnote).foregroundStyle(DeskColor.fall.color).frame(maxWidth: .infinity, alignment: .leading)
            }
            HStack(spacing: 8) {
                TextField("Add a reply", text: $draft, axis: .vertical)
                    .lineLimit(1...4)
                    .focused($typing)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                Button {
                    send()
                } label: {
                    Image(systemName: sending ? "ellipsis" : "arrow.up")
                        .font(.system(size: 15, weight: .bold))
                        .frame(width: 38, height: 38)
                }
                .deskGlassAction(tint: DeskColor.action.color, height: 38, cornerRadius: 19)
                .frame(width: 38)
                .disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || sending)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(.bar)
    }

    private func send() {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        sending = true
        problem = nil
        Task {
            do {
                let name = address.flatMap { IdentityDirectory.shared.identity(for: $0)?.handle }
                let posted = try await PulseSocial.shared.comment(text, on: post.id, address: address, name: name)
                withAnimation(.snappy) { comments.append(posted) }
                draft = ""
            } catch let failure as BetsAPI.Failure {
                problem = failure.sentence
            } catch {
                problem = "That didn't send. Try again."
            }
            sending = false
        }
    }
}

/// After a trade: post it to the feed, with an optional line about why.
struct ShareToFeedButton: View {
    let kind: String
    let model: AppModel
    var event: String? = nil
    var market: String? = nil
    @State private var asking = false
    @State private var note = ""
    @State private var state: Phase = .idle
    enum Phase: Equatable { case idle, posting, posted, failed(String) }

    var body: some View {
        Group {
            switch state {
            case .posted:
                Label("Posted to the feed", systemImage: "checkmark.circle.fill")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(DeskColor.rise.color)
            case .posting:
                HStack(spacing: 8) { ProgressView().controlSize(.small); Text("Posting…") }.font(.footnote)
            default:
                VStack(spacing: 4) {
                    Button { asking = true } label: { Label("Share to the feed", systemImage: "person.2.wave.2") }
                        .deskSecondaryButton()
                    if case .failed(let sentence) = state {
                        Text(sentence).font(.caption).foregroundStyle(DeskColor.fall.color).multilineTextAlignment(.center)
                    }
                }
            }
        }
        .alert("Share to the feed", isPresented: $asking) {
            TextField("Why this trade? (optional)", text: $note)
            Button("Post") { post() }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Everyone on Desk sees this trade with your name. The amount comes from the venue's record.")
        }
    }

    private func post() {
        guard let address = model.address?.checksummed, let owner = PredictionsAccount.shared.owner else {
            state = .failed("Sign in to post.")
            return
        }
        state = .posting
        Task {
            do {
                try await PulseSocial.shared.share(kind: kind, owner: owner, address: address, event: event, market: market, note: note)
                withAnimation(.snappy) { state = .posted }
            } catch let failure as BetsAPI.Failure {
                state = .failed(failure.sentence)
            } catch {
                state = .failed("That didn't post. Try again.")
            }
        }
    }
}
