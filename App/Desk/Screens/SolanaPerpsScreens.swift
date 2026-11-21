import DeskUI
import SwiftUI
import UIKit

/// Long or short Bitcoin, Ether or SOL on Jupiter Perps, paid from the person's AUSD.
///
/// The bet sheet's shape: what it's on, which way, how much, how hard (leverage), what that
/// opens, and one button. One Face ID covers moving what's needed from the wallet and the trade.
struct SolanaPerpTicketSheet: View {
    let app: AppModel
    let symbol: String
    @State var long: Bool
    @State private var amount = ""
    @State private var leverage: Double = 5
    @State private var phase: Phase = .idle
    @State private var showsFunds = false
    @State private var protects = false
    @State private var cover: Double = 5
    @State private var protection: SolanaPerpProtection?
    @Environment(\.dismiss) private var dismiss

    enum Phase: Equatable {
        case idle
        case working(String)
        case opened(SolanaPerpsAccount.Opened)
        case failed(String)
    }

    static let choices: [Double] = [2, 5, 10, 20, 50]
    static let covers: [Double] = [5, 10, 25]
    /// Jupiter's open fee is 0.06% of the size, and the price impact about 0.01% at these sizes.
    static let feeRate = 0.0007

    private var account: SolanaPerpsAccount { .shared }
    private var predictions: PredictionsAccount { .shared }
    private var market: SolanaPerpMarket? { account.market(symbol) }
    private var price: Double? { market?.price }
    private var tint: Color { long ? DeskColor.rise.color : DeskColor.fall.color }
    private var stake: Double { Double(amount) ?? 0 }
    private var size: Double { stake * leverage }
    private var fees: Double { size * Self.feeRate }
    /// Jupiter liquidates a little inside the full margin: about 0.27% of the entry closer.
    private var liquidation: Double? {
        price.map { long ? $0 * (1 - 1 / leverage + 0.0027) : $0 * (1 + 1 / leverage - 0.0027) }
    }
    /// The wallet and the trading balance: a trade pulls from trading when the wallet is short.
    private var inWallet: Double { app.spendableDollars }
    private var balance: Double { inWallet + account.usdc }
    private var spendable: Double {
        let onHand = account.usdc - predictions.setUp - protectionCost
        let crossing = max(0, inWallet - 0.05) / 1.012
        return max(0, ((onHand + crossing) * 100).rounded(.down) / 100)
    }
    /// Protection on, and worth buying at the moment.
    private var protecting: Bool { protects && protection?.worth == true }
    private var protectionCost: Double { protecting ? cover : 0 }
    private var short: Double { max(0, stake + protectionCost + predictions.setUp - account.usdc) }
    private var affordable: Bool { short <= 0 || inWallet >= short * 1.005 + 0.02 }
    private var isBusy: Bool { if case .working = phase { true } else { false } }

    var body: some View {
        VStack(spacing: 0) {
            Text("Your trade")
                .font(.system(size: 17, weight: .semibold, design: .rounded))
                .padding(.top, 20)
                .padding(.bottom, 16)
            if case .opened(let done) = phase {
                opened(done)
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
            await account.refresh()
            await predictions.refresh()
            await app.refreshBalances()
        }
        .task(id: long) { await followProtection() }
        #if DEBUG
        .onAppear {
            let arguments = ProcessInfo.processInfo.arguments
            if let index = arguments.firstIndex(of: "-updown-amount"), index + 1 < arguments.count { amount = arguments[index + 1] }
            if arguments.contains("-perp-protect") { protects = true }
        }
        #endif
        .sheet(isPresented: $showsFunds, onDismiss: { Task { await app.refreshBalances() } }) {
            AddFundsSheet(model: app)
        }
    }

    // MARK: Entry

    @ViewBuilder private var entry: some View {
        HStack(spacing: 12) {
            MarketTokenLogo(symbol: symbol, size: 44, jupiter: true)
            VStack(alignment: .leading, spacing: 3) {
                Text("\(symbol) perpetual")
                    .font(.system(size: 17, weight: .semibold, design: .rounded))
                HStack(spacing: 6) {
                    TickText(text: price.map { SolanaPerpFormat.price($0) } ?? "—", value: price, font: .system(size: 14, weight: .medium, design: .rounded).monospacedDigit())
                    if let change = market?.change {
                        Text(String(format: "%+.2f%%", change)).foregroundStyle(change >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
                    }
                }
                .font(.system(size: 14, weight: .medium, design: .rounded).monospacedDigit())
                .foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
        }
        HStack(spacing: 8) {
            sidePill(long: true)
            sidePill(long: false)
        }
        .padding(.top, 20)
        Spacer(minLength: 12)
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
        leverageRow
            .padding(.top, 16)
        details
            .padding(.top, 12)
        Spacer(minLength: 10)
        if case .failed(let sentence) = phase {
            Label(sentence, systemImage: "exclamationmark.circle.fill")
                .font(.footnote)
                .foregroundStyle(DeskColor.fall.color)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.bottom, 10)
        }
        action
        StakeKeypad(amount: $amount, spendable: spendable) { if case .failed = phase { phase = .idle } }
            .padding(.top, 12)
            .disabled(isBusy)
    }

    private func sidePill(long side: Bool) -> some View {
        let selected = long == side
        let colour = side ? DeskColor.rise.color : DeskColor.fall.color
        return Button {
            Haptics.selection()
            withAnimation(.snappy(duration: 0.2)) { long = side }
        } label: {
            Label(side ? "Long" : "Short", systemImage: side ? "arrow.up.right" : "arrow.down.right")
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

    private var leverageRow: some View {
        HStack(spacing: 6) {
            Text("Leverage")
                .font(.system(size: 15, weight: .medium, design: .rounded))
                .foregroundStyle(.secondary)
            Spacer(minLength: 4)
            ForEach(Self.choices.filter { $0 <= account.maxLeverage }, id: \.self) { choice in
                let selected = leverage == choice
                Button {
                    Haptics.selection()
                    withAnimation(.snappy(duration: 0.18)) { leverage = choice }
                } label: {
                    Text("\(Int(choice))x")
                        .font(.system(size: 14, weight: .bold, design: .rounded).monospacedDigit())
                        .foregroundStyle(selected ? .white : Color.white.opacity(0.5))
                        .frame(width: 44, height: 30)
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .deskGlass(interactive: true, tint: selected ? tint.opacity(0.3) : nil, in: Capsule())
                .disabled(isBusy)
            }
        }
    }

    private var details: some View {
        VStack(spacing: 12) {
            detail("Position", stake > 0 ? String(format: "$%.2f", size) : nil)
            detail("Entry", price.map { "≈ " + SolanaPerpFormat.price($0) })
            detail("Liquidation", stake > 0 ? liquidation.map { "≈ " + SolanaPerpFormat.price($0) } : nil, tint: DeskColor.fall.color)
            detail("Est. fees", stake > 0 ? String(format: "%.2f AUSD", fees) : nil)
            Divider().overlay(Color.white.opacity(0.08))
            protectRow
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .deskGlass(in: RoundedRectangle(cornerRadius: 22, style: .continuous))
    }

    /// Protect: the other side of the coin's 15-minute Up or Down window, bought with the trade.
    @ViewBuilder private var protectRow: some View {
        HStack(spacing: 10) {
            Label("Protect", systemImage: "shield.lefthalf.filled")
                .font(.system(size: 15, weight: .medium, design: .rounded))
            if protecting {
                Menu {
                    Picker("Protection", selection: $cover.animation(.snappy(duration: 0.18))) {
                        ForEach(Self.covers, id: \.self) { Text("$\(Int($0))").tag($0) }
                    }
                } label: {
                    HStack(spacing: 3) {
                        Text("$\(Int(cover))").monospacedDigit()
                        Image(systemName: "chevron.up.chevron.down").font(.system(size: 10, weight: .bold))
                    }
                    .font(.system(size: 14, weight: .bold, design: .rounded))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 10)
                    .frame(height: 28)
                    .contentShape(Capsule())
                }
                .deskGlass(interactive: true, tint: tint.opacity(0.3), in: Capsule())
                .disabled(isBusy)
                .transition(.opacity)
            }
            Spacer(minLength: 4)
            Toggle("Protect", isOn: $protects.animation(.snappy(duration: 0.2)))
                .labelsHidden()
                .tint(tint)
                .disabled(isBusy || protection?.worth != true)
        }
        if protects || protection?.worth == false {
            Text(protectionTerms)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
                .contentTransition(.numericText())
                .transition(.opacity)
        }
    }

    /// What protection pays and when, in one honest sentence.
    private var protectionTerms: String {
        guard let protection else { return "Checking the next 15 minutes…" }
        let end = protection.endDate.formatted(date: .omitted, time: .shortened)
        guard protection.worth else {
            return "Not worth buying right now: \(symbol) has already moved this window. Try again after \(end)."
        }
        let pays = String(format: "Pays $%.2f", cover * protection.pays)
        let spent = "If not, the $\(Int(cover)) is spent, like insurance."
        if protection.hasStarted, let beat = protection.priceToBeat {
            return "\(pays) if \(symbol) ends \(end) \(long ? "below" : "above") \(SolanaPerpFormat.price(beat)). \(spent)"
        }
        let span = (protection.startDate..<protection.endDate).formatted(.interval.hour().minute())
        return "\(pays) if \(symbol) \(long ? "falls" : "rises") in the \(span) window. \(spent)"
    }

    /// The window's price every 15 seconds while the sheet is open, and the next one when it ends.
    private func followProtection() async {
        protection = nil
        while !Task.isCancelled {
            if let fresh = try? await SolanaPerpsAPI.protection(market: symbol, long: long) { withAnimation(.snappy) { protection = fresh } }
            try? await Task.sleep(for: .seconds(15))
        }
    }

    private func detail(_ title: String, _ value: String?, tint: Color = .white) -> some View {
        HStack {
            Text(title)
            Spacer()
            Text(value ?? "—")
                .monospacedDigit()
                .foregroundStyle(value == nil ? Color.white.opacity(0.35) : tint)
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
        case .opened:
            EmptyView()
        case .idle, .failed:
            if price == nil {
                primary("Loading the market…", disabled: true) {}
            } else if stake <= 0 {
                primary("Enter amount", disabled: true) {}
            } else if stake < account.minimum {
                primary("The smallest trade is $\(Int(account.minimum))", disabled: true) {}
            } else if !affordable {
                primary("Add funds") { showsFunds = true }
            } else {
                HoldToConfirm(title: "Hold to \(long ? "long" : "short") \(symbol) \(Int(leverage))x · $\(amount)\(protecting ? " + protect" : "")",
                              tint: long ? DeskColor.rise : DeskColor.fall, duration: .milliseconds(600)) { open() }
            }
        }
    }

    private func primary(_ title: String, disabled: Bool = false, _ run: @escaping () -> Void) -> some View {
        Button(action: run) { Text(title) }
            .deskGlassAction(tint: tint, height: 48)
            .disabled(disabled)
    }

    private func opened(_ result: SolanaPerpsAccount.Opened) -> some View {
        let done = result.filled
        return VStack(spacing: 14) {
            Spacer()
            Image(systemName: done ? "checkmark.circle.fill" : "clock.fill")
                .font(.system(size: 64))
                .foregroundStyle(tint)
                .symbolEffect(.bounce, value: done)
            Text(done ? "Trade open" : "Opening…").font(.system(size: 28, weight: .bold, design: .rounded))
            Text(String(format: "%@ %@ %dx · $%.2f position", long ? "Long" : "Short", symbol, Int(leverage), size))
                .font(.subheadline.monospacedDigit())
                .foregroundStyle(.secondary)
            Text(done ? "Close it from Perps any time; the money comes back to your balance."
                      : "Jupiter is filling it. It will show under Perps in a moment.")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            if let protected = result.protected {
                Label(protected ? protectedSentence : "The protection didn't go through. The trade is open without it.",
                      systemImage: protected ? "shield.lefthalf.filled" : "exclamationmark.shield")
                    .font(.footnote.weight(.semibold).monospacedDigit())
                    .foregroundStyle(protected ? tint : DeskColor.fall.color)
                    .multilineTextAlignment(.center)
                    .padding(.top, 4)
            }
            Spacer()
            Button { dismiss() } label: { Text("Done") }
                .deskGlassAction(tint: tint, height: 48)
                .padding(.bottom, 10)
        }
    }

    private var protectedSentence: String {
        guard let protection else { return "Protected" }
        return String(format: "Protected until %@: pays $%.2f if %@ goes the other way", protection.endDate.formatted(date: .omitted, time: .shortened),
                      cover * protection.pays, symbol)
    }

    private func open() {
        let usd = stake, side = long, lev = leverage
        let covering = protecting ? protection : nil, amount = cover
        phase = .working(app.isTradingSessionOpen ? "Working…" : "Confirm with Face ID")
        Task {
            do {
                let done = try await account.open(market: symbol, long: side, usd: usd, leverage: lev, protection: covering, cover: amount,
                                                  model: app) { phase = .working($0) }
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                withAnimation(.snappy) { phase = .opened(done) }
            } catch {
                phase = PredictionsAccount.sentence(for: error).map(Phase.failed) ?? .idle
            }
        }
    }
}

enum SolanaPerpFormat {
    static func price(_ value: Double) -> String {
        value >= 1_000 ? "$" + value.formatted(.number.precision(.fractionLength(0))) : String(format: "$%.2f", value)
    }
}

/// One market as a row: the coin with Jupiter's badge, its price and the day's move.
struct SolanaPerpMarketRow: View {
    let market: SolanaPerpMarket
    let maxLeverage: Double

    var body: some View {
        HStack(spacing: 12) {
            MarketTokenLogo(symbol: market.symbol, size: 38, jupiter: true)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(market.symbol)
                        .font(.system(size: 16, weight: .bold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                    Text("\(Int(maxLeverage))x")
                        .font(.system(size: 11, weight: .bold, design: .rounded))
                        .foregroundStyle(DeskColor.nightText.color)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Color.white.opacity(0.1), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                Text(market.volume.map { "\(TraderFormat.compact($0)) Vol · Solana" } ?? "Solana")
                    .font(.system(size: 13, weight: .medium, design: .rounded).monospacedDigit())
                    .foregroundStyle(DeskColor.nightMuted.color)
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 3) {
                TickText(text: market.price.map(SolanaPerpFormat.price) ?? "—", value: market.price,
                         font: .system(size: 16, weight: .bold, design: .rounded).monospacedDigit())
                Text(market.change.map { String(format: "%+.2f%%", $0) } ?? "—")
                    .font(.system(size: 13, weight: .semibold, design: .rounded).monospacedDigit())
                    .foregroundStyle((market.change ?? 0) >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
            }
        }
        .frame(height: 60)
        .contentShape(Rectangle())
    }
}

/// An open position as a plain row with one small glass button: Close, for what it's worth now.
struct SolanaPerpPositionRow: View {
    let position: SolanaPerpPosition
    var cover: SolanaPerpCover? = nil
    var progress: String? = nil
    var locked = false
    let close: () -> Void

    var body: some View {
        LabeledContent {
            Button(action: close) {
                if progress != nil { ProgressView().controlSize(.small) } else { Text(String(format: "Close %.2f", position.value)) }
            }
            .deskSecondaryButton()
            .foregroundStyle(position.pnl >= 0 ? DeskColor.rise.color : DeskColor.action.color)
            .controlSize(.small)
            .disabled(locked)
        } label: {
            HStack(spacing: 8) {
                MarketTokenLogo(symbol: position.market, size: 22)
                Text("\(position.market) \(position.isLong ? "Long" : "Short") \(Int(position.leverage.rounded()))x")
                if let cover {
                    Label(cover.end.formatted(date: .omitted, time: .shortened), systemImage: "shield.lefthalf.filled")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(DeskColor.rise.color)
                        .accessibilityLabel("Protected until \(cover.end.formatted(date: .omitted, time: .shortened))")
                }
            }
            if let progress {
                Text(progress)
            } else {
                Text(String(format: "$%.2f · liq %@ · ", position.size, position.liquidation.map(SolanaPerpFormat.price) ?? "—"))
                    + Text(String(format: "%+.2f", position.pnl)).foregroundStyle(position.pnl >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
            }
        }
        .monospacedDigit()
        .padding(.vertical, 6)
    }
}

/// Perps on Solana on the Explore shelf: open positions with their Close buttons, then the
/// three markets, each opening the trade sheet.
struct SolanaPerpsShelf: View {
    let app: AppModel
    @State private var ticket: Ticket?
    @State private var detail: String?
    @State private var working: String?
    @State private var acting: String?
    @State private var problem: String?
    @State private var said: String?

    struct Ticket: Identifiable { let symbol: String; let long: Bool; var id: String { symbol + (long ? "L" : "S") } }

    private var account: SolanaPerpsAccount { .shared }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Text("On Solana")
                    .font(.system(size: 17, weight: .bold, design: .rounded))
                    .foregroundStyle(DeskColor.nightText.color)
                Text("via Jupiter")
                    .font(.system(size: 13, weight: .medium, design: .rounded))
                    .foregroundStyle(DeskColor.nightMuted.color)
            }
            .padding(.bottom, 4)
            ForEach(account.positions) { position in
                SolanaPerpPositionRow(position: position, cover: account.cover(for: position),
                                      progress: acting == position.id ? working : nil, locked: working != nil) { close(position) }
            }
            if let said {
                Label(said, systemImage: "checkmark.circle.fill")
                    .font(.footnote.weight(.semibold).monospacedDigit())
                    .foregroundStyle(DeskColor.rise.color)
            }
            if let problem {
                Label(problem, systemImage: "exclamationmark.circle.fill")
                    .font(.footnote)
                    .foregroundStyle(DeskColor.fall.color)
            }
            if account.markets.isEmpty {
                ProgressView().frame(maxWidth: .infinity).frame(height: 60)
            }
            ForEach(account.markets) { market in
                Button { detail = market.symbol } label: {
                    SolanaPerpMarketRow(market: market, maxLeverage: account.maxLeverage)
                }
                .buttonStyle(.plain)
            }
        }
        .task(id: app.address?.checksummed) { await account.keepFresh(wallet: app.address?.checksummed) }
        .task { await SolanaPerpLive.shared.watch() }
        .sheet(item: $ticket) { ticket in
            SolanaPerpTicketSheet(app: app, symbol: ticket.symbol, long: ticket.long)
        }
        .navigationDestination(item: $detail) { symbol in
            SolanaPerpDetailScreen(app: app, symbol: symbol)
        }
        #if DEBUG
        .task {
            let arguments = ProcessInfo.processInfo.arguments
            if let index = arguments.firstIndex(of: "-solana-perp-detail"), index + 1 < arguments.count {
                try? await Task.sleep(for: .seconds(1.5))
                detail = arguments[index + 1]
            }
            if let index = arguments.firstIndex(of: "-solana-perp-ticket"), index + 1 < arguments.count {
                try? await Task.sleep(for: .seconds(1.5))
                ticket = Ticket(symbol: arguments[index + 1], long: !arguments.contains("-short"))
            }
        }
        #endif
    }

    private func close(_ position: SolanaPerpPosition) {
        guard working == nil else { return }
        acting = position.id
        working = app.isTradingSessionOpen ? "Working…" : "Confirm with Face ID"
        problem = nil
        Task {
            do {
                let received = try await account.close(position, model: app) { working = $0 }
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                withAnimation(.snappy) { said = String(format: "%.2f AUSD back in your balance", received ?? position.value) }
                Task { try? await Task.sleep(for: .seconds(4)); withAnimation(.easeOut) { said = nil } }
            } catch {
                problem = PredictionsAccount.sentence(for: error)
            }
            working = nil
            acting = nil
        }
    }
}
