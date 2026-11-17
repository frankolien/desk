import DeskMoney
import DeskUI
import SwiftUI
import UIKit

/// A stake on one side of an Up or Down round, paid from the predictions balance.
///
/// Two taps: Review builds the bet so the real shares and fee are on screen, then Face ID
/// signs exactly that. Anything missing first (predictions not turned on, not enough in the
/// balance) is what the button offers instead.
struct UpDownTicketSheet: View {
    let app: AppModel
    let round: UpDownRound
    let side: UpDownRound.Side
    let isUp: Bool
    /// Half height while picking a stake; full once there are shares and a fee to read.
    var startsHalf = true
    @State private var stake: Double = 10
    @State private var phase: Phase = .idle
    @State private var detent: PresentationDetent = .large
    @State private var showsTopUp = false
    @Environment(\.dismiss) private var dismiss

    enum Phase: Equatable {
        case idle
        case working(String)
        case review(BetOrder)
        case placed(BetOrder, filled: Bool)
        case failed(String)
    }

    /// A bet takes about ten seconds to fill, so the last stretch of a round is closed to new ones.
    static let closingSeconds: TimeInterval = 25
    static let stakes: [Double] = [5, 10, 25, 100]

    private var account: PredictionsAccount { .shared }
    private var tint: Color { isUp ? DeskColor.rise.color : DeskColor.fall.color }
    private var name: String { isUp ? "Up" : "Down" }
    private var estimate: Double { side.price > 0 ? stake / side.price : 0 }
    /// A first bet also pays the one-off that sets the balance up.
    private var needed: Double { stake + (account.overview?.balance.fuelled == false ? account.overview?.fuel ?? 0 : 0) }
    private var isBusy: Bool { if case .working = phase { true } else { false } }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    LabeledContent {
                        Text(UpDownScreen.cents(side.price)).monospacedDigit()
                    } label: {
                        Label {
                            Text("\(round.symbol) \(name)").foregroundStyle(tint)
                            Text(UpDownScreen.span(round))
                        } icon: {
                            MarketTokenLogo(symbol: round.symbol, size: 30)
                        }
                    }
                }
                Section {
                    Picker("Stake", selection: $stake) {
                        ForEach(Self.stakes, id: \.self) { Text("\(Int($0)) AUSD").tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets())
                    .disabled(isBusy)
                } header: {
                    HStack {
                        Text("Stake")
                        Spacer()
                        if account.isOn {
                            Button(String(format: "Balance %.2f AUSD", account.dollars), systemImage: "plus.circle.fill") { showsTopUp = true }
                                .labelStyle(.titleAndIcon)
                                .font(.footnote.weight(.semibold))
                                .textCase(nil)
                        }
                    }
                }
                outcome
            }
            .monospacedDigit()
            .navigationTitle("Your bet")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
            .safeAreaInset(edge: .bottom) {
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    action(left: round.endDate.timeIntervalSince(context.date))
                }
                .padding(.horizontal, 20)
                .padding(.bottom, 8)
            }
        }
        .preferredColorScheme(.dark)
        .presentationDetents(startsHalf ? [.medium, .large] : [.large], selection: $detent)
        .onAppear { if startsHalf { detent = .medium } }
        .onChange(of: phase) {
            switch phase {
            case .review, .placed: withAnimation { detent = .large }
            default: break
            }
        }
        .onChange(of: stake) { if case .review = phase { phase = .idle } }
        .task {
            await account.refresh()
            // Open on the largest stake the balance covers, so the first tap can be Review.
            if account.isOn, account.dollars < stake, let fits = Self.stakes.last(where: { $0 <= account.dollars }) { stake = fits }
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("-updown-review") { review() }
            #endif
        }
        .sheet(isPresented: $showsTopUp) {
            PredictionsTopUpSheet(app: app)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
    }

    @ViewBuilder private var outcome: some View {
        switch phase {
        case .review(let bet):
            let shares = bet.order.shares ?? 0
            Section {
                LabeledContent("Shares", value: String(format: "%.2f at %@", shares, UpDownScreen.cents(bet.price ?? side.price)))
                LabeledContent("Fee", value: String(format: "%.2f AUSD", bet.order.fee ?? 0))
                LabeledContent("Pays if \(name) wins", value: String(format: "%.2f AUSD", shares))
                LabeledContent("Profit", value: String(format: "%+.2f AUSD", shares - stake))
            } footer: {
                Text("Each share pays 1 AUSD if \(name) wins and nothing if it doesn't. The fee is already taken out of the shares.")
            }
        case .placed(let bet, let filled):
            Section {
                Label {
                    Text(filled ? "Bet placed" : "Bet sent")
                    Text(filled ? String(format: "You hold %.2f shares of %@", held(bet), name) : "It's taking longer than usual to fill. It will show under Your bets.")
                } icon: {
                    Image(systemName: filled ? "checkmark.circle.fill" : "clock.fill").foregroundStyle(tint)
                }
            }
        default:
            Section {
                LabeledContent("Pays if \(name) wins", value: String(format: "about %.2f AUSD", estimate))
            } footer: {
                if case .failed(let sentence) = phase {
                    Label(sentence, systemImage: "exclamationmark.circle.fill").foregroundStyle(DeskColor.fall.color)
                } else {
                    Text("Settles on Chainlink's \(round.symbol) price, averaged over the window's last minute. Review shows the exact shares and fee before anything is signed.")
                }
            }
        }
    }

    /// What the bet actually bought: a thin book can fill fewer shares than were quoted, and
    /// the unspent part of the stake comes back to the balance.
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
            .deskProminentButton(tint: tint)
            .controlSize(.large)
            .disabled(true)
        case .placed:
            primary("Done") { dismiss() }
        case .review(let bet):
            primary(closing ? "This round is closing" : "Confirm with Face ID", disabled: closing) { place(bet) }
        case .idle, .failed:
            if round.market == nil {
                primary("Betting opens soon", disabled: true) {}
            } else if !account.isOn {
                primary("Turn on predictions") { turnOn() }
            } else if account.overview == nil {
                primary("Checking your balance…", disabled: true) {}
            } else if account.dollars < needed {
                primary("Add funds") { showsTopUp = true }
            } else {
                primary(closing ? "This round is closing" : "Review bet", disabled: closing) { review() }
            }
        }
    }

    private func primary(_ title: String, disabled: Bool = false, _ run: @escaping () -> Void) -> some View {
        Button(action: run) { Text(title).frame(maxWidth: .infinity) }
            .deskProminentButton(tint: tint)
            .controlSize(.large)
            .disabled(disabled)
    }

    private func attempt(_ label: String, _ body: @escaping () async throws -> Phase) {
        phase = .working(label)
        Task {
            do {
                phase = try await body()
            } catch {
                phase = PredictionsAccount.sentence(for: error).map(Phase.failed) ?? .idle
            }
        }
    }

    private func turnOn() {
        attempt("Confirm with Face ID") {
            try await account.turnOn(model: app)
            return .idle
        }
    }

    private func review() {
        guard let market = round.market else { return }
        attempt("Checking the price…") {
            if account.overview?.balance.fuelled == false {
                phase = .working("Setting up your balance…")
                try await account.fuel(model: app)
                phase = .working("Checking the price…")
            }
            return .review(try await account.review(event: round.id, market: market, side: isUp ? 0 : 1, usd: stake))
        }
    }

    private func place(_ bet: BetOrder) {
        attempt("Confirm with Face ID") {
            let status = try await account.place(bet, model: app) { phase = .working($0) }
            if status == "failed" {
                return .failed("Jupiter couldn't fill this bet. Your stake is back in your predictions balance.")
            }
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            return .placed(bet, filled: status == "filled")
        }
    }
}

/// One open bet: what it is, what it's worth, and Collect once it has won.
struct BetRow: View {
    let bet: Bet
    let busy: Bool
    let collect: () -> Void

    var body: some View {
        LabeledContent {
            if bet.claimable {
                Button(action: collect) {
                    if busy { ProgressView().controlSize(.small) } else { Text(String(format: "Collect %.2f", bet.payout ?? bet.value ?? 0)) }
                }
                .deskProminentButton(tint: DeskColor.rise.color)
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

/// Moves AUSD from the wallet into the predictions balance, so bets place without waiting.
struct PredictionsTopUpSheet: View {
    let app: AppModel
    @State private var amount: Double = 25
    @State private var progress: String?
    @State private var problem: String?
    @Environment(\.dismiss) private var dismiss

    private var account: PredictionsAccount { .shared }
    private var wallet: Money { app.walletAUSD.value ?? .zero }
    private var requested: Money? { Money(text: String(Int(amount))) }
    private var tooMuch: Bool { requested.map { $0 > wallet } ?? true }
    private var firstTime: Bool { account.overview?.balance.fuelled == false }

    var body: some View {
        NavigationStack {
            Form {
                Section("Amount") {
                    Picker("Amount", selection: $amount) {
                        ForEach([10.0, 25, 50, 100], id: \.self) { Text("\(Int($0)) AUSD").tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets())
                    .disabled(progress != nil)
                }
                Section {
                    LabeledContent("Wallet", value: "\(wallet.display()) AUSD")
                    LabeledContent("Predictions balance", value: String(format: "%.2f AUSD", account.dollars))
                } footer: {
                    if let problem {
                        Label(problem, systemImage: "exclamationmark.circle.fill").foregroundStyle(DeskColor.fall.color)
                    } else if firstTime, let fuel = account.overview?.fuel {
                        Text(String(format: "Arrives in about 10 seconds. Desk pays the network fee. Your first bet uses %.2f AUSD of this once, to set the balance up.", fuel))
                    } else {
                        Text("Arrives in about 10 seconds. Desk pays the network fee.")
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
                        Text(progress ?? (tooMuch ? "Not enough AUSD in your wallet" : "Add \(Int(amount)) AUSD"))
                    }
                    .frame(maxWidth: .infinity)
                }
                .deskProminentButton()
                .controlSize(.large)
                .disabled(progress != nil || tooMuch || !account.isOn)
                .padding(.horizontal, 20)
                .padding(.bottom, 8)
            }
        }
        .preferredColorScheme(.dark)
        .interactiveDismissDisabled(progress != nil)
    }

    private func add() {
        guard let requested else { return }
        progress = "Checking the route…"
        problem = nil
        Task {
            do {
                try await account.add(requested, model: app) { progress = $0 }
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                dismiss()
            } catch {
                problem = PredictionsAccount.sentence(for: error)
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
                .deskProminentButton()
                .controlSize(.large)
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
