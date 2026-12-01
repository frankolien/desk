import DeskAuth
import DeskUI
import SwiftUI

/// Your conversations with people you follow who follow you back, newest first.
struct MessagesInbox: View {
    let model: AppModel
    @State private var conversations: [MessagesAPI.Conversation] = []
    @State private var loading = true
    @State private var problem: String?
    @State private var opened: String?
    @State private var showsPeople = false
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                if loading && conversations.isEmpty {
                    SkeletonList(rows: 5, avatarSize: 48, spacing: 18).listRowBackground(Color.clear)
                } else if conversations.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("No messages yet").font(.headline)
                        Text(problem ?? "You can message anyone you follow who follows you back.")
                            .font(.subheadline).foregroundStyle(.secondary)
                        Button("Find people") { showsPeople = true }
                            .font(.subheadline.weight(.semibold))
                            .padding(.top, 4)
                    }
                    .listRowBackground(Color.clear)
                } else {
                    ForEach(conversations) { conversation in
                        Button { opened = conversation.with } label: { ConversationRow(conversation: conversation) }
                            .buttonStyle(.plain)
                            .listRowBackground(Color.clear)
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(Color.black.ignoresSafeArea())
            .navigationTitle("Messages")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    Button { showsPeople = true } label: { Image(systemName: "square.and.pencil") }
                        .accessibilityLabel("New message")
                }
            }
            .navigationDestination(item: $opened) { peer in ChatScreen(peer: peer, model: model, inStack: true) }
            .refreshable { await load() }
            .task { await load() }
            .task {
                // New messages appear while the inbox is open.
                while !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(8))
                    if opened == nil { await load() }
                }
            }
            .onChange(of: opened) { _, peer in if peer == nil { Task { await load() } } }
            .sheet(isPresented: $showsPeople) {
                if let me = model.address?.checksummed {
                    FollowListsScreen(address: me, model: model, tab: .following)
                }
            }
        }
        .preferredColorScheme(.dark)
    }

    private func load() async {
        defer { loading = false }
        do {
            let answer = try await MessagesAPI.inbox(model: model)
            conversations = answer.conversations
            problem = nil
            await MessagesAPI.registerPush(model: model)
            await IdentityDirectory.shared.resolve(conversations.map(\.with))
        } catch PasskeyFailure.cancelledByUser {
            problem = "Sign in with Face ID to see your messages."
        } catch {
            problem = (error as? SocialAPI.Failure)?.sentence ?? "Messages couldn't be loaded. Pull to try again."
        }
    }
}

private struct ConversationRow: View {
    let conversation: MessagesAPI.Conversation

    private var title: String {
        conversation.name ?? conversation.tag.map { "@" + $0 } ?? IdentityDirectory.shared.displayName(for: conversation.with)
    }

    var body: some View {
        HStack(spacing: 12) {
            TraderAvatar(address: conversation.with, size: 48)
            VStack(alignment: .leading, spacing: 3) {
                HStack {
                    Text(title).font(.system(size: 16, weight: .semibold, design: .rounded)).lineLimit(1)
                    Spacer(minLength: 6)
                    if let last = conversation.last {
                        Text(Date(timeIntervalSince1970: last.at / 1000), format: .relative(presentation: .numeric))
                            .font(.system(size: 12, weight: .medium, design: .rounded))
                            .foregroundStyle(.secondary)
                    }
                }
                HStack {
                    Text(preview)
                        .font(.system(size: 14, weight: conversation.unread > 0 ? .semibold : .regular, design: .rounded))
                        .foregroundStyle(conversation.unread > 0 ? DeskColor.nightText.color : DeskColor.nightMuted.color)
                        .lineLimit(1)
                    Spacer(minLength: 6)
                    if conversation.unread > 0 {
                        Circle().fill(DeskColor.rise.color).frame(width: 9, height: 9).accessibilityLabel("Unread")
                    }
                }
            }
        }
        .padding(.vertical, 6)
        .contentShape(Rectangle())
    }

    private var preview: String {
        guard let last = conversation.last else { return "" }
        return (last.mine ? "You: " : "") + last.text
    }
}

/// One conversation: messages oldest at the top, a send bar at the bottom.
struct ChatScreen: View {
    let peer: String
    let model: AppModel
    /// Pushed inside the inbox's stack, rather than shown on its own as a sheet.
    var inStack = false

    @State private var messages: [MessagesAPI.Message] = []
    @State private var draft = ""
    @State private var sending = false
    @State private var loaded = false
    @State private var mutual = true
    @State private var blocked = false
    @State private var blockedByThem = false
    @State private var problem: String?
    @State private var confirmsBlock = false
    @State private var reported = false
    @FocusState private var typing: Bool
    @Environment(\.dismiss) private var dismiss

    private var me: String { model.address?.checksummed.lowercased() ?? "" }
    private var title: String {
        IdentityDirectory.shared.identity(for: peer)?.name
            ?? IdentityDirectory.shared.identity(for: peer)?.handle
            ?? IdentityDirectory.shared.displayName(for: peer)
    }
    private var canSend: Bool { mutual && !blocked && !blockedByThem }

    var body: some View {
        if inStack { content } else { NavigationStack { content } }
    }

    private var content: some View {
        ScrollViewReader { reader in
            ScrollView {
                LazyVStack(spacing: 6) {
                    if loaded && messages.isEmpty {
                        Text(canSend ? "Say hi. This is the start of your conversation." : "")
                            .font(.footnote).foregroundStyle(.secondary).padding(.top, 40)
                    }
                    ForEach(messages) { message in
                        Bubble(message: message, mine: message.from == me)
                            .id(message.id)
                            .contextMenu {
                                Button { UIPasteboard.general.string = message.text } label: { Label("Copy", systemImage: "doc.on.doc") }
                                if message.from != me {
                                    Button(role: .destructive) { Task { await report(message.id) } } label: { Label("Report", systemImage: "flag") }
                                }
                            }
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
            }
            .scrollDismissesKeyboard(.interactively)
            .defaultScrollAnchor(.bottom)
            .onChange(of: messages.last?.id) { _, id in
                if let id { withAnimation(.snappy) { reader.scrollTo(id, anchor: .bottom) } }
            }
        }
        .safeAreaInset(edge: .bottom) { sendBar }
        .background(Color.black.ignoresSafeArea())
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if !inStack { ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } } }
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    Button(role: blocked ? nil : .destructive) { if blocked { Task { await setBlocked(false) } } else { confirmsBlock = true } } label: {
                        Label(blocked ? "Unblock" : "Block", systemImage: "hand.raised")
                    }
                    Button(role: .destructive) { Task { await report(nil) } } label: { Label("Report", systemImage: "flag") }
                } label: { Image(systemName: "ellipsis.circle") }
            }
        }
        .confirmationDialog("Block \(title)?", isPresented: $confirmsBlock, titleVisibility: .visible) {
            Button("Block", role: .destructive) { Task { await setBlocked(true) } }
        } message: {
            Text("Neither of you will be able to message the other, and this conversation leaves your inbox.")
        }
        .task { await load() }
        .task {
            // Polls while open; a push brings the phone here when it's closed.
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(4))
                await load(quietly: true)
            }
        }
        .preferredColorScheme(.dark)
    }

    @ViewBuilder private var sendBar: some View {
        VStack(spacing: 6) {
            if let notice {
                Text(notice)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(problem != nil ? DeskColor.fall.color : DeskColor.nightMuted.color)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            HStack(alignment: .bottom, spacing: 8) {
                TextField("Message", text: $draft, axis: .vertical)
                    .lineLimit(1...5)
                    .focused($typing)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .deskGlass(in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                    .disabled(!canSend)
                Button { Task { await send() } } label: {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 16, weight: .bold))
                        .frame(width: 40, height: 40)
                        .foregroundStyle(.black)
                        .background(DeskColor.rise.color, in: Circle())
                }
                .buttonStyle(.plain)
                .disabled(sending || !canSend || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .opacity(sending || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? 0.5 : 1)
                .accessibilityLabel("Send")
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(.bar)
    }

    private var notice: String? {
        if let problem { return problem }
        if reported { return "Reported. Thanks for telling us." }
        if blocked { return "You blocked them. Unblock from the menu to message again." }
        if blockedByThem { return "You can't message them." }
        if loaded && !mutual { return "You can only message people who follow you back." }
        return nil
    }

    private func load(quietly: Bool = false) async {
        do {
            let thread = try await MessagesAPI.thread(with: peer, model: model)
            if thread.messages != messages { messages = thread.messages }
            mutual = thread.mutual
            blocked = thread.blocked
            blockedByThem = thread.blockedByThem
            if !quietly { problem = nil }
        } catch PasskeyFailure.cancelledByUser {
            if !quietly { problem = "Sign in with Face ID to read this conversation." }
        } catch {
            if !quietly { problem = (error as? SocialAPI.Failure)?.sentence ?? "This conversation couldn't be loaded." }
        }
        loaded = true
    }

    private func send() async {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        sending = true
        defer { sending = false }
        do {
            let sent = try await MessagesAPI.send(text, to: peer, model: model)
            draft = ""
            problem = nil
            if !messages.contains(where: { $0.id == sent.id }) { messages.append(sent) }
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
        } catch PasskeyFailure.cancelledByUser {
            return
        } catch {
            problem = (error as? SocialAPI.Failure)?.sentence ?? "That didn't send. Try again."
            if (error as? SocialAPI.Failure)?.reason == "mutual" { mutual = false }
        }
    }

    private func setBlocked(_ on: Bool) async {
        do {
            try await MessagesAPI.block(peer, on: on, model: model)
            blocked = on
            problem = nil
        } catch {
            problem = (error as? SocialAPI.Failure)?.sentence ?? "That didn't go through."
        }
    }

    private func report(_ id: String?) async {
        do {
            try await MessagesAPI.report(peer, message: id, model: model)
            reported = true
            problem = nil
        } catch {
            problem = (error as? SocialAPI.Failure)?.sentence ?? "The report didn't go through."
        }
    }
}

private struct Bubble: View {
    let message: MessagesAPI.Message
    let mine: Bool

    var body: some View {
        HStack {
            if mine { Spacer(minLength: 50) }
            VStack(alignment: mine ? .trailing : .leading, spacing: 3) {
                Text(message.text)
                    .font(.system(size: 15, weight: .medium, design: .rounded))
                    .foregroundStyle(mine ? .black : DeskColor.nightText.color)
                    .padding(.horizontal, 13)
                    .padding(.vertical, 9)
                    .background(mine ? DeskColor.rise.color : Color.white.opacity(0.1), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                Text(message.date, format: .dateTime.hour().minute())
                    .font(.system(size: 10, weight: .medium, design: .rounded))
                    .foregroundStyle(.secondary)
            }
            if !mine { Spacer(minLength: 50) }
        }
    }
}

/// Messages wired into the app's shell: the side menu's Messages row and follower count, and a
/// new-message notification opening its conversation.
struct SocialShellLinks: ViewModifier {
    let model: AppModel
    var closeOthers: () -> Void

    private struct Peer: Identifiable { let id: String }
    @State private var showsInbox = false
    @State private var chat: Peer?
    @State private var showsLists = false
    private var listTab: FollowListsScreen.Tab {
        let arguments = ProcessInfo.processInfo.arguments
        if arguments.contains("-social-suggested") { return .suggested }
        return arguments.contains("-social-following") ? .following : .followers
    }

    func body(content: Content) -> some View {
        content
            .task {
                DeskMenuLinks.shared.messages = { showsInbox = true }
                #if DEBUG
                try? await Task.sleep(for: .seconds(3))
                SocialDemo.openScreens()
                if SocialDemo.isOn, ProcessInfo.processInfo.arguments.contains("-social-lists") { showsLists = true }
                #endif
            }
            .task(id: model.address) {
                guard let me = model.address?.checksummed else { return }
                await SocialGraph.shared.load(me, viewer: nil)
            }
            .onChange(of: ownFollowers, initial: true) { _, count in DeskMenuLinks.shared.followers = count }
            .onChange(of: MessagesOpenRequest.shared.peer, initial: true) { _, peer in
                guard let peer else { return }
                MessagesOpenRequest.shared.peer = nil
                closeOthers()
                chat = Peer(id: peer)
            }
            .sheet(isPresented: $showsInbox) { MessagesInbox(model: model) }
            .sheet(isPresented: $showsLists) {
                if let me = model.address?.checksummed { FollowListsScreen(address: me, model: model, tab: listTab) }
            }
            .sheet(item: $chat) { peer in ChatScreen(peer: peer.id, model: model) }
    }

    private var ownFollowers: Int? {
        model.address.flatMap { SocialGraph.shared.graph($0.checksummed)?.followers }
    }
}
