import DeskAuth
import DeskUI
import SwiftUI

/// Followers, Following and Suggested for one person, with a search over the list.
struct FollowListsScreen: View {
    enum Tab: String, CaseIterable, Identifiable {
        case followers = "Followers", following = "Following", suggested = "Suggested"
        var id: String { rawValue }
    }

    let address: String
    let model: AppModel
    @State var tab: Tab
    /// Traders followed for alerts live in Signals; Following points there from your own list.
    var onTraders: (() -> Void)? = nil

    @State private var query = ""
    @State private var rows: [SocialAPI.Person] = []
    @State private var loading = true
    @State private var failed = false
    @State private var opened: String?
    @State private var problem: String?
    @Environment(\.dismiss) private var dismiss

    private var me: String? { model.address?.checksummed }
    private var isMine: Bool { address.caseInsensitiveCompare(me ?? "") == .orderedSame }
    private var graph: SocialAPI.Graph? { SocialGraph.shared.graph(address) }
    private var tradersFollowed: Int {
        Set((UserDefaults.standard.stringArray(forKey: TraderDirectory.storageKey) ?? []).map { $0.lowercased() })
            .union(TrackedWallets.shared.list.map(\.id)).count
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker("List", selection: $tab) {
                    ForEach(availableTabs) { item in Text(label(item)).tag(item) }
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 20)
                .padding(.top, 6)

                List {
                    if tab == .following, isMine, tradersFollowed > 0, let onTraders {
                        Button {
                            dismiss()
                            onTraders()
                        } label: {
                            Label("\(tradersFollowed) trader\(tradersFollowed == 1 ? "" : "s") you follow for alerts", systemImage: "bell.badge")
                                .font(.subheadline.weight(.semibold))
                        }
                    }
                    if loading && rows.isEmpty {
                        ForEach(0..<6, id: \.self) { _ in SkeletonList(rows: 1, avatarSize: 44, spacing: 0) }
                    } else if rows.isEmpty {
                        Text(emptyText)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .listRowBackground(Color.clear)
                    } else {
                        ForEach(rows) { person in
                            PersonRow(person: person, isSelf: person.address.caseInsensitiveCompare(me ?? "") == .orderedSame) {
                                await toggle(person)
                            }
                            .contentShape(Rectangle())
                            .onTapGesture { opened = person.address }
                        }
                    }
                    if let problem {
                        Label(problem, systemImage: "exclamationmark.circle.fill")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(DeskColor.fall.color)
                            .listRowBackground(Color.clear)
                    }
                }
                .scrollContentBackground(.hidden)
                .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search \(tab.rawValue.lowercased())")
            }
            .background(Color.black.ignoresSafeArea())
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } } }
            .navigationDestination(item: $opened) { address in TrackedWalletProfile(address: address, model: model) }
            .task(id: "\(tab.rawValue)|\(query)") { await load() }
        }
        .preferredColorScheme(.dark)
    }

    private var availableTabs: [Tab] { isMine ? Tab.allCases : [.followers, .following] }

    private var title: String {
        if isMine { return IdentityDirectory.shared.identity(for: address)?.handle ?? "You" }
        return IdentityDirectory.shared.identity(for: address)?.handle ?? IdentityDirectory.shared.displayName(for: address)
    }

    private func label(_ item: Tab) -> String {
        switch item {
        case .followers: graph.map { "\($0.followers) Followers" } ?? "Followers"
        case .following: graph.map { "\($0.following) Following" } ?? "Following"
        case .suggested: "Suggested"
        }
    }

    private var emptyText: String {
        if !query.isEmpty { return "Nobody matches \u{201C}\(query)\u{201D}." }
        switch tab {
        case .followers: return isMine ? "No followers yet. Share your profile and trades to get some." : "No followers yet."
        case .following: return isMine ? "You don't follow anyone on Desk yet. Try Suggested." : "Not following anyone yet."
        case .suggested: return "No suggestions right now."
        }
    }

    private func load() async {
        loading = true
        failed = false
        defer { loading = false }
        if !query.isEmpty { try? await Task.sleep(for: .milliseconds(300)) }
        if Task.isCancelled { return }
        async let graphRead: Void = SocialGraph.shared.load(address, viewer: me)
        do {
            switch tab {
            case .followers: rows = try await SocialAPI.list(address, which: "followers", query: query, viewer: me)
            case .following: rows = try await SocialAPI.list(address, which: "following", query: query, viewer: me)
            case .suggested:
                let found = try await SocialAPI.suggested(viewer: me)
                rows = query.isEmpty ? found : found.filter { ($0.tag ?? "").contains(query.lowercased()) || ($0.name ?? "").localizedCaseInsensitiveContains(query) }
            }
            await IdentityDirectory.shared.resolve(rows.map(\.address))
        } catch {
            failed = true
        }
        _ = await graphRead
    }

    private func toggle(_ person: SocialAPI.Person) async {
        problem = nil
        let on = !person.viewerFollows
        if let index = rows.firstIndex(where: { $0.id == person.id }) { rows[index].viewerFollows = on }
        do {
            try await SocialGraph.shared.setFollowing(person.address, on, model: model)
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
        } catch PasskeyFailure.cancelledByUser {
            if let index = rows.firstIndex(where: { $0.id == person.id }) { rows[index].viewerFollows = !on }
        } catch {
            if let index = rows.firstIndex(where: { $0.id == person.id }) { rows[index].viewerFollows = !on }
            problem = (error as? SocialAPI.Failure)?.sentence ?? (error as? PasskeyFailure)?.sentence ?? "That didn't go through. Try again."
        }
    }
}

private struct PersonRow: View {
    let person: SocialAPI.Person
    let isSelf: Bool
    let onFollow: () async -> Void
    @State private var working = false

    private var title: String { person.name ?? person.handle ?? IdentityDirectory.shared.displayName(for: person.address) }

    var body: some View {
        HStack(spacing: 12) {
            TraderAvatar(address: person.address, size: 44)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.system(size: 16, weight: .semibold, design: .rounded)).lineLimit(1)
                Text(subtitle).font(.system(size: 13, weight: .medium, design: .rounded)).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer(minLength: 8)
            if !isSelf {
                Button {
                    working = true
                    Task { await onFollow(); working = false }
                } label: {
                    Text(person.viewerFollows ? "Following" : "Follow")
                        .font(.system(size: 13, weight: .bold, design: .rounded))
                        .frame(minWidth: 84)
                        .frame(height: 32)
                }
                .buttonStyle(.plain)
                .foregroundStyle(person.viewerFollows ? DeskColor.nightText.color : .black)
                .background(person.viewerFollows ? Color.white.opacity(0.1) : DeskColor.rise.color, in: Capsule())
                .disabled(working)
                .opacity(working ? 0.6 : 1)
            }
        }
        .padding(.vertical, 4)
        .listRowBackground(Color.clear)
    }

    private var subtitle: String {
        let followers = "\(person.followers) follower\(person.followers == 1 ? "" : "s")"
        if let handle = person.handle, person.name != nil { return "\(handle) · \(followers)" }
        return followers
    }
}

/// Under a Desk user's name: their bio, follower counts that open the lists, and Message.
struct SocialProfileBar: View {
    let address: String
    let model: AppModel
    var onMessage: () -> Void

    @State private var lists: FollowListsScreen.Tab?
    @State private var note: String?

    private var graph: SocialAPI.Graph? { SocialGraph.shared.graph(address) }
    private var bio: String? { IdentityDirectory.shared.identity(for: address)?.bio }
    private var isMine: Bool { address.caseInsensitiveCompare(model.address?.checksummed ?? "") == .orderedSame }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let bio, !bio.isEmpty {
                Text(bio)
                    .font(.system(size: 14, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightText.color.opacity(0.85))
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let graph, graph.onDesk || isMine {
                HStack(spacing: 14) {
                    Button { lists = .followers } label: {
                        (Text("\(graph.followers) ").bold() + Text(graph.followers == 1 ? "Follower" : "Followers"))
                    }
                    Button { lists = .following } label: {
                        (Text("\(graph.following) ").bold() + Text("Following"))
                    }
                    Spacer(minLength: 8)
                    if !isMine {
                        Button {
                            if graph.mutual { onMessage() } else { show("You can only message people who follow you back.") }
                        } label: {
                            Label("Message", systemImage: "bubble.left.fill")
                                .font(.system(size: 13, weight: .semibold, design: .rounded))
                                .lineLimit(1)
                                .fixedSize()
                                .padding(.horizontal, 12).frame(height: 32)
                        }
                        .buttonStyle(.plain)
                        .background(Color.white.opacity(graph.mutual ? 0.14 : 0.06), in: Capsule())
                        .opacity(graph.mutual ? 1 : 0.6)
                    }
                }
                .buttonStyle(.plain)
                .font(.system(size: 13, weight: .medium, design: .rounded))
                .foregroundStyle(DeskColor.nightText.color)
                if graph.followsViewer, !isMine {
                    Text(graph.mutual ? "You follow each other" : "Follows you")
                        .font(.system(size: 12, weight: .semibold, design: .rounded))
                        .foregroundStyle(DeskColor.nightMuted.color)
                }
            }
            if let note {
                Label(note, systemImage: "info.circle")
                    .font(.system(size: 12, weight: .semibold, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
                    .transition(.opacity)
            }
        }
        .task(id: address) { await SocialGraph.shared.load(address, viewer: model.address?.checksummed) }
        .sheet(item: $lists) { tab in FollowListsScreen(address: address, model: model, tab: tab) }
    }

    private func show(_ text: String) {
        withAnimation(.snappy) { note = text }
        Task {
            try? await Task.sleep(for: .seconds(2.5))
            withAnimation(.snappy) { if note == text { note = nil } }
        }
    }
}

/// "Following. You'll get their top moves.", shown for a moment at the top of a screen.
struct SocialNoticeOverlay: ViewModifier {
    func body(content: Content) -> some View {
        content.overlay(alignment: .top) {
            if let notice = SocialGraph.shared.notice {
                Label(notice, systemImage: "checkmark.circle.fill")
                    .font(.system(size: 13, weight: .semibold, design: .rounded))
                    .foregroundStyle(DeskColor.nightText.color)
                    .padding(.horizontal, 14)
                    .frame(height: 38)
                    .background(.ultraThinMaterial, in: Capsule())
                    .padding(.top, 8)
                    .transition(.move(edge: .top).combined(with: .opacity))
                    .task(id: notice) {
                        try? await Task.sleep(for: .seconds(2.4))
                        withAnimation(.snappy) { SocialGraph.shared.notice = nil }
                    }
            }
        }
        .animation(.snappy, value: SocialGraph.shared.notice)
    }
}

extension View {
    func socialNotice() -> some View { modifier(SocialNoticeOverlay()) }
}
