import DeskMoney
import DeskUI
import SwiftUI
import UIKit

/// What a bet is on: an Up or Down round, or one answer of any prediction event. Two sides,
/// the first drawn green and the second red, priced in dollars a share.
struct BetTicket {
    struct Side { let label: String; let price: Double; var past: UpDownRound.Past? = nil }
    enum Logo { case coin(String), image(URL?) }

    /// Polymarket's event id and market id, which is how the server finds it on Jupiter.
    let event: String
    /// Missing when the API can't take bets on it yet.
    let market: String?
    let title: String
    let subtitle: String
    let logo: Logo
    let first: Side
    let second: Side
    /// When new bets stop: a round's end. An event's market closes on its own schedule.
    var closes: Date?
    /// The venue's taker fee rate (Polymarket's crypto windows charge one; most events don't).
    var feeRate = 0.0
    /// Where a placed bet can be cashed out from, said once it's placed.
    var after = "You can cash it out from Your bets any time before it settles."
}

/// A stake on one side of a bet, paid from the person's AUSD wherever it sits.
///
/// One screen, top to bottom: what it's on, which side, how much (typed, or a share of the
/// balance), what that buys, and one button. One Face ID: if the predictions side is short the
/// bet moves what it needs from the wallet first. Nobody adds funds to bet.
struct BetTicketSheet: View {
    let app: AppModel
    let ticket: BetTicket
    let first: Bool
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
    private struct BuildKey: Equatable { let first: Bool; let amount: String; let cents: Int }

    /// A bet takes a few seconds to land, and one that tops up first longer, so the last
    /// stretch of a round is closed to new ones.
    static let closingSeconds: TimeInterval = 25
    static let minimum = 5.0
    /// Jupiter's builder fee on every buy and sell.
    static let jupiterFee = 0.02

    private var account: PredictionsAccount { .shared }
    private var isFirst: Bool { switched ?? first }
    private var picked: BetTicket.Side { isFirst ? ticket.first : ticket.second }
    private var tint: Color { isFirst ? DeskColor.rise.color : DeskColor.fall.color }
    private var name: String { picked.label }
    private var stake: Double { Double(amount) ?? 0 }
    /// What one share costs with fees: Jupiter's 2% and the venue's taker fee, rate x p(1-p).
    /// An estimate; the fill reports the real one.
    private var perShare: Double { picked.price * (1 + Self.jupiterFee) + ticket.feeRate * picked.price * (1 - picked.price) }
    private var shares: Double { picked.price > 0 ? stake / perShare : 0 }
    private var fees: Double { max(0, stake - shares * picked.price) }
    /// The wallet and the trading balance: a trade pulls from trading when the wallet is short.
    private var inWallet: Double { app.spendableDollars }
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
        // The bet for what the ticket says is kept built while it's open, so the hold only
        // signs and sends. Restarted when the side, the amount or the price (to the cent)
        // changes; the short pause keeps typing an amount from building one per digit.
        .task(id: BuildKey(first: isFirst, amount: amount, cents: Int((picked.price * 100).rounded()))) {
            try? await Task.sleep(for: .milliseconds(250))
            var seconds = 0
            while !Task.isCancelled {
                if seconds % 10 == 9 { await account.refresh() }
                if let market = ticket.market, phase == .idle, stake >= Self.minimum, picked.price > 0.02, picked.price < 0.98,
                   (ticket.closes.map { $0.timeIntervalSinceNow } ?? .infinity) > 32 {
                    await account.keepBuilt(event: ticket.event, market: market, side: isFirst ? 0 : 1, usd: stake, shown: picked.price)
                }
                try? await Task.sleep(for: .seconds(1))
                seconds += 1
            }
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
            switch ticket.logo {
            case .coin(let symbol): MarketTokenLogo(symbol: symbol, size: 44)
            case .image(let url): PredictionImage(url: url, size: 44)
            }
            VStack(alignment: .leading, spacing: 3) {
                Text(ticket.title)
                    .font(.system(size: 17, weight: .semibold, design: .rounded))
                    .lineLimit(2)
                Text(ticket.subtitle)
                    .font(.system(size: 14, weight: .medium, design: .rounded))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 0)
        }
        HStack(spacing: 8) {
            sidePill(first: true)
            sidePill(first: false)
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
        honestOdds
            .padding(.top, 10)
        Spacer(minLength: 12)
        if case .failed(let sentence) = phase {
            Label(sentence, systemImage: "exclamationmark.circle.fill")
                .font(.footnote)
                .foregroundStyle(DeskColor.fall.color)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.bottom, 10)
        }
        if let closes = ticket.closes {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                action(left: closes.timeIntervalSince(context.date))
            }
        } else {
            action(left: .infinity)
        }
        keypad
            .padding(.top, 12)
            .disabled(isBusy)
    }

    private func sidePill(first side: Bool) -> some View {
        let selected = isFirst == side
        let colour = side ? DeskColor.rise.color : DeskColor.fall.color
        let shown = side ? ticket.first : ticket.second
        return Button {
            Haptics.selection()
            withAnimation(.snappy(duration: 0.2)) { switched = side }
        } label: {
            HStack(spacing: 8) {
                Text(shown.label).lineLimit(1)
                Text(UpDownScreen.cents(shown.price)).monospacedDigit().contentTransition(.numericText())
            }
            .font(.system(size: 15, weight: .semibold, design: .rounded))
            .minimumScaleFactor(0.7)
            .padding(.horizontal, 10)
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

    /// The odds as they are: what sides at this price have done before (Up or Down keeps the
    /// history), and the chance this one needs to come out ahead once fees are paid. A side
    /// near a dollar can't pay at all, and says so.
    private var honestOdds: some View {
        let price = picked.price
        let cents = UpDownScreen.cents(price)
        let needs = Int((perShare * 100).rounded(.up))
        let text: String
        let warns = perShare >= 1
        if warns {
            text = "At \(cents) this can't pay after fees: a win returns less than it costs."
        } else if let past = picked.past {
            text = "At this point in past rounds, \(cents) sides won \(Int((past.rate * 100).rounded()))% of \(past.of.formatted()). This needs \(needs)% to profit after fees."
        } else {
            text = "The price puts this at \(Int((price * 100).rounded()))%. It needs \(needs)% to profit after fees."
        }
        return Label(text, systemImage: warns ? "exclamationmark.triangle.fill" : "chart.bar.fill")
            .font(.footnote)
            .foregroundStyle(warns ? DeskColor.fall.color : .secondary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 4)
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

    private var keypad: some View {
        StakeKeypad(amount: $amount, spendable: spendable) { if case .failed = phase { phase = .idle } }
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
            if ticket.market == nil {
                primary("Betting opens soon", disabled: true) {}
            } else if picked.price <= 0.02 || picked.price >= 0.98 {
                // At 2c or 98c it's as good as decided, and the server won't build a bet on it:
                // said here, before the hold, not after it.
                primary("\(name) can't be bet on now", disabled: true) {}
            } else if stake <= 0 {
                primary("Enter amount", disabled: true) {}
            } else if stake < Self.minimum {
                primary("The smallest bet is $\(Int(Self.minimum))", disabled: true) {}
            } else if !affordable {
                primary("Add funds") { showsFunds = true }
            } else if closing {
                primary("This round is closing", disabled: true) {}
            } else {
                // Held, not tapped: inside a trading session there's no Face ID to stop a slip.
                HoldToConfirm(title: "Hold to bet $\(amount) on \(name)", tint: isFirst ? DeskColor.rise : DeskColor.fall, duration: .milliseconds(600)) { place() }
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
            Text(ticket.after)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            ShareToFeedButton(kind: "bet", model: app, event: ticket.event)
                .padding(.top, 8)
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
        guard let market = ticket.market else { return }
        let usd = stake
        let side = isFirst ? 0 : 1
        // The price on screen when the person tapped: the bet is refused if it's worse by the
        // time their money has crossed over.
        let seen = picked.price
        phase = .working(app.isTradingSessionOpen ? "Placing…" : "Confirm with Face ID")
        Task {
            do {
                let placed = try await account.bet(event: ticket.event, market: market, side: side, usd: usd, price: seen, model: app) { phase = .working($0) }
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                withAnimation(.snappy) { phase = .placed(placed.order, filled: false) }
                let settled = await account.settle(placed.order)
                Task { await account.readyNext(model: app) }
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

/// One bet as a plain row with one small glass button: while its round runs that is Cash out
/// (sell it now, for what it's worth); once it has won, Collect.
struct BetRow: View {
    let bet: Bet
    /// What the action on this bet is doing right now, shown in place of its caption.
    var progress: String? = nil
    /// Another bet's action is running; this one waits.
    var locked = false
    let collect: () -> Void
    let cashOut: () -> Void

    private var worth: Double { bet.claimable ? (bet.payout ?? bet.value ?? 0) : (bet.value ?? 0) }

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let left = bet.closeDate.map { $0.timeIntervalSince(context.date) }
            LabeledContent {
                if bet.claimable {
                    pill(String(format: "Collect %.2f", worth), tint: DeskColor.rise.color, action: collect)
                } else if worth >= 1 && (left ?? 1) > 0 {
                    pill(String(format: "Cash out %.2f", worth), tint: (bet.pnl ?? 0) >= 0 ? DeskColor.rise.color : DeskColor.action.color, action: cashOut)
                } else {
                    VStack(alignment: .trailing, spacing: 2) {
                        Text(String(format: "$%.2f", worth))
                        Text("now").font(.caption2)
                    }
                    .foregroundStyle(.secondary)
                }
            } label: {
                Text(bet.title).lineLimit(2)
                if let progress {
                    Text(progress)
                } else if bet.claimable {
                    Text("\(bet.pick) won · \(String(format: "$%.2f", worth)) to collect").foregroundStyle(DeskColor.rise.color)
                } else if let left, left <= 0 {
                    // The round is over; Jupiter settles it a few minutes later.
                    Text("\(bet.pick) · round over · settling…")
                } else {
                    // Still running, however it's going: it stays here until the round ends.
                    Text("\(bet.pick) · pays \(String(format: "$%.2f", bet.shares)) if right")
                        + (left.map { Text(" · ends in \(Self.clock($0))").foregroundStyle(DeskColor.action.color) } ?? Text(""))
                }
            }
        }
        .monospacedDigit()
        .padding(.vertical, 6)
    }

    static func clock(_ seconds: TimeInterval) -> String {
        let whole = max(0, Int(seconds))
        return whole >= 3_600 ? "\(whole / 3_600)h \(whole % 3_600 / 60)m" : String(format: "%d:%02d", whole / 60, whole % 60)
    }

    private func pill(_ title: String, tint: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            if progress != nil { ProgressView().controlSize(.small) } else { Text(title).contentTransition(.numericText()) }
        }
        .deskSecondaryButton()
        .foregroundStyle(tint)
        .controlSize(.small)
        .disabled(locked)
    }
}

/// The person's bets as rows, each with its one action: Cash out while it runs, Collect once
/// it has won. Owns the Face ID round trip for both, so every screen that lists bets acts on
/// them the same way.
struct YourBets: View {
    let app: AppModel
    /// Which bets this screen lists; all of them unless it narrows them down.
    var including: (Bet) -> Bool = { _ in true }
    /// What an empty list says; nil shows nothing at all.
    var empty: String? = "Pick a side to place one."
    /// Told once money is back in the balance; without it the list says so itself.
    var landed: ((String) -> Void)?
    @State private var working: String?
    @State private var acting: Set<String> = []
    @State private var problem: String?
    @State private var said: String?

    private var account: PredictionsAccount { .shared }
    /// Every bet Jupiter still holds, however little it's worth right now: a side that's losing
    /// with a minute left is still live, and hiding it read as the money vanishing (21 Nov 2026).
    /// Settled losers leave Jupiter's list on their own and turn up in the history as lost.
    /// Wins first: they're the rows with something to do.
    private var shown: [Bet] {
        account.bets.filter { including($0) && !$0.claimed }
            .sorted { ($0.claimable ? 0 : 1) < ($1.claimable ? 0 : 1) }
    }

    var body: some View {
        if shown.isEmpty {
            if let empty {
                // One quiet line: the full empty state stood a third of a screen tall under a
                // page's floating buttons.
                Text("No bets yet. \(empty)")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.vertical, 6)
            }
        } else {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(shown) { bet in
                    BetRow(bet: bet, progress: acting.contains(bet.id) ? working : nil, locked: working != nil,
                           collect: { collectAll() }, cashOut: { cashOut(bet) })
                }
                if let said {
                    Label(said, systemImage: "checkmark.circle.fill")
                        .font(.footnote.weight(.semibold).monospacedDigit())
                        .foregroundStyle(DeskColor.rise.color)
                        .transition(.opacity)
                }
                if let problem {
                    Label(problem, systemImage: "exclamationmark.circle.fill")
                        .font(.footnote)
                        .foregroundStyle(DeskColor.fall.color)
                }
            }
        }
    }

    private func announce(_ text: String) {
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        if let landed { return landed(text) }
        withAnimation(.snappy) { said = text }
        Task {
            try? await Task.sleep(for: .seconds(4))
            withAnimation(.easeOut) { said = nil }
        }
    }

    private func cashOut(_ bet: Bet) {
        guard working == nil else { return }
        acting = [bet.id]
        working = app.isTradingSessionOpen ? "Working…" : "Confirm with Face ID"
        problem = nil
        Task {
            do {
                let arrived = try await account.cashOut(bet, model: app) { working = $0 }
                announce(String(format: "Sold. %.2f AUSD is in your balance", arrived ?? bet.value ?? 0))
            } catch {
                problem = PredictionsAccount.sentence(for: error)
            }
            working = nil
        }
    }

    private func collectAll() {
        guard working == nil else { return }
        let won = account.bets.filter { $0.claimable && !$0.claimed }
        acting = Set(won.map(\.id))
        working = app.isTradingSessionOpen ? "Working…" : "Confirm with Face ID"
        problem = nil
        Task {
            do {
                let total = won.reduce(0) { $0 + ($1.payout ?? $1.value ?? 0) }
                let arrived = try await account.collectAll(model: app) { working = $0 }
                announce(String(format: "Collected. %.2f AUSD is in your balance", arrived ?? total))
            } catch {
                problem = PredictionsAccount.sentence(for: error)
            }
            working = nil
        }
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
                progress = app.isTradingSessionOpen ? "Working…" : "Confirm with Face ID"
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
        progress = app.isTradingSessionOpen ? "Working…" : "Confirm with Face ID"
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

/// A dollar amount typed on the sheet itself: digits, a point and delete, with MAX, 75% and
/// 50% of what can be spent down the side, and Clear.
struct StakeKeypad: View {
    @Binding var amount: String
    let spendable: Double
    /// Any key at all, so the sheet can clear a stale failure.
    var edited: () -> Void = {}

    private static let rows: [(shortcut: String, keys: [String])] = [
        ("MAX", ["1", "2", "3"]), ("75%", ["4", "5", "6"]), ("50%", ["7", "8", "9"]), ("Clear", [".", "0", "\u{232B}"]),
    ]

    var body: some View {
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
        edited()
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
        edited()
        switch name {
        case "MAX": amount = Self.text(spendable)
        case "75%": amount = Self.text(spendable * 0.75)
        case "50%": amount = Self.text(spendable * 0.5)
        default: amount = ""
        }
    }

    /// An amount as the keypad would have typed it: no trailing zeros, two decimals at most.
    static func text(_ value: Double) -> String {
        let cents = (value * 100).rounded(.down) / 100
        guard cents > 0 else { return "" }
        return cents == cents.rounded() ? String(Int(cents)) : String(format: "%.2f", cents)
    }
}
