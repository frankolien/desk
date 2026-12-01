import DeskUI
import Observation
import SwiftUI

/// Links into the side menu from elsewhere, and requests it hands to other tabs.
///
/// Hooks for the social work: set `messages` to open the messages screen (the row appears
/// only once it is set), and `followers` to the person's follower count (shown beside
/// Following when known).
@MainActor @Observable
final class DeskMenuLinks {
    static let shared = DeskMenuLinks()

    var messages: (() -> Void)?
    var followers: Int?
    /// Home opens Up or Down when this turns true, then sets it back.
    var opensUpDown = false
    /// Signals opens Following (where copy trading lives) when this turns true.
    var opensFollowing = false
}

enum DeskMenuAction {
    case profile, topTraders, copyTrading, predictions, upDown, perps
    case messages, activity, settings, support
}

/// The side menu: who you are, where to go, and the shortcuts. Slides in from the left over
/// whatever tab is showing; a tap outside or a swipe left closes it.
struct DeskMenuDrawer: View {
    let model: AppModel
    @Binding var isOpen: Bool
    let onAction: (DeskMenuAction) -> Void

    @GestureState private var drag: CGFloat = 0

    private var address: String { model.address?.checksummed ?? "" }

    private var followingCount: Int {
        let traders = UserDefaults.standard.stringArray(forKey: TraderDirectory.storageKey) ?? []
        return Set(traders.map { $0.lowercased() }).union(TrackedWallets.shared.list.map(\.id)).count
    }

    var body: some View {
        GeometryReader { proxy in
            let width = min(330, proxy.size.width * 0.82)
            ZStack(alignment: .leading) {
                Color.black
                    .opacity(isOpen ? 0.55 * (1 - min(1, -drag / width)) : 0)
                    .ignoresSafeArea()
                    .onTapGesture { close() }
                    .allowsHitTesting(isOpen)

                panel
                    .frame(width: width)
                    .frame(maxHeight: .infinity, alignment: .top)
                    .background(DeskColor.night.color.opacity(0.98).ignoresSafeArea())
                    .overlay(alignment: .trailing) {
                        Rectangle().fill(Color.white.opacity(0.08)).frame(width: 0.5).ignoresSafeArea()
                    }
                    .offset(x: isOpen ? min(0, drag) : -width - 20)
                    .gesture(
                        DragGesture(minimumDistance: 12)
                            .updating($drag) { value, state, _ in
                                if abs(value.translation.width) > abs(value.translation.height) { state = value.translation.width }
                            }
                            .onEnded { value in
                                if value.translation.width < -width * 0.3 || value.predictedEndTranslation.width < -width * 0.6 { close() }
                            }
                    )
            }
            .animation(.snappy(duration: 0.28), value: isOpen)
        }
    }

    private var panel: some View {
        VStack(alignment: .leading, spacing: 0) {
            identity
                .padding(.top, 14)
                .padding(.bottom, 26)

            group("Discover") {
                row("Top traders", "trophy", .topTraders)
                row("Copy trading", "arrow.triangle.2.circlepath", .copyTrading)
                row("Perps", "chart.line.uptrend.xyaxis", .perps)
                row("Predictions", "chart.pie", .predictions)
                row("Up or Down", "arrow.up.arrow.down", .upDown)
            }
            .padding(.bottom, 24)

            group("Shortcuts") {
                if DeskMenuLinks.shared.messages != nil { row("Messages", "bubble.left.and.bubble.right", .messages) }
                row("Activity", "clock.arrow.circlepath", .activity)
                row("Settings", "gearshape", .settings)
                row("Help", "questionmark.bubble", .support)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 20)
    }

    private var identity: some View {
        let identity = address.isEmpty ? nil : IdentityDirectory.shared.identity(for: address)
        let name = address.isEmpty ? nil : IdentityDirectory.shared.name(for: address)
        return Button { pick(.profile) } label: {
            VStack(alignment: .leading, spacing: 10) {
                TraderAvatar(address: address, size: 56)
                VStack(alignment: .leading, spacing: 3) {
                    Text(identity?.handle ?? name ?? (address.isEmpty ? "Your profile" : Persona.short(address)))
                        .font(.system(size: 20, weight: .bold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                        .lineLimit(1)
                    if let name, let handle = identity?.handle, name != handle {
                        Text(name)
                            .font(.system(size: 13, weight: .medium, design: .rounded))
                            .foregroundStyle(DeskColor.nightMuted.color)
                            .lineLimit(1)
                    }
                }
                HStack(spacing: 14) {
                    (Text("\(followingCount) ").bold() + Text("Following"))
                    if let followers = DeskMenuLinks.shared.followers {
                        (Text("\(followers) ").bold() + Text(followers == 1 ? "Follower" : "Followers"))
                    }
                }
                .font(.system(size: 13, weight: .medium, design: .rounded))
                .foregroundStyle(DeskColor.nightMuted.color)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(DeskPressStyle())
        .accessibilityLabel("Your profile")
    }

    private func group<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title)
                .font(.system(size: 12, weight: .semibold, design: .rounded))
                .foregroundStyle(DeskColor.nightMuted.color)
                .padding(.bottom, 6)
            content()
        }
    }

    private func row(_ title: String, _ symbol: String, _ action: DeskMenuAction) -> some View {
        Button { pick(action) } label: {
            HStack(spacing: 14) {
                Image(systemName: symbol)
                    .font(.system(size: 16, weight: .semibold))
                    .frame(width: 24)
                Text(title)
                    .font(.system(size: 16, weight: .semibold, design: .rounded))
                Spacer(minLength: 0)
            }
            .foregroundStyle(DeskColor.nightText.color)
            .frame(height: 46)
            .contentShape(Rectangle())
        }
        .buttonStyle(DeskPressStyle())
    }

    private func pick(_ action: DeskMenuAction) {
        UISelectionFeedbackGenerator().selectionChanged()
        close()
        onAction(action)
    }

    private func close() { isOpen = false }
}

