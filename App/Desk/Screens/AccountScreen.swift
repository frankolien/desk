import DeskAuth
import DeskFlow
import DeskUI
import SwiftUI
import UIKit

struct AccountScreen: View {
    let model: AppModel

    @Environment(\.dismiss) private var dismiss
    @State private var showsWithdraw = false
    @State private var showsFunding = false
    @State private var showsNetwork = false
    @State private var showsCurrency = false
    @State private var showsNad = false
    @State private var showsRecord = false
    @Environment(\.openURL) private var openURL
    @State private var confirmsDelete = false
    @State private var deleteProblem: String?
    @State private var perplPage: PerplPage?
    @State private var didCopyAddress = false
    @State private var nad = NadNamesModel()

    private var versionDescription: String {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "1.0"
        let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "1"
        return "Desk v\(version) (\(build))"
    }

    var body: some View {
        NavigationStack {
            ZStack {
                DeskBackground()

                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 18) {
                        walletCard

                        settingsSection("FUNDS") {
                            SettingsRow(
                                icon: "dollarsign",
                                tint: .green,
                                title: "Balances",
                                subtitle: "Fund your wallet or trading balance",
                                value: model.collateral.value.map { "$\($0.display())" },
                                action: { showsFunding = true }
                            )

                            sectionDivider

                            SettingsRow(
                                icon: "arrow.up.right",
                                tint: .orange,
                                title: "Withdraw",
                                subtitle: "Face ID confirmation required",
                                action: { showsWithdraw = true }
                            )
                        }

                        if let address = model.address?.checksummed {
                            let tag = IdentityDirectory.shared.identity(for: address)?.tag
                            settingsSection("YOUR RECORD") {
                                SettingsRow(
                                    icon: "chart.line.uptrend.xyaxis",
                                    tint: .green,
                                    title: "Share your record",
                                    subtitle: "Your profit and win rate, as a card to post",
                                    action: { showsRecord = true }
                                )

                                sectionDivider

                                SettingsRow(
                                    icon: "person.crop.circle",
                                    tint: .blue,
                                    title: "Public profile",
                                    subtitle: "What people see when they open your link",
                                    value: tag.map { "@\($0)" },
                                    action: {
                                        let link = tag.map { "https://trydesk.trade/@\($0)" } ?? "https://trydesk.trade/app/wallet/\(address)"
                                        if let url = URL(string: link) { openURL(url) }
                                    }
                                )
                            }
                        }

                        if Showcase.nadNames {
                            settingsSection("IDENTITY") {
                                SettingsRow(
                                    icon: "at",
                                    tint: .purple,
                                    title: "Nad name",
                                    subtitle: nad.primary == nil ? "Show, set and manage your .nad identity" : "Primary name on Monad",
                                    value: nad.primary,
                                    action: { showsNad = true }
                                )
                            }
                        }

                        settingsSection("PREFERENCES") {
                            SettingsRow(
                                icon: "dollarsign.circle.fill",
                                tint: .green,
                                title: "Currency",
                                subtitle: "Balances and profit",
                                value: "\(DisplayCurrency.shared.option.flag)  \(DisplayCurrency.shared.code)",
                                action: { showsCurrency = true }
                            )

                            sectionDivider

                            SettingsRow(
                                icon: "bell.badge.fill",
                                tint: .purple,
                                title: "Price alerts",
                                subtitle: TradeAlerts.shared.permission == .denied
                                    ? "Notifications are off for Desk in Settings" : "Levels broken, 5% days",
                                toggle: Binding(
                                    get: { TradeAlerts.shared.priceAlerts && TradeAlerts.shared.permission == .allowed },
                                    set: { on in Task { await TradeAlerts.shared.setPriceAlerts(on) } })
                            )

                            sectionDivider

                            SettingsRow(
                                icon: "arrow.down.circle.fill",
                                tint: .green,
                                title: "Deposit alerts",
                                subtitle: TradeAlerts.shared.permission == .denied
                                    ? "Notifications are off for Desk in Settings" : "When money lands in your wallet",
                                toggle: Binding(
                                    get: { TradeAlerts.shared.depositAlerts && TradeAlerts.shared.permission == .allowed },
                                    set: { on in Task { await TradeAlerts.shared.setDepositAlerts(on) } })
                            )

                            sectionDivider

                            SettingsRow(
                                icon: "chart.line.uptrend.xyaxis",
                                tint: .orange,
                                title: "Position alerts",
                                subtitle: TradeAlerts.shared.permission == .denied
                                    ? "Notifications are off for Desk in Settings" : "Each 2% move on your perps, and near liquidation",
                                toggle: Binding(
                                    get: { TradeAlerts.shared.perpAlerts && TradeAlerts.shared.permission == .allowed },
                                    set: { on in Task { await TradeAlerts.shared.setPerpAlerts(on) } })
                            )

                            sectionDivider

                            SettingsRow(
                                icon: "person.2.fill",
                                tint: .blue,
                                title: "Feed alerts",
                                subtitle: TradeAlerts.shared.permission == .denied
                                    ? "Notifications are off for Desk in Settings" : "A big trade or a friend's, twice a day at most",
                                toggle: Binding(
                                    get: { TradeAlerts.shared.feedAlerts && TradeAlerts.shared.permission == .allowed },
                                    set: { on in Task { await TradeAlerts.shared.setFeedAlerts(on) } })
                            )

                            sectionDivider

                            SettingsRow(
                                icon: "network",
                                tint: model.network.holdsRealFunds ? .orange : .purple,
                                title: "Network",
                                subtitle: model.network.holdsRealFunds ? "Real funds" : "Test funds only",
                                value: model.network.holdsRealFunds ? "Mainnet" : "Testnet",
                                action: { showsNetwork = true }
                            )
                        }

                        settingsSection("SECURITY") {
                            SettingsRow(
                                icon: "faceid",
                                tint: .indigo,
                                title: "Face ID trading key",
                                subtitle: model.isKeyUnlocked
                                    ? "Unlocked. Locks with your phone or after a short absence"
                                    : "Locked. Unlock before trading",
                                value: model.isKeyUnlocked ? "Lock" : "Unlock",
                                action: toggleTradingKey
                            )

                            if Showcase.perplSiteLinks {
                            sectionDivider

                            SettingsRow(
                                icon: "key.horizontal.fill",
                                tint: .orange,
                                title: "Trading keys on Perpl",
                                subtitle: "See or revoke the key Desk signs orders with",
                                action: { perplPage = PerplPage(url: model.network.holdsRealFunds
                                    ? "https://app.perpl.xyz/apikeys" : "https://testnet.perpl.xyz/apikeys") }
                            )
                            }

                            if Showcase.perplSiteLinks && model.network.holdsRealFunds {
                                sectionDivider

                                SettingsRow(
                                    icon: "lifepreserver.fill",
                                    tint: .red,
                                    title: "Perpl Rescue",
                                    subtitle: "Close and withdraw straight from the contracts if Perpl is down",
                                    action: { perplPage = PerplPage(url: "https://recovery.perpl.xyz") }
                                )
                            }
                        }

                        settingsSection("ABOUT DESK") {
                            SettingsRow(
                                icon: "bubble.left.and.bubble.right.fill",
                                tint: .mint,
                                title: "Contact support",
                                subtitle: "olien@frankolien.com",
                                action: contactSupport
                            )

                            sectionDivider

                            SettingsRow(
                                icon: "info.circle.fill",
                                tint: .blue,
                                title: "About Desk",
                                subtitle: "trydesk.trade",
                                action: { perplPage = PerplPage(url: "https://trydesk.trade") }
                            )
                        }

                        footer
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 10)
                    .padding(.bottom, 28)
                }
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .fontWeight(.semibold)
                }
            }
        }
        .preferredColorScheme(.dark)
        .sheet(item: $perplPage) { page in
            if let url = URL(string: page.url) { InAppSafari(url: url).ignoresSafeArea() }
        }
        .sheet(isPresented: $showsNad, onDismiss: { Task { if let address = model.address { await nad.load(address: address.checksummed) } } }) {
            NadNameSheet(model: model) { showsNad = false }
        }
        .task(id: model.address) { if let address = model.address { await nad.load(address: address.checksummed) } }
        .task { await TradeAlerts.shared.refreshPermission() }
        #if DEBUG
        .task { if ProcessInfo.processInfo.arguments.contains("-open-nad") { showsNad = true } }
        .task { if ProcessInfo.processInfo.arguments.contains("-open-record") { showsRecord = true } }
        #endif
        .sheet(isPresented: $showsRecord) {
            if let address = model.address?.checksummed {
                RecordShareSheet(address: address, tag: IdentityDirectory.shared.identity(for: address)?.tag)
            }
        }
        .sheet(isPresented: $showsFunding) {
            AddFundsSheet(model: model)
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
                .presentationBackground(Color(.systemBackground))
        }
        #if DEBUG
        .task { if ProcessInfo.processInfo.arguments.contains("-open-currency") { showsCurrency = true } }
        #endif
        .sheet(isPresented: $showsCurrency) {
            CurrencySheet()
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showsNetwork) {
            NetworkSheet(model: model)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showsWithdraw) {
            SendSheet(model: model, title: "Withdraw") { showsWithdraw = false }
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
                .presentationBackground(Color(.systemBackground))
        }
        .animation(.easeInOut(duration: 0.2), value: model.isKeyUnlocked)
    }

    private var walletCard: some View {
        Button {
            model.copyAddress()
            didCopyAddress = true
            Task {
                try? await Task.sleep(for: .seconds(1.5))
                didCopyAddress = false
            }
        } label: {
            HStack(spacing: 12) {
                ZStack {
                    Circle()
                        .fill(Color.indigo.opacity(0.2))
                        .frame(width: 52, height: 52)

                    Image(systemName: "faceid")
                        .font(.system(size: 23, weight: .medium))
                        .foregroundStyle(.indigo)
                }

                VStack(alignment: .leading, spacing: 4) {
                    Text("YOUR ACCOUNT")
                        .font(.caption2.weight(.bold))
                        .tracking(1)
                        .foregroundStyle(.secondary)

                    Text(accountName)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.primary)

                    HStack(spacing: 6) {
                        Text(walletBalanceText)
                        Text("•")
                        Text(model.collateral.value.map { "\($0.display()) trading" } ?? "Trading unavailable")
                    }
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
                }

                Spacer(minLength: 4)

                Image(systemName: didCopyAddress ? "checkmark.circle.fill" : "doc.on.doc")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(didCopyAddress ? Color.green : Color.secondary)
                    .contentTransition(.symbolEffect(.replace))
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(RoundedRectangle(cornerRadius: 26, style: .continuous))
            .deskGlass(interactive: true, in: RoundedRectangle(cornerRadius: 26, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityHint("Copies your deposit address")
    }

    private var footer: some View {
        VStack(spacing: 14) {
            Button(role: .destructive) {
                Task {
                    await model.endSession()
                    dismiss()
                }
            } label: {
                Text("Sign out")
                    .font(.subheadline.weight(.semibold))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 12)
                    .background(Color.red.opacity(0.12), in: RoundedRectangle(cornerRadius: 15, style: .continuous))
            }

            Button("Delete account", role: .destructive) { confirmsDelete = true }
                .font(.footnote.weight(.semibold))
                .disabled(model.isWorking)
                .confirmationDialog("Delete your Desk account?", isPresented: $confirmsDelete, titleVisibility: .visible) {
                    Button("Delete account", role: .destructive) {
                        Task {
                            deleteProblem = await model.deleteAccount()
                            if deleteProblem == nil { dismiss() }
                        }
                    }
                } message: {
                    Text("Turns off copying on Desk's server, then removes your Desk profile, alerts and this iPhone's keys. Your wallet and Perpl account live on-chain and stay; your passkey still opens them. Withdraw your dollars first if you won't sign in again.")
                }
            if let deleteProblem {
                Text(deleteProblem)
                    .font(.caption)
                    .foregroundStyle(.red)
                    .multilineTextAlignment(.center)
            }

            VStack(spacing: 5) {
                Image(systemName: "sparkles")
                    .foregroundStyle(.tertiary)
                Text(versionDescription)
                    .font(.caption.weight(.semibold))
                Text("Built for fast markets.")
                    .font(.caption2)
            }
            .foregroundStyle(.secondary)
        }
        .padding(.top, 2)
    }

    private var sectionDivider: some View {
        Divider().padding(.leading, 54)
    }

    @ViewBuilder
    private func settingsSection<Content: View>(
        _ title: String,
        @ViewBuilder content: () -> Content
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title)
                .font(.caption2.weight(.bold))
                .tracking(1.1)
                .foregroundStyle(.secondary)
                .padding(.leading, 8)

            VStack(spacing: 0) {
                content()
            }
            .padding(.vertical, 3)
            .deskGlass(in: RoundedRectangle(cornerRadius: 26, style: .continuous))
        }
    }

    private func toggleTradingKey() {
        if model.isKeyUnlocked {
            Task { await model.lockKeys() }
        } else {
            Task { _ = await model.unlock() }
        }
    }

    /// The name people know you by; the chain address is one tap away (this card copies it).
    private var accountName: String {
        guard let address = model.address?.checksummed else { return "Your account" }
        let identity = IdentityDirectory.shared.identity(for: address)
        return identity?.name ?? identity?.handle ?? "Your account"
    }

    private var walletBalanceText: String {
        let amount = model.walletAUSD.value?.display() ?? "—"
        return "$\(amount) wallet"
    }

    private struct PerplPage: Identifiable {
        let url: String
        var id: String { url }
    }

    private func contactSupport() {
        guard let url = URL(string: "mailto:olien@frankolien.com") else { return }
        UIApplication.shared.open(url)
    }
}

private struct SettingsRow: View {
    let icon: String
    let tint: Color
    let title: String
    var subtitle: String?
    var value: String?
    var action: (() -> Void)?
    var toggle: Binding<Bool>?

    var body: some View {
        Group {
            if let action {
                Button(action: action) { rowContent }
                    .buttonStyle(.plain)
            } else {
                rowContent
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var rowContent: some View {
        HStack(spacing: 11) {
            ZStack {
                RoundedRectangle(cornerRadius: 11, style: .continuous)
                    .fill(tint.gradient)
                    .frame(width: 36, height: 36)

                Image(systemName: icon)
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(.white)
            }

            VStack(alignment: .leading, spacing: 3) {
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.primary)

                if let subtitle {
                    Text(subtitle)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            Spacer(minLength: 8)

            if let value {
                Text(value)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.trailing)
                    .lineLimit(2)
            }

            if let toggle {
                Toggle(title, isOn: toggle).labelsHidden()
            }

            if action != nil {
                Image(systemName: "chevron.right")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(.tertiary)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .frame(minHeight: 56)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }
}
