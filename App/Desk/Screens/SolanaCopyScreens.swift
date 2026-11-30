import DeskAuth
import DeskUI
import SwiftUI
import UIKit

/// Auto-Copy on a Solana trader's profile. Shown only to accounts Desk has invited; it turns
/// copying on, adds this trader to it, or opens the copy wallet when they're already copied.
struct SolanaCopyEntry: View {
    let leader: String
    let name: String?
    let model: AppModel
    @State private var showsTurnOn = false
    @State private var showsWallet = false
    @State private var adding = false
    @State private var problem: String?

    private var copier: SolanaCopier { .shared }
    private var isSelf: Bool { leader == PredictionsAccount.shared.owner }

    var body: some View {
        Group {
            if copier.invited == true && !isSelf {
                VStack(alignment: .leading, spacing: 8) {
                    if copier.isOn && copier.follows(leader) {
                        Button { showsWallet = true } label: {
                            row(symbol: "doc.on.doc.fill", title: "Copying this trader", detail: copier.snapshot?.copier.rules.mode == "live" ? "Live · Manage" : "Shadow run · nothing is traded yet", tint: DeskColor.rise.color)
                        }
                        .buttonStyle(.plain)
                    } else if copier.isOn {
                        Button(action: add) {
                            row(symbol: "plus.circle.fill", title: adding ? "Adding…" : "Auto-Copy this trader", detail: "Adds them to your copy wallet", tint: DeskColor.action.color)
                        }
                        .buttonStyle(.plain)
                        .disabled(adding)
                    } else {
                        Button { showsTurnOn = true } label: {
                            row(symbol: "doc.on.doc", title: "Auto-Copy", detail: "Copy their perps and token trades, within your limits", tint: DeskColor.action.color)
                        }
                        .buttonStyle(.plain)
                    }
                    if let problem {
                        Text(problem).font(.footnote).foregroundStyle(DeskColor.fall.color)
                    }
                }
                .padding(.top, 12)
            } else {
                // A .task on an empty Group never runs; this keeps the access check alive.
                Color.clear.frame(height: 0)
            }
        }
        .task {
            await copier.check()
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("-solana-copy-sheet") { showsTurnOn = true }
            #endif
        }
        .sheet(isPresented: $showsTurnOn) { SolanaCopyTurnOnSheet(leader: leader, name: name, model: model) }
        .sheet(isPresented: $showsWallet) { SolanaCopyWalletSheet(names: [leader: name], model: model) }
    }

    private func row(symbol: String, title: String, detail: String, tint: Color) -> some View {
        HStack(spacing: 12) {
            Image(systemName: symbol)
                .font(.system(size: 16, weight: .bold))
                .foregroundStyle(tint)
                .frame(width: 38, height: 38)
                .background(Color.white.opacity(0.07), in: Circle())
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.system(size: 16, weight: .semibold, design: .rounded))
                Text(detail).font(.system(size: 13, weight: .medium, design: .rounded)).foregroundStyle(DeskColor.nightMuted.color)
            }
            Spacer()
            Image(systemName: "chevron.right").font(.system(size: 12, weight: .bold)).foregroundStyle(DeskColor.nightMuted.color)
        }
        .padding(12)
        .background(Color.white.opacity(0.05), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .contentShape(Rectangle())
    }

    private func add() {
        adding = true
        problem = nil
        Task {
            do { try await copier.follow(leader, perps: copier.snapshot?.copier.perps ?? true, tokens: copier.snapshot?.copier.tokens ?? true) }
            catch { problem = error.localizedDescription }
            adding = false
        }
    }
}

/// Turning Solana Auto-Copy on: what to copy, the limits, and one Face ID. It starts as a shadow
/// run with nothing in the copy wallet, so the first day costs nothing and risks nothing.
struct SolanaCopyTurnOnSheet: View {
    let leader: String
    let name: String?
    let model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var perps = true
    @State private var tokens = true
    @State private var margin = 20
    @State private var leverage = 10
    @State private var perBuy = 5
    @State private var perDay = 100
    @State private var dailyLoss = 30
    @State private var progress: String?
    @State private var problem: String?

    private var caps: SolanaCopyProtocol.Caps {
        .init(maxPerPerp: margin, maxLeverage: leverage, maxPerTokenBuy: perBuy, maxDailySpend: perDay, maxDailyLoss: dailyLoss)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    LabeledContent("Trader", value: name ?? IdentityDirectory.shared.displayName(for: leader))
                    Toggle("Their perps on Jupiter", isOn: $perps)
                    Toggle("Their token buys and sells", isOn: $tokens)
                } header: { Text("Copy") }

                Section {
                    Stepper("Margin per perp: \(margin) AUSD", value: $margin, in: 10...50, step: 5)
                    Stepper("Leverage at most: \(leverage)x", value: $leverage, in: 2...20)
                    Stepper("Per token buy: \(perBuy) AUSD", value: $perBuy, in: 1...25)
                    Stepper("Spent per day: \(perDay) AUSD", value: $perDay, in: 10...100, step: 10)
                    Stepper("Stop after losing: \(dailyLoss) AUSD a day", value: $dailyLoss, in: 10...100, step: 5)
                } header: { Text("Limits") } footer: {
                    Text("Desk's server can never go past these. Lowering one later needs no Face ID; raising one does.")
                }

                Section {
                    Label("It starts as a shadow run: Desk watches this trader and logs what it would copy, with no money in your copy wallet. Nothing is traded.", systemImage: "eye")
                    Label("When you go live later, you move a budget of up to 100 AUSD into the copy wallet. Desk's server holds its key so it can trade while your phone is off, and it can only ever pay back to you.", systemImage: "lock.shield")
                } header: { Text("How it works") }
                .font(.footnote)
                .foregroundStyle(.secondary)

                if let problem {
                    Section { Label(problem, systemImage: "exclamationmark.circle.fill").foregroundStyle(DeskColor.fall.color) }
                }
            }
            .monospacedDigit()
            .navigationTitle("Auto-Copy")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
            .safeAreaInset(edge: .bottom) {
                VStack(spacing: 6) {
                    if let progress {
                        HStack(spacing: 8) { ProgressView().controlSize(.small); Text(progress) }
                            .frame(maxWidth: .infinity)
                            .frame(height: 52)
                    } else {
                        HoldToConfirm(title: "Hold to start the shadow run", tint: DeskColor.action, duration: .milliseconds(600), isEnabled: perps || tokens) { turnOn() }
                    }
                }
                .padding(.horizontal, 20)
                .padding(.top, 10)
                .padding(.bottom, 8)
                .background(.bar)
            }
            .tint(DeskColor.rise.color)
        }
        .preferredColorScheme(.dark)
        .interactiveDismissDisabled(progress != nil)
    }

    private func turnOn() {
        guard progress == nil else { return }
        problem = nil
        progress = model.isTradingSessionOpen ? "Working…" : "Confirm with Face ID"
        Task {
            do {
                try await SolanaCopier.shared.enable(model: model, caps: caps, perps: perps, tokens: tokens, leader: leader) { progress = $0 }
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                dismiss()
            } catch {
                if case PasskeyFailure.cancelledByUser = error { problem = nil }
                else if error is SolanaCopier.Failure { problem = error.localizedDescription }
                else { problem = PredictionsAccount.sentence(for: error) ?? error.localizedDescription }
            }
            progress = nil
        }
    }
}

/// The copy wallet: who's copied, the paper copies of the shadow run, every decision, and the
/// switches (pause, stop following, turn off).
struct SolanaCopyWalletSheet: View {
    var names: [String: String?] = [:]
    /// Going live needs a Face ID; without the app model the sheet only steers.
    var model: AppModel?
    @Environment(\.dismiss) private var dismiss
    @State private var problem: String?
    @State private var confirmsOff = false
    @State private var budget = 20
    @State private var progress: String?

    private var copier: SolanaCopier { .shared }

    var body: some View {
        NavigationStack {
            List {
                if let snapshot = copier.snapshot {
                    Section {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(snapshot.copier.rules.mode == "live" ? "Live" : "Shadow run")
                                .font(.system(size: 24, weight: .bold, design: .rounded))
                            if let balance = snapshot.balance, snapshot.copier.budget > 0 || balance.usdc > 0 {
                                Text(String(format: "%.2f AUSD in the copy wallet", balance.usdc))
                                    .font(.system(size: 17, weight: .semibold, design: .rounded))
                            }
                            Text(snapshot.copier.rules.mode == "live"
                                 ? "Copies are traded with the copy wallet's money, within your limits."
                                 : snapshot.copier.budget > 0
                                    ? "Desk logs what it would copy. Nothing is traded until you go live."
                                    : "Desk logs what it would copy. No money is in the copy wallet and nothing is traded.")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                            if let withdraw = snapshot.copier.withdraw, withdraw.doneAt == nil {
                                Label(withdraw.lastError.map { "Paying back didn't work yet: \($0)" } ?? "Paying back to your balance…", systemImage: "arrow.uturn.backward.circle")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(withdraw.lastError == nil ? Color.secondary : DeskColor.fall.color)
                            }
                            if snapshot.copier.paused {
                                Label(snapshot.copier.pausedBy == "desk" ? "Paused by Desk" : "Paused", systemImage: "pause.circle.fill")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(DeskColor.action.color)
                            }
                            if let beat = snapshot.engine.heartbeat {
                                Text("Desk last looked \(Date(timeIntervalSince1970: beat / 1000).formatted(.relative(presentation: .named)))")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .padding(.vertical, 4)
                    }

                    Section("Traders") {
                        if snapshot.copier.rules.leaders.isEmpty { Text("Nobody yet. Open a Solana trader and tap Auto-Copy.").foregroundStyle(.secondary) }
                        ForEach(snapshot.copier.rules.leaders.keys.sorted(), id: \.self) { leader in
                            let what = snapshot.copier.rules.leaders[leader]
                            VStack(alignment: .leading, spacing: 2) {
                                Text((names[leader] ?? nil) ?? IdentityDirectory.shared.displayName(for: leader)).font(.subheadline.weight(.semibold))
                                Text([what?.perps == true ? "Perps" : nil, what?.tokens == true ? "Tokens" : nil].compactMap { $0 }.joined(separator: " and "))
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                            .swipeActions { Button("Stop", role: .destructive) { run { try await copier.unfollow(leader) } } }
                        }
                    }

                    if snapshot.copier.rules.mode != "live", model != nil {
                        Section {
                            Stepper("Budget: \(budget) AUSD", value: $budget, in: 10...max(10, 100 - Int(snapshot.copier.budget)), step: 5)
                            if let progress {
                                HStack(spacing: 8) { ProgressView().controlSize(.small); Text(progress) }
                            } else {
                                Button(snapshot.copier.budget > 0 ? "Go live" : "Go live with \(budget) AUSD") { goLive(adding: snapshot.copier.budget > 0 ? 0 : budget) }
                                    .fontWeight(.semibold)
                            }
                        } header: { Text("Copy for real") } footer: {
                            Text("Your budget moves into the copy wallet. Desk's server holds its key so it can copy while your phone is off; it can only ever pay back to you, and Withdraw brings it all back.")
                        }
                    }

                    if !snapshot.open.isEmpty {
                        Section(snapshot.copier.rules.mode == "live" ? "Open copies" : "Copies on paper") {
                            ForEach(snapshot.open) { copy in
                                LabeledContent("\(copy.side == "long" ? "Long" : "Short") \(copy.market)") {
                                    Text(String(format: "%.0f AUSD at %.0fx", copy.collateral, copy.collateral > 0 ? copy.size / copy.collateral : 0))
                                }
                            }
                        }
                    }

                    Section("What Desk decided") {
                        if snapshot.log.isEmpty { Text("Nothing yet. Desk acts on what a trader does from now on, not what they already hold.").foregroundStyle(.secondary) }
                        ForEach(snapshot.log) { row in
                            VStack(alignment: .leading, spacing: 2) {
                                HStack {
                                    Text(Self.headline(row)).font(.subheadline.weight(.semibold))
                                    Spacer()
                                    Text(row.date.formatted(date: .omitted, time: .shortened)).font(.caption).foregroundStyle(.secondary)
                                }
                                Text(Self.outcome(row) + (row.leader.map { " · " + ((names[$0] ?? nil) ?? IdentityDirectory.shared.displayName(for: $0)) } ?? ""))
                                    .font(.caption)
                                    .foregroundStyle(row.status == "failed" ? DeskColor.fall.color : row.status == "skipped" ? DeskColor.action.color : row.status == "copied" ? DeskColor.rise.color : .secondary)
                            }
                        }
                    }

                    Section {
                        Button(snapshot.copier.paused ? "Resume" : "Pause") { run { try await copier.setPaused(!snapshot.copier.paused) } }
                        if snapshot.copier.rules.mode == "live" {
                            Button("Back to shadow") { run { try await copier.goShadow() } }
                        }
                        if snapshot.copier.budget > 0 || (snapshot.balance?.usdc ?? 0) > 0 {
                            Button("Withdraw everything") { run { try await copier.withdraw() } }
                                .disabled(snapshot.copier.withdraw.map { $0.doneAt == nil } ?? false)
                        }
                        Button("Turn off Auto-Copy", role: .destructive) { confirmsOff = true }
                    } footer: {
                        if let problem { Text(problem).foregroundStyle(DeskColor.fall.color) }
                    }
                } else {
                    HStack { Spacer(); ProgressView(); Spacer() }.padding(.vertical, 30)
                }
            }
            .monospacedDigit()
            .refreshable { await copier.refresh() }
            .navigationTitle("Copy wallet")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .confirmationDialog("Turn off Auto-Copy?", isPresented: $confirmsOff, titleVisibility: .visible) {
                Button("Turn off", role: .destructive) { run { try await copier.disable(); dismiss() } }
            } message: { Text("Desk stops following everyone, closes the copies, pays everything back to your balance, then retires the copy wallet's key.") }
        }
        .preferredColorScheme(.dark)
        .task {
            while !Task.isCancelled {
                await copier.refresh()
                try? await Task.sleep(for: .seconds(10))
            }
        }
    }

    private func run(_ work: @escaping () async throws -> Void) {
        problem = nil
        Task { do { try await work() } catch { problem = error.localizedDescription } }
    }

    /// `adding` AUSD into the copy wallet first, unless it already holds a budget.
    private func goLive(adding: Int) {
        guard let model, progress == nil else { return }
        problem = nil
        progress = model.isTradingSessionOpen ? "Working…" : "Confirm with Face ID"
        Task {
            do {
                if adding > 0 { try await copier.goLive(model: model, amount: Double(adding)) { progress = $0 } }
                else { try await copier.goLiveWithBudget() }
                UINotificationFeedbackGenerator().notificationOccurred(.success)
            } catch {
                if case PasskeyFailure.cancelledByUser = error { problem = nil } else { problem = error.localizedDescription }
            }
            progress = nil
        }
    }

    static func outcome(_ row: SolanaCopier.LogRow) -> String {
        switch row.status {
        case "copied": return "Copied"
        case "failed": return "Didn't go through" + (row.reason.map { ": \($0)" } ?? "")
        case "skipped": return row.reason ?? "Skipped"
        case "done": return row.usd.map { String(format: "Paid back %.2f AUSD", $0) } ?? "Done"
        case "nothing to do": return "Nothing left to close"
        default: return "Would copy"
        }
    }

    static func headline(_ row: SolanaCopier.LogRow) -> String {
        let what = row.what ?? ""
        let token = what.count > 20 ? TraderSnapshot.short(what) : what
        switch row.kind {
        case "open": return "Open \(what)" + (row.margin.map { String(format: " · %.0f AUSD", $0) } ?? "") + (row.leverage.map { String(format: " at %.0fx", $0) } ?? "")
        case "add": return "Add to \(what)" + (row.margin.map { String(format: " · %.0f AUSD", $0) } ?? "")
        case "trim": return "Trim \(what)" + (row.fraction.map { String(format: " by %.0f%%", $0 * 100) } ?? "")
        case "close": return "Close \(what)"
        case "buy": return "Buy \(token)" + (row.usd.map { String(format: " · %.0f AUSD", $0) } ?? "")
        case "sell": return "Sell \(token)" + (row.fraction.map { String(format: " · %.0f%%", $0 * 100) } ?? "")
        case "withdraw": return "Money back to you"
        case "off": return "Turned off"
        default: return what.count > 20 ? token : what
        }
    }
}
