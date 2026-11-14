import DeskMoney
import DeskUI
import SwiftUI

struct AddFundsSheet: View {
    let model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var copied = false
    @State private var showsSwap = false
    @State private var showsUSDC = false
    @State private var usdc: (raw: Int128, decimals: Int)?
    @State private var showsReceive = false
    @State private var showsDeposit = false
    @State private var depositFamily = DepositAPI.Family.evm
    @State private var depositAddresses: [DepositAPI.Family: String] = [:]
    @State private var depositProblem: String?
    @State private var deposits: [DepositAPI.Deposit] = []
    @State private var depositCopied = false

    private var wallet: Money { model.walletAUSD.value ?? .zero }
    private var mainnet: Bool { model.network.holdsRealFunds }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack(spacing: 12) {
                TokenLogo(asset: .ausd, size: 40)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Add funds").font(.system(size: 22, weight: .heavy, design: .rounded))
                    Text(balanceLine)
                        .font(.system(size: 12, weight: .semibold, design: .rounded).monospacedDigit())
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Button { dismiss() } label: {
                    Image(systemName: "xmark.circle.fill").font(.title2).contentShape(Circle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(.secondary)
            }

            VStack(spacing: 8) {
                if mainnet {
                    option(symbol: "arrow.down.to.line.circle", title: "Deposit from another chain",
                           detail: "USDC, USDT, ETH or SOL · arrives as AUSD") {
                        withAnimation(.snappy(duration: 0.25)) { showsDeposit.toggle() }
                    }
                    if showsDeposit, let wallet = model.address?.checksummed { crossChain(wallet) }
                }
                if let spare = model.swappableMON {
                    option(symbol: "arrow.triangle.2.circlepath", title: "Swap MON for AUSD",
                           detail: "\(spare.display(fractionDigits: 2)) MON available") { showsSwap = true }
                }
                if mainnet, let usdc, usdc.raw > 0 {
                    option(symbol: "dollarsign.arrow.circlepath", title: "Swap USDC for AUSD",
                           detail: "\(USDCSwapModel.readable(usdc.raw, decimals: usdc.decimals)) USDC in wallet") { showsUSDC = true }
                }
                option(symbol: "qrcode", title: "Receive AUSD",
                       detail: mainnet ? "From any wallet or exchange on Monad" : "Send test AUSD to this wallet") {
                    withAnimation(.snappy(duration: 0.25)) { showsReceive.toggle() }
                    if showsReceive { Task { await TradeAlerts.shared.askForDeposits() } }
                }
                if showsReceive, let address = model.address { receive(address.checksummed) }
                if model.network.hasFaucet {
                    option(symbol: "sparkles", title: model.isWorking ? "Sending test funds…" : "Get test AUSD",
                           detail: "Free MON for fees and test AUSD, from the faucet", busy: model.isWorking) {
                        Task { await model.fundWallet() }
                    }
                    .disabled(model.isWorking)
                }
            }

            primary

            Group {
                if let problem = model.openingProblem ?? model.fundingProblem {
                    Label(problem, systemImage: "exclamationmark.circle.fill").foregroundStyle(.red)
                }
                if case .failed(let sentence) = model.deposit {
                    Label(sentence, systemImage: "exclamationmark.circle.fill").foregroundStyle(.red)
                }
                if case .sent = model.deposit {
                    Label("AUSD is now available to trade.", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
                }
                if let sentence = model.fundingStatus ?? model.openingStep.map(FundScreen.stepSentence) {
                    Label(sentence, systemImage: "hourglass").foregroundStyle(.secondary)
                }
            }
            .font(.system(size: 12, weight: .medium, design: .rounded))
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(24)
        .foregroundStyle(.white)
        .preferredColorScheme(.dark)
        .fittedSheet()
        .presentationDragIndicator(.visible)
        .task { await model.refreshBalances() }
        .onDisappear { model.clearDeposit() }
        .onChange(of: model.hasTradingAccount) { _, ready in
            guard ready else { return }
            Task {
                try? await Task.sleep(for: .milliseconds(700))
                dismiss()
                await TradeAlerts.shared.askForDeposits()
            }
        }
        .sheet(isPresented: $showsSwap) {
            SwapSheet(model: model) { showsSwap = false }
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showsUSDC, onDismiss: { Task { await loadUSDC(); await model.refreshBalances() } }) {
            USDCSwapSheet(model: model) { showsUSDC = false }
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        }
        .task { await loadUSDC() }
        #if DEBUG
        .onAppear { if ProcessInfo.processInfo.arguments.contains("-open-deposit") { showsDeposit = true } }
        #endif
    }

    private func loadUSDC() async {
        guard mainnet, let token = try? AppModel.ethereumAddress(String(ChainTable.monadUSDC.dropFirst(2))) else { return }
        usdc = try? await model.tokenBalance(token)
    }

    private var balanceLine: String {
        var parts = ["\(wallet.display()) AUSD in wallet"]
        if let mon = model.walletMON.value { parts.append("\(mon.display(fractionDigits: 2)) MON") }
        if model.hasTradingAccount, let trading = model.collateral.value { parts.append("\(trading.display()) trading") }
        return parts.joined(separator: " · ")
    }

    @ViewBuilder private var primary: some View {
        if model.hasTradingAccount {
            action(model.deposit.isBusy ? "Moving AUSD…" : "Move \(wallet.display()) AUSD to trading",
                   enabled: wallet != .zero && !model.deposit.isBusy, busy: model.deposit.isBusy) {
                Task { await model.depositAUSD(wallet) }
            }
        } else if let short = model.ausdShortfall {
            VStack(spacing: 6) {
                action("Open desk", enabled: false, busy: false) {}
                Text("Perpl opens a desk from \(model.minimumToOpenDesk.display(fractionDigits: 0)) AUSD. \(short.display()) more to go.")
                    .font(.system(size: 12, weight: .medium, design: .rounded).monospacedDigit())
                    .foregroundStyle(.secondary)
            }
        } else if !model.hasSetupGas {
            VStack(spacing: 6) {
                action("Open desk", enabled: false, busy: false) {}
                Text("Opening a desk needs a little MON for network fees. Send at least 0.05 MON here.")
                    .font(.system(size: 12, weight: .medium, design: .rounded))
                    .foregroundStyle(.secondary)
            }
        } else {
            action(model.hasDesk.value == true
                   ? (model.isWorking ? "Reconnecting your desk…" : "Reconnect your desk")
                   : (model.isWorking ? "Opening your desk…" : "Open desk with \(wallet.display()) AUSD"),
                   enabled: !model.isWorking, busy: model.isWorking) {
                Task { await model.openDesk() }
            }
        }
    }

    private func action(_ title: String, enabled: Bool, busy: Bool, perform: @escaping () -> Void) -> some View {
        Button(action: perform) {
            HStack(spacing: 8) {
                if busy { ProgressView().tint(.black).controlSize(.small) }
                Text(title)
            }
            .font(.system(size: 16, weight: .bold, design: .rounded))
            .foregroundStyle(enabled ? .black : .white.opacity(0.45))
            .frame(maxWidth: .infinity)
            .frame(height: 54)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .background(enabled ? DeskColor.action.color : Color.white.opacity(0.1), in: Capsule())
        .disabled(!enabled)
    }

    private func option(symbol: String, title: String, detail: String, busy: Bool = false, perform: @escaping () -> Void) -> some View {
        Button(action: perform) {
            HStack(spacing: 14) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(title).font(.system(size: 16, weight: .semibold, design: .rounded))
                    Text(detail)
                        .font(.system(size: 12, weight: .medium, design: .rounded).monospacedDigit())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)
                }
                Spacer(minLength: 8)
                if busy {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: symbol).font(.system(size: 18, weight: .semibold)).foregroundStyle(.secondary)
                }
            }
            .padding(.horizontal, 18)
            .frame(height: 66)
            .contentShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        }
        .buttonStyle(.plain)
        .deskGlass(interactive: true, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    }

    private func crossChain(_ wallet: String) -> some View {
        VStack(spacing: 12) {
            Picker("From", selection: $depositFamily) {
                Text("Ethereum, Base & more").tag(DepositAPI.Family.evm)
                Text("Solana").tag(DepositAPI.Family.solana)
            }
            .pickerStyle(.segmented)

            if let address = depositAddresses[depositFamily] {
                AddressQR(address: address, size: 150, label: "Deposit address code")
                Button {
                    UIPasteboard.general.string = address
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    withAnimation(.snappy(duration: 0.2)) { depositCopied = true }
                    Task { try? await Task.sleep(for: .seconds(1.4)); withAnimation { depositCopied = false } }
                } label: {
                    Label(depositCopied ? "Address copied" : address, systemImage: depositCopied ? "checkmark" : "doc.on.doc")
                        .font(.system(size: 12, weight: .semibold, design: .monospaced))
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .frame(maxWidth: .infinity)
                        .frame(height: 44)
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .deskGlass(interactive: true, in: Capsule())
                Text(depositFamily.instructions)
                    .font(.system(size: 11, weight: .medium, design: .rounded))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            } else if let depositProblem {
                Label(depositProblem, systemImage: "exclamationmark.circle.fill")
                    .font(.system(size: 12, weight: .medium, design: .rounded))
                    .foregroundStyle(.red)
            } else {
                ProgressView().frame(height: 150)
            }

            ForEach(deposits.prefix(3)) { deposit in
                HStack {
                    Text(deposit.sentLine).foregroundStyle(.secondary)
                    Spacer()
                    Text(deposit.resultLine).foregroundStyle(deposit.phase == "arrived" ? .green : deposit.phase == "pending" ? .secondary : .red)
                }
                .font(.system(size: 12, weight: .semibold, design: .rounded).monospacedDigit())
            }
        }
        .padding(.vertical, 6)
        .transition(.opacity.combined(with: .move(edge: .top)))
        .task(id: depositFamily) { await followDeposits(wallet: wallet, family: depositFamily) }
    }

    /// Makes (or fetches) the address, then watches what arrives there while it's on screen.
    private func followDeposits(wallet: String, family: DepositAPI.Family) async {
        depositProblem = nil
        deposits = []
        if depositAddresses[family] == nil {
            do { depositAddresses[family] = try await DepositAPI.address(wallet: wallet, family: family) }
            catch { depositProblem = (error as? DepositAPI.Failure)?.sentence ?? "Desk couldn't make a deposit address right now."; return }
        }
        var seen: Set<String>?
        while !Task.isCancelled {
            if let latest = try? await DepositAPI.activity(wallet: wallet, family: family) {
                let arrived = Set(latest.filter { $0.phase == "arrived" }.map(\.id))
                // Only a deposit that lands while this is open refreshes; past ones are already counted.
                if let seen, !arrived.subtracting(seen).isEmpty { await model.refreshBalances() }
                seen = arrived
                withAnimation(.snappy(duration: 0.25)) { deposits = latest }
            }
            try? await Task.sleep(for: .seconds(6))
        }
    }

    private func receive(_ address: String) -> some View {
        VStack(spacing: 12) {
            AddressQR(address: address, size: 150)
            Button {
                model.copyAddress()
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                withAnimation(.snappy(duration: 0.2)) { copied = true }
                Task { try? await Task.sleep(for: .seconds(1.4)); withAnimation { copied = false } }
            } label: {
                Label(copied ? "Address copied" : address, systemImage: copied ? "checkmark" : "doc.on.doc")
                    .font(.system(size: 12, weight: .semibold, design: .monospaced))
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .frame(maxWidth: .infinity)
                    .frame(height: 44)
                    .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .deskGlass(interactive: true, in: Capsule())
            Text((mainnet ? "AUSD or MON on Monad mainnet only." : "Monad testnet only.")
                 + (TradeAlerts.shared.sendsDeposits ? " Desk will tell you when it lands." : ""))
                .font(.system(size: 11, weight: .medium, design: .rounded))
                .foregroundStyle(.secondary)
        }
        .padding(.vertical, 6)
        .transition(.opacity.combined(with: .move(edge: .top)))
    }
}

/// Deposit from any chain (web/api/_deposit.mjs): the wallet's Relay deposit addresses and what
/// has arrived through them.
enum DepositAPI {
    struct Failure: Error { let sentence: String }

    enum Family: String, Hashable {
        case evm, solana

        var instructions: String {
            switch self {
            case .evm:
                "Send USDC or USDT on Ethereum, Base, Arbitrum, Optimism, Polygon or BNB Chain, or ETH on Ethereum, Base, Arbitrum or Optimism. It arrives here as AUSD within a minute or two, with a little MON for fees. Send $5 or more; other tokens can't be returned."
            case .solana:
                "Send SOL, USDC or USDT on Solana. It arrives here as AUSD within a minute or two, with a little MON for fees. Send $5 or more, from your own wallet: if a deposit can't be filled it goes back to the wallet that sent it."
            }
        }
    }

    struct Deposit: Decodable, Identifiable, Equatable {
        struct Sent: Decodable, Equatable { let symbol: String; let chainId: Int?; let amount: String? }
        struct Arrived: Decodable, Equatable { let symbol: String; let amount: String? }
        let id: String
        let phase: String
        let sent: Sent
        let arrived: Arrived?

        private static let chains = [1: "Ethereum", 8453: "Base", 42161: "Arbitrum", 10: "Optimism", 137: "Polygon",
                                     56: "BNB Chain", 43114: "Avalanche", 792703809: "Solana"]

        private static func short(_ amount: String?) -> String {
            guard let value = amount.flatMap(Double.init) else { return "" }
            return value.formatted(.number.precision(.fractionLength(0...4)))
        }

        var sentLine: String {
            let chain = sent.chainId.flatMap { Self.chains[$0] }.map { " from \($0)" } ?? ""
            return "\(Self.short(sent.amount)) \(sent.symbol)\(chain)"
        }

        var resultLine: String {
            switch phase {
            case "arrived": "\(Self.short(arrived?.amount)) \(arrived?.symbol ?? "AUSD")"
            case "refunded": "Refunded"
            case "failed": "Failed"
            default: "Arriving…"
            }
        }
    }

    private struct Address: Decodable { let address: String }
    private struct Activity: Decodable { let deposits: [Deposit] }

    private static var base: URL {
        #if DEBUG
        let arguments = ProcessInfo.processInfo.arguments
        if let index = arguments.firstIndex(of: "-api-base"), index + 1 < arguments.count, let url = URL(string: arguments[index + 1] + "/api/relay-quote") { return url }
        #endif
        return URL(string: "https://web-lovat-nine-49.vercel.app/api/relay-quote")!
    }

    static func address(wallet: String, family: Family) async throws -> String {
        try JSONDecoder().decode(Address.self, from: try await call(view: "deposit", wallet: wallet, family: family)).address
    }

    static func activity(wallet: String, family: Family) async throws -> [Deposit] {
        try JSONDecoder().decode(Activity.self, from: try await call(view: "deposit-activity", wallet: wallet, family: family)).deposits
    }

    private static func call(view: String, wallet: String, family: Family) async throws -> Data {
        var components = URLComponents(url: base, resolvingAgainstBaseURL: false)!
        components.queryItems = [.init(name: "view", value: view), .init(name: "wallet", value: wallet), .init(name: "family", value: family.rawValue)]
        guard let (data, response) = try? await URLSession.shared.data(for: URLRequest(url: components.url!, timeoutInterval: 20)),
              let status = (response as? HTTPURLResponse)?.statusCode else {
            throw Failure(sentence: "Desk couldn't be reached. Check the connection and try again.")
        }
        guard status == 200 else {
            throw Failure(sentence: (try? JSONDecoder().decode([String: String].self, from: data))?["error"] ?? "Deposits aren't available right now.")
        }
        return data
    }
}
