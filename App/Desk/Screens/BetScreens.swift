import DeskMoney
import DeskUI
import SwiftUI
import UIKit

/// A stake on one side of an Up or Down round, paid from the person's AUSD wherever it sits.
///
/// One button and one Face ID: if the predictions side is short, the bet moves what it needs
/// from the wallet first, and a first bet sets the side up. Nobody adds funds to bet.
struct UpDownTicketSheet: View {
    let app: AppModel
    let round: UpDownRound
    let side: UpDownRound.Side
    let isUp: Bool
    var startsHalf = true
    @State private var amount = "10"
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
    static let presets: [Double] = [5, 10, 25, 100]

    private var account: PredictionsAccount { .shared }
    private var tint: Color { isUp ? DeskColor.rise.color : DeskColor.fall.color }
    private var name: String { isUp ? "Up" : "Down" }
    private var stake: Double { Double(amount) ?? 0 }
    private var toWin: Double { side.price > 0 ? stake / side.price : 0 }
    private var inWallet: Double { (app.walletAUSD.value?.raw).map { Double($0) / 1_000_000 } ?? 0 }
    /// Everything the bet can draw on: the wallet, the predictions side and uncollected wins.
    private var balance: Double { inWallet + account.dollars + account.winnings }
    private var short: Double { account.shortfall(for: stake) }
    /// Relay keeps a few cents of whatever crosses.
    private var affordable: Bool { short <= 0 || inWallet >= short * 1.005 + 0.02 }
    private var isBusy: Bool { if case .working = phase { true } else { false } }
    private var isPlaced: Bool { if case .placed = phase { true } else { false } }

    var body: some View {
        NavigationStack {
            VStack(spacing: 14) {
                if case .placed(let bet, let filled) = phase {
                    placed(bet, filled: filled)
                } else {
                    entry
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 8)
            .navigationTitle("Your bet")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(isPlaced ? "Done" : "Cancel") { dismiss() }.disabled(isBusy)
                }
            }
        }
        .foregroundStyle(.white)
        .preferredColorScheme(.dark)
        .presentationDetents([.large])
        .interactiveDismissDisabled(isBusy)
        .task {
            await account.refresh()
            await app.refreshBalances()
            if balance < stake + account.setUp, let fits = Self.presets.last(where: { $0 + account.setUp <= balance }) {
                amount = String(Int(fits))
            }
        }
        .sheet(isPresented: $showsFunds, onDismiss: { Task { await app.refreshBalances() } }) {
            AddFundsSheet(model: app)
        }
    }

    /// The sheet's rows, drawn like an inset grouped list so they sit with the keypad.
    private func row<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        content()
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
    }

    private var preset: Binding<Double?> {
        Binding(
            get: { Self.presets.contains(stake) ? stake : nil },
            set: { if let value = $0 { amount = String(Int(value)) } }
        )
    }

    @ViewBuilder private var entry: some View {
        row {
            LabeledContent {
                Text(UpDownScreen.cents(side.price)).monospacedDigit().contentTransition(.numericText())
            } label: {
                Label {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("\(round.symbol) \(name)").font(.headline).foregroundStyle(tint)
                        Text(UpDownScreen.span(round)).font(.subheadline).foregroundStyle(.secondary)
                    }
                } icon: {
                    MarketTokenLogo(symbol: round.symbol, size: 34)
                }
            }
        }
        VStack(spacing: 8) {
            HStack {
                Text("Stake").font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
                Spacer()
                Text(String(format: "Balance %.2f AUSD", balance))
                    .font(.footnote.weight(.semibold).monospacedDigit())
                    .foregroundStyle(.secondary)
            }
            .padding(.horizontal, 4)
            Picker("Stake", selection: preset) {
                ForEach(Self.presets, id: \.self) { Text("\(Int($0)) AUSD").tag(Optional($0)) }
            }
            .pickerStyle(.segmented)
            .disabled(isBusy)
        }
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            AmountText(amount.isEmpty ? "0" : amount, size: 52)
                .contentTransition(.numericText())
                .animation(.snappy, value: amount)
            Text("AUSD").font(.title3.weight(.semibold)).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity)
        row {
            LabeledContent("Pays if \(name) wins") {
                Text(String(format: "about %.2f AUSD", toWin))
                    .monospacedDigit()
                    .foregroundStyle(stake > 0 ? tint : .secondary)
                    .contentTransition(.numericText())
                    .animation(.snappy, value: toWin)
            }
        }
        problemLine
        TimelineView(.periodic(from: .now, by: 1)) { context in
            action(left: round.endDate.timeIntervalSince(context.date))
        }
        AmountKeypad(text: $amount, keyHeight: 48, spacing: 4)
            .disabled(isBusy)
    }

    @ViewBuilder private var problemLine: some View {
        if case .failed(let sentence) = phase {
            Label(sentence, systemImage: "exclamationmark.circle.fill")
                .font(.footnote)
                .foregroundStyle(DeskColor.fall.color)
                .padding(.bottom, 10)
        } else if stake > 0, stake < 5 {
            Text("The smallest bet is 5 AUSD.")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .padding(.bottom, 10)
        }
    }

    private func placed(_ bet: BetOrder, filled: Bool) -> some View {
        VStack(spacing: 14) {
            Spacer()
            Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 64))
                .foregroundStyle(tint)
                .symbolEffect(.bounce, value: filled)
            Text("Bet placed").font(.title.bold())
            Text(filled
                 ? String(format: "%.2f shares of %@ · pays %.2f AUSD if %@ wins", held(bet), name, held(bet), name)
                 : String(format: "%@ at about %@ · filling…", name, UpDownScreen.cents(bet.price ?? side.price)))
                .font(.subheadline.monospacedDigit())
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            Text("You can cash it out from the round page any time before it ends.")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            Spacer()
            Button { dismiss() } label: { Text("Done").frame(maxWidth: .infinity) }
                .deskGlassAction(tint: tint)
        }
    }

    /// What the bet actually bought: a thin book can fill fewer shares than were quoted, and
    /// the unspent part of the stake comes back.
    private func held(_ bet: BetOrder) -> Double {
        account.bets.first { $0.id == bet.order.position }?.shares ?? bet.order.shares ?? 0
    }

    @ViewBuilder private func action(left: TimeInterval) -> some View {
        let closing = left < Self.closingSeconds
        switch phase {
        case .working(let text):
            Button {} label: {
                HStack(spacing: 8) { ProgressView().controlSize(.small); Text(text) }.frame(maxWidth: .infinity)
            }
            .deskGlassAction(tint: tint)
            .disabled(true)
        case .placed:
            EmptyView()
        case .idle, .failed:
            if round.market == nil {
                primary("Betting opens soon", disabled: true) {}
            } else if stake >= 5, !affordable {
                primary("Add funds") { showsFunds = true }
            } else if closing {
                primary("This round is closing", disabled: true) {}
            } else {
                primary(stake >= 5 ? "Bet \(amount) AUSD on \(name)" : "Bet on \(name)", disabled: stake < 5) { place() }
            }
        }
    }

    private func primary(_ title: String, disabled: Bool = false, _ run: @escaping () -> Void) -> some View {
        Button(action: run) { Text(title).frame(maxWidth: .infinity) }
            .deskGlassAction(tint: tint)
            .disabled(disabled)
    }

    private func place() {
        guard let market = round.market else { return }
        let usd = stake
        phase = .working("Confirm with Face ID")
        Task {
            do {
                let placed = try await account.bet(event: round.id, market: market, side: isUp ? 0 : 1, usd: usd, model: app) { phase = .working($0) }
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
