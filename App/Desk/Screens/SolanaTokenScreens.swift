import DeskUI
import SwiftUI
import UIKit

/// Buying or selling a Solana token, memecoins and pump.fun launches included, from the one
/// balance. The perp sheet's shape: the token, Buy or Sell, how much, what that gets, a word
/// on how the token is held, and one button. One Face ID covers moving money in and the swap.
struct SolanaTokenTicket: View {
    let app: AppModel
    let token: TrendingSpotToken
    @State var buying: Bool
    @State private var amount = ""
    @State private var share: Double = 1
    @State private var phase: Phase = .idle
    @State private var showsFunds = false
    @Environment(\.dismiss) private var dismiss

    enum Phase: Equatable {
        case idle
        case working(String)
        case done(String)
        case failed(String)
    }

    static let shares: [Double] = [0.25, 0.5, 0.75, 1]
    static let minimum = 1.0

    private var account: SolanaTokensAccount { .shared }
    private var predictions: PredictionsAccount { .shared }
    private var perps: SolanaPerpsAccount { .shared }
    private var held: SolanaHeldToken? { account.holding(token.contract) }
    private var price: Double? { held?.token.price ?? token.price }
    private var tint: Color { buying ? DeskColor.rise.color : DeskColor.fall.color }
    private var stake: Double { Double(amount) ?? 0 }
    private var inWallet: Double { (app.walletAUSD.value?.raw).map { Double($0) / 1_000_000 } ?? 0 }
    private var balance: Double { inWallet + perps.usdc }
    private var spendable: Double {
        let onHand = perps.usdc - predictions.setUp
        let crossing = max(0, inWallet - 0.05) / 1.012
        return max(0, ((onHand + crossing) * 100).rounded(.down) / 100)
    }
    private var short: Double { max(0, stake + predictions.setUp - perps.usdc) }
    private var affordable: Bool { short <= 0 || inWallet >= short * 1.005 + 0.02 }
    private var isBusy: Bool { if case .working = phase { true } else { false } }
    private var safety: SpotSafety? { token.safety ?? held?.token.safety }

    var body: some View {
        VStack(spacing: 0) {
            Text(buying ? "Buy" : "Sell")
                .font(.system(size: 17, weight: .semibold, design: .rounded))
                .padding(.top, 20)
                .padding(.bottom, 16)
            if case .done(let line) = phase {
                done(line)
            } else {
                entry
            }
        }
        .padding(.horizontal, 18)
        .padding(.bottom, 6)
        .foregroundStyle(.white)
        .preferredColorScheme(.dark)
        .presentationDetents([.large])
        .interactiveDismissDisabled(isBusy)
        .task {
            PredictionsAccount.shared.bind(wallet: app.address?.checksummed)
            await perps.refresh()
            await predictions.refresh()
            await account.refresh()
            await app.refreshBalances()
        }
        #if DEBUG
        .onAppear {
            let arguments = ProcessInfo.processInfo.arguments
            if let index = arguments.firstIndex(of: "-updown-amount"), index + 1 < arguments.count { amount = arguments[index + 1] }
        }
        #endif
        .sheet(isPresented: $showsFunds, onDismiss: { Task { await app.refreshBalances() } }) {
            AddFundsSheet(model: app)
        }
    }

    // MARK: Entry

    @ViewBuilder private var entry: some View {
        HStack(spacing: 12) {
            MarketTokenLogo(symbol: token.symbol, size: 44, remoteURL: token.artworkURL)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(token.symbol).font(.system(size: 17, weight: .semibold, design: .rounded))
                    if token.launchpad == "pump.fun" { PumpBadge() }
                }
                HStack(spacing: 6) {
                    Text(price.map(SolanaTokenFormat.price) ?? "—")
                    if let change = token.change {
                        Text(String(format: "%+.1f%%", change)).foregroundStyle(change >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
                    }
                }
                .font(.system(size: 14, weight: .medium, design: .rounded).monospacedDigit())
                .foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
        }
        HStack(spacing: 8) {
            sidePill(buy: true)
            sidePill(buy: false)
        }
        .padding(.top, 16)
        Spacer(minLength: 10)
        if buying { buyAmount } else { sellAmount }
        details.padding(.top, 14)
        Spacer(minLength: 10)
        if case .failed(let sentence) = phase {
            Label(sentence, systemImage: "exclamationmark.circle.fill")
                .font(.footnote)
                .foregroundStyle(DeskColor.fall.color)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.bottom, 10)
        }
        action
        if buying {
            StakeKeypad(amount: $amount, spendable: spendable) { if case .failed = phase { phase = .idle } }
                .padding(.top, 12)
                .disabled(isBusy)
        }
    }

    private func sidePill(buy side: Bool) -> some View {
        let selected = buying == side
        let colour = side ? DeskColor.rise.color : DeskColor.fall.color
        return Button {
            Haptics.selection()
            withAnimation(.snappy(duration: 0.2)) { buying = side; phase = .idle }
        } label: {
            Text(side ? "Buy" : "Sell")
                .font(.system(size: 15, weight: .semibold, design: .rounded))
                .foregroundStyle(selected ? colour : Color.white.opacity(0.45))
                .frame(maxWidth: .infinity)
                .frame(height: 34)
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .deskGlass(interactive: true, tint: selected ? colour.opacity(0.28) : nil, in: Capsule())
        .disabled(isBusy)
    }

    @ViewBuilder private var buyAmount: some View {
        HStack(alignment: .firstTextBaseline, spacing: 2) {
            Text("$")
            Text(amount.isEmpty ? "0" : amount)
                .foregroundStyle(amount.isEmpty ? Color.white.opacity(0.32) : .white)
                .contentTransition(.numericText())
        }
        .font(.system(size: 56, weight: .bold, design: .rounded).monospacedDigit())
        .lineLimit(1)
        .minimumScaleFactor(0.5)
        .animation(.snappy(duration: 0.18), value: amount)
        HStack(spacing: 8) {
            Image(systemName: "wallet.bifold.fill")
            Text(String(format: "%.2f AUSD", balance)).monospacedDigit()
            Button("Add funds", systemImage: "plus") { showsFunds = true }
                .labelStyle(.iconOnly)
                .font(.system(size: 13, weight: .bold))
                .foregroundStyle(.white)
                .frame(width: 30, height: 30)
                .contentShape(Circle())
                .deskGlass(interactive: true, in: Circle())
                .buttonStyle(.plain)
                .padding(.leading, 2)
        }
        .font(.system(size: 15, weight: .medium, design: .rounded))
        .foregroundStyle(.secondary)
        .padding(.top, 4)
    }

    @ViewBuilder private var sellAmount: some View {
        if let held {
            VStack(spacing: 6) {
                Text(held.value.map { String(format: "$%.2f", $0 * share) } ?? "—")
                    .font(.system(size: 56, weight: .bold, design: .rounded).monospacedDigit())
                    .contentTransition(.numericText())
                    .animation(.snappy(duration: 0.18), value: share)
                Text("\(SolanaTokenFormat.amount(held.amount * share)) of \(SolanaTokenFormat.amount(held.amount)) \(token.symbol)")
                    .font(.system(size: 15, weight: .medium, design: .rounded).monospacedDigit())
                    .foregroundStyle(.secondary)
            }
            HStack(spacing: 8) {
                ForEach(Self.shares, id: \.self) { choice in
                    let selected = share == choice
                    Button {
                        Haptics.selection()
                        withAnimation(.snappy(duration: 0.18)) { share = choice }
                    } label: {
                        Text(choice == 1 ? "All" : "\(Int(choice * 100))%")
                            .font(.system(size: 15, weight: .bold, design: .rounded).monospacedDigit())
                            .foregroundStyle(selected ? .white : Color.white.opacity(0.5))
                            .frame(maxWidth: .infinity)
                            .frame(height: 40)
                            .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .deskGlass(interactive: true, tint: selected ? tint.opacity(0.3) : nil, in: Capsule())
                    .disabled(isBusy)
                }
            }
            .padding(.top, 18)
        } else {
            ContentUnavailableView(account.loaded ? "You don't hold \(token.symbol)" : "Reading your tokens…",
                                   systemImage: "circle.dashed",
                                   description: Text(account.loaded ? "Buy some first, then sell it here any time." : ""))
                .frame(maxHeight: 220)
        }
    }

    private var details: some View {
        VStack(spacing: 12) {
            if buying {
                detail("You get", stake > 0 ? price.map { "≈ \(SolanaTokenFormat.amount(stake / $0)) \(token.symbol)" } : nil)
            } else {
                detail("You get", held?.value.map { String(format: "≈ %.2f AUSD", $0 * share) })
            }
            detail("Market cap", token.marketCap.map { TraderFormat.compact($0) })
            detail("Liquidity", token.liquidity.map { TraderFormat.compact($0) })
            if let safety {
                Divider().overlay(Color.white.opacity(0.08))
                SafetyLine(safety: safety)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .deskGlass(in: RoundedRectangle(cornerRadius: 22, style: .continuous))
    }

    private func detail(_ title: String, _ value: String?) -> some View {
        HStack {
            Text(title)
            Spacer()
            Text(value ?? "—")
                .monospacedDigit()
                .foregroundStyle(value == nil ? Color.white.opacity(0.35) : .white)
                .contentTransition(.numericText())
        }
        .font(.system(size: 15, weight: .medium, design: .rounded))
        .animation(.snappy(duration: 0.18), value: value)
    }

    // MARK: Action

    @ViewBuilder private var action: some View {
        switch phase {
        case .working(let text):
            Button {} label: {
                HStack(spacing: 8) { ProgressView().controlSize(.small).tint(tint); Text(text) }
            }
            .deskGlassAction(tint: tint, height: 48)
            .disabled(true)
        case .done:
            EmptyView()
        case .idle, .failed:
            if buying {
                if stake <= 0 {
                    primary("Enter amount", disabled: true) {}
                } else if stake < Self.minimum {
                    primary("The smallest buy is $\(Int(Self.minimum))", disabled: true) {}
                } else if !affordable {
                    primary("Add funds") { showsFunds = true }
                } else {
                    HoldToConfirm(title: "Hold to buy \(token.symbol) · $\(amount)", tint: DeskColor.rise, duration: .milliseconds(600)) { buy() }
                }
            } else if held != nil {
                HoldToConfirm(title: share == 1 ? "Hold to sell all \(token.symbol)" : "Hold to sell \(Int(share * 100))% of \(token.symbol)",
                              tint: DeskColor.fall, duration: .milliseconds(600)) { sell() }
            }
        }
    }

    private func primary(_ title: String, disabled: Bool = false, _ run: @escaping () -> Void) -> some View {
        Button(action: run) { Text(title).lineLimit(1).minimumScaleFactor(0.7) }
            .deskGlassAction(tint: tint, height: 48)
            .disabled(disabled)
    }

    private func done(_ line: String) -> some View {
        VStack(spacing: 14) {
            Spacer()
            Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 64))
                .foregroundStyle(tint)
                .symbolEffect(.bounce, value: line)
            Text(buying ? "Bought" : "Sold").font(.system(size: 28, weight: .bold, design: .rounded))
            Text(line)
                .font(.subheadline.monospacedDigit())
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            Spacer()
            Button { dismiss() } label: { Text("Done") }
                .deskGlassAction(tint: tint, height: 48)
                .padding(.bottom, 10)
        }
    }

    private func buy() {
        let usd = stake
        phase = .working(app.isTradingSessionOpen ? "Working…" : "Confirm with Face ID")
        Task {
            do {
                _ = try await account.buy(token, usd: usd, model: app) { phase = .working($0) }
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                let got = account.holding(token.contract).map { "You hold \(SolanaTokenFormat.amount($0.amount)) \(token.symbol)." } ?? "It's in your tokens."
                withAnimation(.snappy) { phase = .done(String(format: "$%.2f of %@. ", usd, token.symbol) + got) }
            } catch {
                phase = PredictionsAccount.sentence(for: error).map(Phase.failed) ?? .idle
            }
        }
    }

    private func sell() {
        guard let held else { return }
        let fraction = share
        phase = .working(app.isTradingSessionOpen ? "Working…" : "Confirm with Face ID")
        Task {
            do {
                let got = try await account.sell(held, fraction: fraction, model: app) { phase = .working($0) }
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                withAnimation(.snappy) { phase = .done(got.map { String(format: "%.2f AUSD back in your balance.", $0) } ?? "The dollars are back in your balance.") }
            } catch {
                phase = PredictionsAccount.sentence(for: error).map(Phase.failed) ?? .idle
            }
        }
    }
}

/// How a token is held, in words: whether anyone can still mint or freeze it, and how much the
/// largest holders own.
struct SafetyLine: View {
    let safety: SpotSafety

    var body: some View {
        HStack(spacing: 10) {
            check("Mint", safety.mintRenounced)
            check("Freeze", safety.freezeRenounced)
            Spacer(minLength: 4)
            if let top = safety.topHolders {
                Text("Top holders \(Int(top.rounded()))%")
                    .foregroundStyle(top > 40 ? DeskColor.fall.color : .secondary)
            }
        }
        .font(.system(size: 13, weight: .semibold, design: .rounded).monospacedDigit())
    }

    private func check(_ title: String, _ renounced: Bool) -> some View {
        Label(title, systemImage: renounced ? "checkmark.seal.fill" : "exclamationmark.triangle.fill")
            .foregroundStyle(renounced ? DeskColor.rise.color : DeskColor.fall.color)
            .accessibilityLabel(renounced ? "\(title) authority renounced" : "\(title) authority still held")
    }
}

/// pump.fun's mark beside a token it launched.
struct PumpBadge: View {
    var body: some View {
        Text("pump")
            .font(.system(size: 10, weight: .heavy, design: .rounded))
            .foregroundStyle(Color(red: 0.33, green: 0.85, blue: 0.55))
            .padding(.horizontal, 5)
            .padding(.vertical, 2)
            .background(Color(red: 0.33, green: 0.85, blue: 0.55).opacity(0.15), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
            .accessibilityLabel("Launched on pump.fun")
    }
}

enum SolanaTokenFormat {
    /// Memecoins trade at fractions of a cent: enough significant digits to tell them apart.
    static func price(_ value: Double) -> String {
        if value >= 1 { return String(format: "$%.2f", value) }
        if value >= 0.01 { return String(format: "$%.4f", value) }
        return "$" + value.formatted(.number.precision(.significantDigits(3)))
    }

    static func amount(_ value: Double) -> String {
        value >= 10_000 ? value.formatted(.number.notation(.compactName).precision(.fractionLength(0...2)))
                        : value.formatted(.number.precision(.fractionLength(0...(value < 1 ? 4 : 2))))
    }
}
