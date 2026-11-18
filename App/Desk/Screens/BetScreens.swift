import DeskMoney
import DeskUI
import SwiftUI
import UIKit

/// A stake on one side of an Up or Down round, paid from the person's AUSD wherever it sits.
///
/// One screen, top to bottom: the round, which side, how much (typed, or a share of the
/// balance), what that buys, and one button. One Face ID: if the predictions side is short the
/// bet moves what it needs from the wallet first. Nobody adds funds to bet.
struct UpDownTicketSheet: View {
    let app: AppModel
    let round: UpDownRound
    let side: UpDownRound.Side
    let isUp: Bool
    var startsHalf = true
    /// The side can be switched without leaving the sheet; nil until it is.
    @State private var switched: Bool?
    @State private var amount = ""
    @State private var phase: Phase = .idle
    @State private var showsFunds = false
    @Environment(\.dismiss) private var dismiss

    enum Phase: Equatable {
        case idle
        case working(String)
        case placed(BetOrder, filled: Bool)
        case failed(String)
    }

    /// A bet takes a few seconds to land, and one that tops up first longer, so the last
    /// stretch of a round is closed to new ones.
    static let closingSeconds: TimeInterval = 25
    static let minimum = 5.0
    /// Jupiter's fee has run 1.2 to 2.6 cents a share across Desk's real bets. This is the
    /// estimate shown before a bet; the fill reports the real one.
    static let feePerShare = 0.023

    private var account: PredictionsAccount { .shared }
    private var up: Bool { switched ?? isUp }
    private var picked: UpDownRound.Side { up ? round.up : round.down }
    private var tint: Color { up ? DeskColor.rise.color : DeskColor.fall.color }
    private var name: String { up ? "Up" : "Down" }
    private var stake: Double { Double(amount) ?? 0 }
    private var shares: Double { picked.price > 0 ? stake / (picked.price + Self.feePerShare) : 0 }
    private var fees: Double { shares * Self.feePerShare }
    private var inWallet: Double { (app.walletAUSD.value?.raw).map { Double($0) / 1_000_000 } ?? 0 }
    /// Everything the bet can draw on: the wallet, the predictions side and uncollected wins.
    private var balance: Double { inWallet + account.dollars + account.winnings }
    /// The most one bet can be: the balance less a first bet's one-off, and less Relay's few
    /// cents on whatever has to cross from the wallet.
    private var spendable: Double {
        let onHand = account.dollars + account.winnings - account.setUp
        let crossing = max(0, inWallet - 0.05) / 1.012
        return max(0, ((onHand + crossing) * 100).rounded(.down) / 100)
    }
    private var short: Double { account.shortfall(for: stake) }
    private var affordable: Bool { short <= 0 || inWallet >= short * 1.005 + 0.02 }
    private var isBusy: Bool { if case .working = phase { true } else { false } }
    private var isPlaced: Bool { if case .placed = phase { true } else { false } }

    var body: some View {
        VStack(spacing: 0) {
            Text("Your bet")
                .font(.system(size: 17, weight: .semibold, design: .rounded))
                .padding(.top, 26)
                .padding(.bottom, 20)
            if case .placed(let bet, let filled) = phase {
                placed(bet, filled: filled)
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
            MarketTokenLogo(symbol: round.symbol, size: 44)
            VStack(alignment: .leading, spacing: 3) {
                Text("\(round.symbol) Up or Down \(round.window)")
                    .font(.system(size: 17, weight: .semibold, design: .rounded))
                Text(UpDownScreen.span(round))
                    .font(.system(size: 14, weight: .medium, design: .rounded))
                    .foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
        }
        HStack(spacing: 8) {
            sidePill(up: true)
            sidePill(up: false)
        }
        .padding(.top, 20)
        Spacer(minLength: 14)
        HStack(alignment: .firstTextBaseline, spacing: 2) {
            Text("$")
            Text(amount.isEmpty ? "0" : amount)
                .foregroundStyle(amount.isEmpty ? Color.white.opacity(0.32) : .white)
                .contentTransition(.numericText())
        }
        .font(.system(size: 60, weight: .bold, design: .rounded).monospacedDigit())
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
        .padding(.top, 6)
        details
            .padding(.top, 22)
        Spacer(minLength: 12)
        if case .failed(let sentence) = phase {
            Label(sentence, systemImage: "exclamationmark.circle.fill")
                .font(.footnote)
                .foregroundStyle(DeskColor.fall.color)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.bottom, 10)
        }
        TimelineView(.periodic(from: .now, by: 1)) { context in
            action(left: round.endDate.timeIntervalSince(context.date))
        }
        keypad
            .padding(.top, 12)
            .disabled(isBusy)
    }

    private func sidePill(up side: Bool) -> some View {
        let selected = up == side
        let colour = side ? DeskColor.rise.color : DeskColor.fall.color
        let price = side ? round.up.price : round.down.price
        return Button {
            Haptics.selection()
            withAnimation(.snappy(duration: 0.2)) { switched = side }
        } label: {
            HStack(spacing: 8) {
                Text(side ? "Up" : "Down")
                Text(UpDownScreen.cents(price)).monospacedDigit().contentTransition(.numericText())
            }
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

    private var details: some View {
        VStack(spacing: 13) {
            detail("Size", stake > 0 ? String(format: "%.2f shares", shares) : nil)
            detail("Payout", stake > 0 ? String(format: "%.2f AUSD", shares) : nil)
            detail("Est. fees", stake > 0 ? String(format: "%.2f AUSD", fees) : nil)
            detail("Profit", stake > 0 ? String(format: "%+.2f AUSD", shares - stake) : nil)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 16)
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

    // MARK: Keypad

    private static let rows: [(shortcut: String, keys: [String])] = [
        ("MAX", ["1", "2", "3"]), ("75%", ["4", "5", "6"]), ("50%", ["7", "8", "9"]), ("Clear", [".", "0", "\u{232B}"]),
    ]

    private var keypad: some View {
        Grid(horizontalSpacing: 8, verticalSpacing: 8) {
            ForEach(Self.rows, id: \.shortcut) { row in
                GridRow {
                    Button { shortcut(row.shortcut) } label: {
                        Text(row.shortcut)
                            .font(.system(size: 15, weight: .semibold, design: .rounded))
                            .foregroundStyle(row.shortcut == "Clear" ? Color.white.opacity(0.45) : .white)
                            .frame(width: 84, height: 44)
                            .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .deskGlass(interactive: true, in: Capsule())
                    ForEach(row.keys, id: \.self) { key in
                        Button { press(key) } label: {
                            Group {
                                if key == "\u{232B}" {
                                    Image(systemName: "delete.backward.fill").font(.system(size: 22, weight: .semibold))
                                        .foregroundStyle(Color.white.opacity(0.6))
                                } else {
                                    Text(key).font(.system(size: 30, weight: .bold, design: .rounded))
                                }
                            }
                            .frame(maxWidth: .infinity)
                            .frame(height: 44)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(DeskPressStyle(scale: 0.9))
                        .accessibilityLabel(key == "\u{232B}" ? "Delete" : key)
                    }
                }
            }
        }
    }

    private func press(_ key: String) {
        if case .failed = phase { phase = .idle }
        switch key {
        case "\u{232B}":
            if !amount.isEmpty { amount.removeLast() }
        case ".":
            if !amount.contains(".") { amount += amount.isEmpty ? "0." : "." }
        default:
            let decimals = amount.firstIndex(of: ".").map { amount.distance(from: amount.index(after: $0), to: amount.endIndex) } ?? 0
            if amount == "0" { amount = key } else if decimals < 2, amount.count < 8 { amount += key }
        }
    }

    private func shortcut(_ name: String) {
        Haptics.selection()
        if case .failed = phase { phase = .idle }
        switch name {
        case "MAX": amount = Self.text(spendable)
        case "75%": amount = Self.text(spendable * 0.75)
        case "50%": amount = Self.text(spendable * 0.5)
        default: amount = ""
        }
    }

    /// An amount as the keypad would have typed it: no trailing zeros, two decimals at most.
    private static func text(_ value: Double) -> String {
        let cents = (value * 100).rounded(.down) / 100
        guard cents > 0 else { return "" }
        return cents == cents.rounded() ? String(Int(cents)) : String(format: "%.2f", cents)
    }

    // MARK: Action

    @ViewBuilder private func action(left: TimeInterval) -> some View {
        let closing = left < Self.closingSeconds
        switch phase {
        case .working(let text):
            Button {} label: {
                HStack(spacing: 8) { ProgressView().controlSize(.small).tint(tint); Text(text) }
            }
            .deskGlassAction(tint: tint, height: 48)
            .disabled(true)
        case .placed:
            EmptyView()
        case .idle, .failed:
            if round.market == nil {
                primary("Betting opens soon", disabled: true) {}
            } else if stake <= 0 {
                primary("Enter amount", disabled: true) {}
            } else if stake < Self.minimum {
                primary("The smallest bet is $\(Int(Self.minimum))", disabled: true) {}
            } else if !affordable {
                primary("Add funds") { showsFunds = true }
            } else if closing {
                primary("This round is closing", disabled: true) {}
            } else {
                primary("Bet $\(amount) on \(name)") { place() }
            }
        }
    }

    private func primary(_ title: String, disabled: Bool = false, _ run: @escaping () -> Void) -> some View {
        Button(action: run) { Text(title) }
            .deskGlassAction(tint: tint, height: 48)
            .disabled(disabled)
    }

    // MARK: Placed

    private func placed(_ bet: BetOrder, filled: Bool) -> some View {
        VStack(spacing: 14) {
            Spacer()
            Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 64))
                .foregroundStyle(tint)
                .symbolEffect(.bounce, value: filled)
            Text("Bet placed").font(.system(size: 28, weight: .bold, design: .rounded))
            Text(filled
                 ? String(format: "%.2f shares of %@ · pays %.2f AUSD if %@ wins", held(bet), name, held(bet), name)
                 : String(format: "%@ at about %@ · filling…", name, UpDownScreen.cents(bet.price ?? picked.price)))
                .font(.subheadline.monospacedDigit())
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            Text("You can cash it out from the round page any time before it ends.")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            Spacer()
            Button { dismiss() } label: { Text("Done") }
                .deskGlassAction(tint: tint, height: 48)
                .padding(.bottom, 10)
        }
    }

    /// What the bet actually bought: a thin book can fill fewer shares than were quoted, and
    /// the unspent part of the stake comes back.
    private func held(_ bet: BetOrder) -> Double {
        account.bets.first { $0.id == bet.order.position }?.shares ?? bet.order.shares ?? 0
    }

    private func place() {
        guard let market = round.market else { return }
        let usd = stake
        let side = up ? 0 : 1
        phase = .working("Confirm with Face ID")
        Task {
            do {
                let placed = try await account.bet(event: round.id, market: market, side: side, usd: usd, model: app) { phase = .working($0) }
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                withAnimation(.snappy) { phase = .placed(placed.order, filled: false) }
                let settled = await account.settle(placed.order)
                if settled == "failed" {
                    phase = .failed("Jupiter couldn't fill this bet. Your stake is back in your balance.")
                } else if case .placed = phase {
                    phase = .placed(placed.order, filled: settled == "filled")
                }
            } catch {
                phase = PredictionsAccount.sentence(for: error).map(Phase.failed) ?? .idle
            }
        }
    }
}

/// One open bet: what it is, what it's worth, and Collect once it has won.
struct BetRow: View {
    let bet: Bet
    let busy: Bool
    let collect: () -> Void
    /// Sells a bet that's still running; nil where that isn't offered.
    var cashOut: (() -> Void)? = nil

    var body: some View {
        LabeledContent {
            if bet.claimable {
                Button(action: collect) {
                    if busy { ProgressView().controlSize(.small) } else { Text(String(format: "Collect %.2f", bet.payout ?? bet.value ?? 0)) }
                }
                .deskSecondaryButton()
                .foregroundStyle(DeskColor.rise.color)
                .controlSize(.small)
                .disabled(busy)
            } else if let cashOut, (bet.value ?? 0) >= 1 {
                Button(action: cashOut) {
                    if busy {
                        ProgressView().controlSize(.small)
                    } else {
                        VStack(spacing: 1) {
                            Text(String(format: "Cash out %.2f", bet.value ?? 0))
                            if let pnl = bet.pnl {
                                Text(String(format: "%+.2f", pnl)).font(.caption2)
                            }
                        }
                    }
                }
                .deskSecondaryButton()
                .controlSize(.small)
                .disabled(busy)
            } else {
                VStack(alignment: .trailing, spacing: 2) {
                    Text(String(format: "%.2f AUSD", bet.value ?? 0))
                    if let pnl = bet.pnl {
                        Text(String(format: "%+.2f", pnl))
                            .font(.caption)
                            .foregroundStyle(pnl >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
                    }
                }
            }
        } label: {
            Text(bet.title).lineLimit(2)
            Text(String(format: "%@ · %.2f shares", bet.side, bet.shares))
        }
        .monospacedDigit()
        .padding(.vertical, 6)
    }
}

/// Moves AUSD into the predictions balance, from the wallet or from trading, so bets place
/// without waiting. Trading money comes out of Perpl into the wallet first, which is its own
/// Face ID and needs a little MON, the same as moving it anywhere else.
struct PredictionsTopUpSheet: View {
    let app: AppModel
    @State private var source: AppModel.WithdrawalSource = .wallet
    /// Nil means all of it.
    @State private var amount: Double? = 25
    @State private var progress: String?
    @State private var problem: String?
    @Environment(\.dismiss) private var dismiss

    static let presets: [Double] = [10, 25, 50]

    private var account: PredictionsAccount { .shared }
    private var wallet: Money { app.walletAUSD.value ?? .zero }
    private var trading: Money { app.collateral.value ?? .zero }
    private var available: Money { source == .wallet ? wallet : trading }
    private var requested: Money? {
        guard let amount else { return available.raw > 0 ? available : nil }
        return Money(text: String(Int(amount)))
    }
    private var tooMuch: Bool { requested.map { $0 > available } ?? true }
    /// Perpl's withdrawal is an ordinary Monad transaction, paid in MON.
    private var lacksGas: Bool { source == .trading && (app.walletMON.value?.raw ?? .max) < 20_000_000_000_000_000 }
    private var firstTime: Bool { account.overview?.balance.fuelled == false }

    var body: some View {
        NavigationStack {
            Form {
                if !trading.isZero {
                    Section("From") {
                        Picker("From", selection: $source) {
                            Text("Wallet · \(wallet.display())").tag(AppModel.WithdrawalSource.wallet)
                            Text("Trading · \(trading.display())").tag(AppModel.WithdrawalSource.trading)
                        }
                        .pickerStyle(.segmented)
                        .listRowBackground(Color.clear)
                        .listRowInsets(EdgeInsets())
                        .disabled(progress != nil)
                    }
                }
                Section("Amount") {
                    Picker("Amount", selection: $amount) {
                        ForEach(Self.presets, id: \.self) { Text("\(Int($0))").tag(Optional($0)) }
                        Text("All \(available.display())").tag(Double?.none)
                    }
                    .pickerStyle(.segmented)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets())
                    .disabled(progress != nil)
                }
                Section {
                    if trading.isZero { LabeledContent("Wallet", value: "\(wallet.display()) AUSD") }
                    LabeledContent("Predictions balance", value: String(format: "%.2f AUSD", account.dollars))
                } footer: {
                    if let problem {
                        Label(problem, systemImage: "exclamationmark.circle.fill").foregroundStyle(DeskColor.fall.color)
                    } else {
                        Text(footer)
                    }
                }
            }
            .monospacedDigit()
            .navigationTitle("Add funds")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
            .safeAreaInset(edge: .bottom) {
                Button(action: add) {
                    HStack(spacing: 8) {
                        if progress != nil { ProgressView().controlSize(.small) }
                        Text(progress ?? buttonTitle)
                    }
                    .frame(maxWidth: .infinity)
                }
                .deskGlassAction()
                .disabled(progress != nil || tooMuch || lacksGas || !account.isOn)
                .padding(.horizontal, 20)
                .padding(.bottom, 8)
            }
        }
        .preferredColorScheme(.dark)
        .interactiveDismissDisabled(progress != nil)
        .onAppear(perform: choose)
        .onChange(of: source) { fit() }
        .onChange(of: available) { if progress == nil { fit() } }
        // The wallet figure the app holds can be minutes old (money sent in from elsewhere
        // never told it), so the sheet asks for fresh balances every time it opens.
        .task {
            await app.refreshBalances()
            await account.refresh()
            choose()
        }
    }

    private var buttonTitle: String {
        if lacksGas { return "Moving trading money needs a little MON" }
        if tooMuch { return available.isZero ? "Nothing to add from \(source == .wallet ? "your wallet" : "trading")" : "More than you have in \(source == .wallet ? "your wallet" : "trading")" }
        return "Add \(requested?.display() ?? "") AUSD"
    }

    private var footer: String {
        var text = source == .trading
            ? "Comes out of trading into your wallet first (one Face ID), then on to predictions (another). About 20 seconds."
            : "Arrives in about 10 seconds. Desk pays the network fee."
        if firstTime, let fuel = account.overview?.fuel {
            text += String(format: " Your first bet uses %.2f AUSD of this once, to set the balance up.", fuel)
        }
        return text
    }

    /// Start where the money is, on an amount that's actually there.
    private func choose() {
        if wallet.isZero, !trading.isZero { source = .trading }
        fit()
    }

    private func fit() {
        if let amount, let money = Money(text: String(Int(amount))), money <= available { return }
        amount = Self.presets.last { Money(text: String(Int($0))).map { $0 <= available } ?? false } ?? nil
    }

    private func add() {
        guard let requested else { return }
        problem = nil
        Task {
            if source == .trading {
                progress = "Confirm with Face ID"
                await app.withdraw(requested, from: .trading, to: nil)
                if case .failed(let sentence) = app.withdrawal {
                    problem = sentence
                    progress = nil
                    return
                }
                app.clearWithdrawal()
            }
            do {
                try await account.add(requested, model: app) { progress = $0 }
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                dismiss()
            } catch {
                problem = PredictionsAccount.sentence(for: error)
                    .map { source == .trading ? $0 + " The money is in your wallet now." : $0 }
            }
            progress = nil
        }
    }
}

/// Moves the whole predictions balance back to AUSD in the wallet.
struct PredictionsCashOutSheet: View {
    let app: AppModel
    @State private var progress: String?
    @State private var problem: String?
    @State private var arrived: Double?
    @State private var finished = false
    @Environment(\.dismiss) private var dismiss

    private var account: PredictionsAccount { .shared }
    private var openBets: Int { account.bets.count }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    LabeledContent("Predictions balance", value: String(format: "%.2f AUSD", account.dollars))
                    if finished {
                        Label {
                            Text(arrived.map { String(format: "%.2f AUSD is in your wallet", $0) } ?? "Sent to your wallet")
                        } icon: {
                            Image(systemName: "checkmark.circle.fill").foregroundStyle(DeskColor.rise.color)
                        }
                    }
                } footer: {
                    if let problem {
                        Label(problem, systemImage: "exclamationmark.circle.fill").foregroundStyle(DeskColor.fall.color)
                    } else if !finished {
                        Text("All of it goes back to your wallet as AUSD, in a few seconds. About 0.3% is lost to the conversion on the way."
                             + (openBets > 0 ? " Your \(openBets == 1 ? "open bet stays" : "\(openBets) open bets stay") in place." : ""))
                    }
                }
            }
            .monospacedDigit()
            .navigationTitle("Cash out")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(finished ? "Close" : "Cancel") { dismiss() } }
            }
            .safeAreaInset(edge: .bottom) {
                Button(action: finished ? { dismiss() } : cashOut) {
                    HStack(spacing: 8) {
                        if progress != nil { ProgressView().controlSize(.small) }
                        Text(progress ?? (finished ? "Done" : String(format: "Cash out %.2f AUSD", account.dollars)))
                    }
                    .frame(maxWidth: .infinity)
                }
                .deskGlassAction()
                .disabled(progress != nil || (!finished && account.dollars < 1))
                .padding(.horizontal, 20)
                .padding(.bottom, 8)
            }
        }
        .preferredColorScheme(.dark)
        .interactiveDismissDisabled(progress != nil)
        .task { await account.refresh() }
    }

    private func cashOut() {
        progress = "Confirm with Face ID"
        problem = nil
        Task {
            do {
                arrived = try await account.cashOut(model: app) { progress = $0 }
                finished = true
                UINotificationFeedbackGenerator().notificationOccurred(.success)
            } catch {
                problem = PredictionsAccount.sentence(for: error)
            }
            progress = nil
        }
    }
}
