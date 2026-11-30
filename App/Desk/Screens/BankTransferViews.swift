import DeskUI
import SwiftUI

/// One bank transfer from the account to pay through to the money in the balance. Which of
/// its four faces shows is the transfer's own phase, so closing Add funds and coming back
/// lands on the same step.
struct BankTransferPane: View {
    let transfer: BankTransfer
    let onClose: () -> Void
    private var bank: BankDeposits { .shared }

    var body: some View {
        VStack(spacing: 16) {
            switch transfer.phase {
            case .waiting: BankPayStep(transfer: transfer)
            case .looking, .arriving, .delayed, .unknown: BankTracker(transfer: transfer, onClose: onClose)
            case .arrived: BankArrived(transfer: transfer) { bank.finish(); onClose() }
            case .expired, .missing, .stuck, .failed: BankProblem(transfer: transfer)
            }
        }
        .animation(.snappy, value: transfer.phase)
        .onAppear { bank.isOnScreen = true }
        .onDisappear { bank.isOnScreen = false }
    }
}

/// The account to pay: every detail a banking app asks for, each one a tap to copy.
private struct BankPayStep: View {
    let transfer: BankTransfer
    @State private var confirming = false
    @State private var working = false
    private var bank: BankDeposits { .shared }

    var body: some View {
        VStack(spacing: 4) {
            Text("Send exactly \(Naira.text(transfer.pay))")
                .font(.system(size: 26, weight: .bold, design: .rounded).monospacedDigit())
            HStack(spacing: 4) {
                Text("from your banking app, within")
                Text(timerInterval: Date.now...max(Date.now, transfer.closes), countsDown: true)
                    .monospacedDigit()
                    .foregroundStyle(.primary)
            }
            .font(.footnote)
            .foregroundStyle(.secondary)
        }
        .padding(.top, 8)

        if let account = transfer.account {
            VStack(spacing: 0) {
                BankCopyRow(title: "Bank", value: account.bank)
                Divider().padding(.leading, 16)
                BankCopyRow(title: "Account number", value: account.number, monospaced: true)
                Divider().padding(.leading, 16)
                BankCopyRow(title: "Account name", value: account.name)
                Divider().padding(.leading, 16)
                BankCopyRow(title: "Amount", value: Naira.text(transfer.pay), copies: Self.plain(transfer.pay), monospaced: true)
            }
            .deskGlass(in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        }

        VStack(spacing: 4) {
            Text("You get about \(transfer.usdc.formatted(.number.precision(.fractionLength(2)))) AUSD")
                .font(.subheadline.weight(.semibold).monospacedDigit())
            Text(transfer.firstTime == true
                 ? "Send it once, as the exact amount. A small one-time setup cost comes out of your first transfer."
                 : "Send it once, as the exact amount. A different amount may not arrive.")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
        }

        Button {
            working = true
            Task { await bank.markSent(transfer); working = false }
        } label: {
            HStack(spacing: 8) {
                if working { ProgressView().controlSize(.small) }
                Text("I've sent it")
            }
            .frame(maxWidth: .infinity)
        }
        .deskGlassAction(height: 52)
        .disabled(working)

        Button("Cancel this transfer") { confirming = true }
            .font(.footnote.weight(.semibold))
            .foregroundStyle(.secondary)
            .confirmationDialog("Cancel this transfer?", isPresented: $confirming, titleVisibility: .visible) {
                Button("Cancel transfer", role: .destructive) { bank.finish() }
                Button("Keep it", role: .cancel) {}
            } message: {
                Text("Don't send money to this account afterwards: it closes and a later payment may not arrive.")
            }
    }

    private static func plain(_ amount: Double) -> String {
        amount == amount.rounded() ? String(Int(amount)) : String(format: "%.2f", amount)
    }
}

private struct BankCopyRow: View {
    let title: String
    let value: String
    var copies: String?
    var monospaced = false
    @State private var copied = false

    var body: some View {
        Button {
            UIPasteboard.general.string = copies ?? value
            Haptics.selection()
            withAnimation(.snappy) { copied = true }
            Task { try? await Task.sleep(for: .seconds(1.4)); withAnimation { copied = false } }
        } label: {
            HStack(spacing: 10) {
                Text(title).foregroundStyle(.secondary)
                Spacer(minLength: 12)
                Text(value)
                    .fontWeight(.semibold)
                    .fontDesign(monospaced ? .monospaced : .default)
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(copied ? DeskColor.rise.color : .secondary)
                    .frame(width: 18)
                    .contentTransition(.symbolEffect(.replace))
            }
            .font(.subheadline)
            .padding(.horizontal, 16)
            .frame(height: 46)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(title), \(value). Copy.")
    }
}

/// After "I've sent it": three steps, the live one spinning. Safe to close; it carries on.
private struct BankTracker: View {
    let transfer: BankTransfer
    let onClose: () -> Void
    @State private var showsAccount = false

    private var received: Bool { transfer.phase == .arriving || transfer.phase == .delayed }

    private var line: String {
        switch transfer.phase {
        case .arriving: "Your bank transfer is in. Adding it to your balance now."
        case .delayed: "This one is taking longer than usual. Your money is safe and still on its way; there's nothing you need to do."
        default: "Looking for your transfer. Bank transfers usually show up within a few minutes."
        }
    }

    var body: some View {
        VStack(spacing: 4) {
            Text(Naira.text(transfer.naira))
                .font(.system(size: 34, weight: .bold, design: .rounded).monospacedDigit())
            Text("about \(transfer.usdc.formatted(.number.precision(.fractionLength(2)))) AUSD, arriving")
                .font(.footnote.monospacedDigit())
                .foregroundStyle(.secondary)
        }
        .padding(.top, 8)

        VStack(alignment: .leading, spacing: 14) {
            step("You sent it", state: .done)
            step("Received from your bank", state: received ? .done : .live)
            step("In your balance", state: received ? .live : .waiting)
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .deskGlass(in: RoundedRectangle(cornerRadius: 18, style: .continuous))

        Text(line)
            .font(.footnote)
            .foregroundStyle(transfer.phase == .delayed ? AnyShapeStyle(.orange) : AnyShapeStyle(.secondary))
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)

        if let account = transfer.account, transfer.phase == .looking {
            DisclosureGroup("Bank details", isExpanded: $showsAccount.animation(.snappy)) {
                VStack(spacing: 0) {
                    BankCopyRow(title: "Bank", value: account.bank)
                    BankCopyRow(title: "Account number", value: account.number, monospaced: true)
                    BankCopyRow(title: "Amount", value: Naira.text(transfer.pay), monospaced: true)
                }
            }
            .font(.footnote.weight(.semibold))
            .tint(.secondary)
        }

        Button(action: onClose) { Text("Close").frame(maxWidth: .infinity) }
            .deskGlassAction(tint: DeskColor.nightText.color, height: 52)
        Text("You can close this. It shows up in your balance on its own.")
            .font(.footnote)
            .foregroundStyle(.secondary)
    }

    private enum StepState { case done, live, waiting }

    private func step(_ title: String, state: StepState) -> some View {
        HStack(spacing: 12) {
            Group {
                switch state {
                case .done: Image(systemName: "checkmark.circle.fill").foregroundStyle(DeskColor.rise.color)
                case .live: ProgressView().controlSize(.small)
                case .waiting: Image(systemName: "circle").foregroundStyle(.tertiary)
                }
            }
            .font(.system(size: 18))
            .frame(width: 22, height: 22)
            Text(title)
                .font(.subheadline.weight(state == .waiting ? .regular : .semibold))
                .foregroundStyle(state == .waiting ? .secondary : .primary)
        }
    }
}

private struct BankArrived: View {
    let transfer: BankTransfer
    let onDone: () -> Void
    @State private var appeared = false

    private var amount: Double { transfer.arrived?.amount ?? transfer.usdc }
    /// What a first transfer's one-off took, when the delivery has been read and shows it.
    private var setUp: Double? {
        guard transfer.firstTime == true, transfer.arrived?.exact == true else { return nil }
        let gap = transfer.usdc - amount
        return gap >= 0.01 ? gap : nil
    }

    var body: some View {
        Image(systemName: "checkmark.circle.fill")
            .font(.system(size: 56))
            .foregroundStyle(DeskColor.rise.color)
            .symbolEffect(.bounce, value: appeared)
            .padding(.top, 12)
        VStack(spacing: 4) {
            Text("\(transfer.arrived?.exact == true ? "" : "About ")\(amount.formatted(.number.precision(.fractionLength(2)))) AUSD added")
                .font(.system(size: 26, weight: .bold, design: .rounded).monospacedDigit())
                .contentTransition(.numericText())
            Text("From your \(Naira.text(transfer.naira)) bank transfer. It's in your balance.")
                .font(.footnote)
                .foregroundStyle(.secondary)
            if let setUp {
                Text("\(setUp.formatted(.number.precision(.fractionLength(2)))) went to a one-time setup. Your next transfer won't pay it.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        Button(action: onDone) { Text("Done").frame(maxWidth: .infinity) }
            .deskGlassAction(height: 52)
            .onAppear { appeared = true }
    }
}

/// A transfer that didn't make it, said as what happened and what to do, with the reference
/// support needs when there is money to trace.
private struct BankProblem: View {
    let transfer: BankTransfer
    private var bank: BankDeposits { .shared }

    private var title: String {
        switch transfer.phase {
        case .expired: "This transfer ran out of time"
        case .missing: "We haven't seen this transfer"
        case .stuck: "This transfer needs a person"
        default: "This transfer didn't go through"
        }
    }

    private var detail: String {
        switch transfer.phase {
        case .expired:
            "It wasn't paid within the hour, so its account has closed. Don't send money to it. Start a new transfer when you're ready."
        case .missing:
            "It has to be the exact amount, sent once, within the hour. Check your banking app: if the money left your account, send us the reference below and we'll trace it. If it didn't, start a new transfer."
        case .stuck:
            "Your bank transfer was received, but it hasn't reached your balance after a day. Send us the reference below and we'll sort it out."
        default:
            "If money left your bank account for it, send us the reference below and we'll trace it."
        }
    }

    var body: some View {
        Image(systemName: transfer.phase == .expired ? "clock.badge.xmark" : "exclamationmark.triangle.fill")
            .font(.system(size: 40))
            .foregroundStyle(transfer.phase == .expired ? AnyShapeStyle(.secondary) : AnyShapeStyle(.orange))
            .padding(.top, 12)
        VStack(spacing: 6) {
            Text(title).font(.system(size: 22, weight: .bold, design: .rounded))
            Text(detail)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
        }
        if transfer.phase != .expired {
            BankCopyRow(title: "Reference", value: transfer.reference, copies: transfer.id, monospaced: true)
                .deskGlass(in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            Link(destination: URL(string: "https://trydesk.trade/support")!) {
                Text("Contact support").frame(maxWidth: .infinity)
            }
            .deskGlassAction(tint: DeskColor.nightText.color, height: 52)
        }
        Button { bank.finish() } label: { Text("Start a new transfer").frame(maxWidth: .infinity) }
            .deskGlassAction(height: 52)
    }
}
