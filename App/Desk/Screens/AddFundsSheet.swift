import DeskMoney
import DeskUI
import SwiftUI

/// Adding money, the way a money app does it: pick how (crypto, or card when it's live), pick
/// the network the money is on, and get an address. Whatever arrives turns into AUSD; which
/// chain carries it is the person's choice of where to send from, never something to manage.
struct AddFundsSheet: View {
    let model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var showsSwap = false
    @State private var showsUSDC = false
    @State private var usdc: (raw: Int128, decimals: Int)?
    @State private var addresses = DepositAddresses()
    @State private var path: [DepositNetwork] = []
    /// Each screen's own height, so the sheet is as tall as what's on it and no taller.
    @State private var heights: [String: CGFloat] = [:]
    @State private var appeared = false

    private var page: String { path.last?.rawValue ?? "root" }
    private var fitted: PresentationDetent {
        let cap = UIScreen.main.bounds.height - 60
        return .height(min(cap, max(260, heights[page] ?? cap)))
    }

    private var wallet: Money { model.walletAUSD.value ?? .zero }
    private var mainnet: Bool { model.network.holdsRealFunds }

    var body: some View {
        NavigationStack(path: $path) {
            List {
                Section {
                    if mainnet {
                        NavigationLink(value: DepositNetwork.choose) {
                            way("Crypto", detail: "USDC, USDT, ETH or SOL from any wallet or exchange", icon: DepositIcon(symbol: "qrcode", color: .indigo, bounce: appeared))
                        }
                        way("Card or Apple Pay", detail: "Coming soon", icon: DepositIcon(symbol: "creditcard.fill", color: .gray, bounce: appeared))
                            .foregroundStyle(.secondary)
                    } else {
                        NavigationLink(value: DepositNetwork.monad) {
                            way("Receive test AUSD", detail: "Send test AUSD to this wallet", icon: DepositIcon(symbol: "qrcode", color: .indigo, bounce: appeared))
                        }
                    }
                    if model.network.hasFaucet {
                        Button { Task { await model.fundWallet() } } label: {
                            way(model.isWorking ? "Sending test funds…" : "Get test AUSD", detail: "Free test funds from the faucet", icon: DepositIcon(symbol: "sparkles", color: .orange, bounce: appeared))
                        }
                        .disabled(model.isWorking)
                    }
                } header: {
                    Text("Deposit with")
                }
                if model.swappableMON != nil || (mainnet && (usdc?.raw ?? 0) > 0) {
                    Section {
                        if let spare = model.swappableMON {
                            Button { showsSwap = true } label: {
                                way("Convert MON", detail: "\(spare.display(fractionDigits: 2)) MON in your wallet", icon: DepositIcon(symbol: "arrow.triangle.2.circlepath", color: .purple, bounce: appeared))
                            }
                        }
                        if mainnet, let usdc, usdc.raw > 0 {
                            Button { showsUSDC = true } label: {
                                way("Convert USDC", detail: "\(USDCSwapModel.readable(usdc.raw, decimals: usdc.decimals)) USDC in your wallet", icon: DepositIcon(symbol: "dollarsign.arrow.circlepath", color: .blue, bounce: appeared))
                            }
                        }
                    } header: {
                        Text("Already in your wallet")
                    } footer: {
                        Text("Turns into AUSD in a few seconds.")
                    }
                }
                if hasStatus {
                    Section {
                        statusLines
                    }
                    .listRowBackground(Color.clear)
                }
            }
            .fitsSheet("root", into: $heights)
            .navigationTitle("Add funds")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    VStack(spacing: 1) {
                        Text("Add funds").font(.headline)
                        Text("\(wallet.display()) AUSD").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                    }
                }
                ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } }
            }
            .safeAreaInset(edge: .bottom) {
                primary
                    .padding(.horizontal, 20)
                    .padding(.bottom, 8)
            }
            .navigationDestination(for: DepositNetwork.self) { network in
                if network == .choose {
                    DepositNetworkList(heights: $heights)
                } else {
                    DepositAddressView(model: model, network: network, addresses: addresses, heights: $heights)
                }
            }
        }
        .preferredColorScheme(.dark)
        .presentationDetents([fitted])
        .animation(.snappy, value: heights[page])
        .presentationDragIndicator(.visible)
        .task { await model.refreshBalances() }
        .task {
            try? await Task.sleep(for: .milliseconds(250))
            appeared = true
        }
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
        .task {
            let arguments = ProcessInfo.processInfo.arguments
            if arguments.contains("-open-deposit") { path = [.choose] }
            if let index = arguments.firstIndex(of: "-open-deposit-network"), index + 1 < arguments.count,
               let network = DepositNetwork(rawValue: arguments[index + 1]) {
                path = [.choose]
                try? await Task.sleep(for: .milliseconds(900))
                path.append(network)
            }
        }
        #endif
    }

    private func way(_ title: String, detail: String, icon: DepositIcon) -> some View {
        Label {
            Text(title)
            Text(detail)
        } icon: {
            icon
        }
        .padding(.vertical, 4)
    }

    private var hasStatus: Bool {
        if model.openingProblem != nil || model.fundingProblem != nil || model.fundingStatus != nil || model.openingStep != nil { return true }
        switch model.deposit {
        case .failed, .sent: return true
        default: return false
        }
    }

    @ViewBuilder private var statusLines: some View {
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
        .font(.footnote)
    }

    private func loadUSDC() async {
        guard mainnet, let token = try? AppModel.ethereumAddress(String(ChainTable.monadUSDC.dropFirst(2))) else { return }
        usdc = try? await model.tokenBalance(token)
    }

    @ViewBuilder private var primary: some View {
        if model.hasTradingAccount, wallet.isZero {
            EmptyView()
        } else if model.hasTradingAccount {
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
                if busy { ProgressView().controlSize(.small) }
                Text(title)
            }
            .frame(maxWidth: .infinity)
        }
        .deskGlassAction()
        .disabled(!enabled)
    }
}

/// Where money can be sent from. Every network but Monad shares a Relay deposit address per
/// family; Monad is the wallet itself.
enum DepositNetwork: String, Hashable, CaseIterable {
    case choose
    case solana, ethereum, base, arbitrum, optimism, polygon, bnb, monad

    static let listed: [DepositNetwork] = [.solana, .ethereum, .base, .arbitrum, .optimism, .polygon, .bnb, .monad]

    var name: String {
        switch self {
        case .choose: "Crypto"
        case .solana: "Solana"
        case .ethereum: "Ethereum"
        case .base: "Base"
        case .arbitrum: "Arbitrum"
        case .optimism: "Optimism"
        case .polygon: "Polygon"
        case .bnb: "BNB Chain"
        case .monad: "Monad"
        }
    }

    var chainID: Int {
        switch self {
        case .choose: 0
        case .solana: 792_703_809
        case .ethereum: 1
        case .base: 8453
        case .arbitrum: 42161
        case .optimism: 10
        case .polygon: 137
        case .bnb: 56
        case .monad: 143
        }
    }

    var family: DepositAPI.Family? {
        switch self {
        case .choose, .monad: nil
        case .solana: .solana
        default: .evm
        }
    }

    /// What can be sent from here, by what the deposit route takes on each chain.
    var tokens: String {
        switch self {
        case .solana: "USDC, USDT or SOL"
        case .ethereum, .base, .arbitrum, .optimism: "USDC, USDT or ETH"
        case .polygon, .bnb: "USDC or USDT"
        case .monad: "AUSD or USDC"
        case .choose: ""
        }
    }

    /// CoinGecko's artwork for each network: sharper than the explorers', and the same set the
    /// app's coin logos come from.
    var icon: URL? {
        let path = switch self {
        case .solana: "5/large/solana.png"
        case .ethereum: "279/large/ethereum.png"
        case .base: "131/large/base.png"
        case .arbitrum: "33/large/AO_logomark.png"
        case .optimism: "41/large/optimism.png"
        case .polygon: "15/large/polygon_pos.png"
        case .bnb: "1/large/bnb_smart_chain.png"
        case .monad: "22182/large/monad.png"
        case .choose: ""
        }
        return URL(string: "https://coin-images.coingecko.com/asset_platforms/images/" + path)
    }
}

/// A network as an app-icon tile, so a square mark (Base's) and round ones (everyone else's)
/// sit together.
struct ChainTile: View {
    let network: DepositNetwork
    var size: CGFloat = 32

    var body: some View {
        RemoteImage(url: network.icon) {
            Text(network.name.prefix(1)).font(.system(size: size * 0.45, weight: .bold, design: .rounded))
        }
        .scaledToFit()
        .padding(size * 0.12)
        .frame(width: size, height: size)
        .background(.white.opacity(0.08), in: RoundedRectangle(cornerRadius: size * 0.26, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: size * 0.26, style: .continuous).strokeBorder(.white.opacity(0.1)))
        .accessibilityLabel(network.name)
    }
}

/// A way to add money, as a coloured tile whose symbol bounces once when the sheet opens.
struct DepositIcon: View {
    let symbol: String
    let color: Color
    var bounce = false

    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: 16, weight: .semibold))
            .foregroundStyle(.white)
            .symbolEffect(.bounce, value: bounce)
            .frame(width: 32, height: 32)
            .background(color.gradient, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    }
}

extension View {
    /// Reports how tall this screen's scrolling content is, bars and insets included, so the
    /// sheet holding it can be exactly that tall.
    func fitsSheet(_ key: String, into heights: Binding<[String: CGFloat]>) -> some View {
        onScrollGeometryChange(for: CGFloat.self) { geometry in
            // The bottom inset is capped at the home indicator's: a list pads its end on its own.
            geometry.contentSize.height + geometry.contentInsets.top + min(geometry.contentInsets.bottom, 40)
        } action: { _, height in
            heights.wrappedValue[key] = ceil(height)
        }
    }
}

private struct DepositNetworkList: View {
    @Binding var heights: [String: CGFloat]
    @State private var appeared = false

    var body: some View {
        List {
            Section {
                ForEach(DepositNetwork.listed, id: \.self) { network in
                    NavigationLink(value: network) {
                        LabeledContent {
                            Text(network.tokens).font(.footnote)
                        } label: {
                            Label {
                                Text(network.name)
                            } icon: {
                                ChainTile(network: network, size: 32)
                                    .scaleEffect(appeared ? 1 : 0.6)
                                    .opacity(appeared ? 1 : 0)
                                    .animation(.spring(duration: 0.45, bounce: 0.4).delay(0.04 * Double(DepositNetwork.listed.firstIndex(of: network) ?? 0)), value: appeared)
                            }
                        }
                    }
                }
            } footer: {
                Text("Pick the network the money is on now. Whatever you send turns into AUSD in your balance.")
            }
        }
        .fitsSheet(DepositNetwork.choose.rawValue, into: $heights)
        .navigationTitle("Choose a network")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { appeared = true }
    }
}

/// Deposit addresses are made once per family and shared by every network in it.
@MainActor @Observable
final class DepositAddresses {
    var byFamily: [DepositAPI.Family: String] = [:]
}

private struct DepositAddressView: View {
    let model: AppModel
    let network: DepositNetwork
    let addresses: DepositAddresses
    @Binding var heights: [String: CGFloat]
    @State private var problem: String?
    @State private var deposits: [DepositAPI.Deposit] = []
    @State private var copied = false
    /// On Solana, USDC goes straight to the account's own Solana address, where bets and perps
    /// spend it as it is; SOL and USDT go through the converting address.
    @State private var direct = true
    @State private var revealing = false
    @State private var landed: Double?

    private var predictions: PredictionsAccount { .shared }
    private var isDirect: Bool { network == .solana && direct }

    private var address: String? {
        if isDirect { return predictions.owner }
        guard let family = network.family else { return model.address?.checksummed }
        return addresses.byFamily[family]
    }

    private var instructions: String {
        switch network {
        case .monad:
            return "Send AUSD or USDC on Monad. AUSD lands as it is; USDC shows up under Add funds to convert in one tap."
        case .solana where direct:
            return "Send USDC on Solana from any wallet or exchange. It's in your balance in seconds, ready for bets and perps on Solana. Nothing to convert."
        case .solana:
            return "Send SOL or USDT on Solana, from a wallet you own. It turns into AUSD in your balance within a minute or two. Send $5 or more."
        default:
            return "Send \(network.tokens) on \(network.name). It turns into AUSD in your balance within a minute or two. Send $5 or more; other tokens can't be returned."
        }
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 20) {
                ChainTile(network: network, size: 56)
                if network == .solana {
                    Picker("What you're sending", selection: $direct.animation(.snappy)) {
                        Text("USDC").tag(true)
                        Text("SOL or USDT").tag(false)
                    }
                    .pickerStyle(.segmented)
                }
                Text(instructions)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                if let address {
                    AddressQR(address: address, size: 200, label: "\(network.name) deposit address")
                    Text(address)
                        .font(.system(.callout, design: .monospaced))
                        .multilineTextAlignment(.center)
                        .textSelection(.enabled)
                    Button(copied ? "Copied" : "Copy address", systemImage: copied ? "checkmark" : "doc.on.doc") {
                        UIPasteboard.general.string = address
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        withAnimation(.snappy) { copied = true }
                        Task { try? await Task.sleep(for: .seconds(1.4)); withAnimation { copied = false } }
                    }
                    .deskSecondaryButton()
                    .controlSize(.large)
                } else if let problem {
                    Label(problem, systemImage: "exclamationmark.circle.fill").foregroundStyle(DeskColor.fall.color)
                } else if isDirect {
                    // The Solana address comes from the passkey: one Face ID, nothing signed.
                    Button { reveal() } label: {
                        if revealing { ProgressView() } else { Label("Show my Solana address", systemImage: "faceid") }
                    }
                    .deskSecondaryButton()
                    .controlSize(.large)
                    .frame(height: 200)
                } else {
                    ProgressView().frame(height: 200)
                }
                if isDirect, let landed {
                    Label(String(format: "%.2f arrived. It's in your balance.", landed), systemImage: "checkmark.circle.fill")
                        .font(.subheadline.weight(.semibold).monospacedDigit())
                        .foregroundStyle(DeskColor.rise.color)
                }
                if !deposits.isEmpty && !isDirect {
                    VStack(spacing: 8) {
                        ForEach(deposits.prefix(4)) { deposit in
                            LabeledContent(deposit.sentLine) {
                                Text(deposit.resultLine)
                                    .foregroundStyle(deposit.phase == "arrived" ? DeskColor.rise.color : deposit.phase == "pending" ? .secondary : DeskColor.fall.color)
                            }
                        }
                    }
                    .font(.footnote.monospacedDigit())
                    .padding(.top, 4)
                }
            }
            .padding(.horizontal, 24)
            .padding(.vertical, 16)
        }
        .fitsSheet(network.rawValue, into: $heights)
        .navigationTitle("Deposit on \(network.name)")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: isDirect) { if isDirect { await watchDirect() } else { await follow() } }
    }

    private func reveal() {
        guard !revealing else { return }
        revealing = true
        problem = nil
        Task {
            predictions.bind(wallet: model.address?.checksummed)
            do { try await predictions.turnOn(model: model) } catch {
                problem = PredictionsAccount.sentence(for: error)
            }
            revealing = false
        }
    }

    /// Watches the Solana side while the address is up, and says when money lands.
    private func watchDirect() async {
        predictions.bind(wallet: model.address?.checksummed)
        await predictions.refresh()
        var before = predictions.overview == nil ? nil : predictions.dollars
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(5))
            guard predictions.owner != nil else { continue }
            await predictions.refresh()
            guard predictions.overview != nil else { continue }
            if let before, predictions.dollars > before + 0.009 {
                withAnimation(.snappy) { landed = (landed ?? 0) + predictions.dollars - before }
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                await model.refreshBalances()
            }
            before = predictions.dollars
        }
    }

    /// Makes (or fetches) the address, then watches what arrives there while it's on screen.
    private func follow() async {
        guard let family = network.family, let wallet = model.address?.checksummed else {
            if network == .monad { await TradeAlerts.shared.askForDeposits() }
            return
        }
        if addresses.byFamily[family] == nil {
            do { addresses.byFamily[family] = try await DepositAPI.address(wallet: wallet, family: family) }
            catch { problem = (error as? DepositAPI.Failure)?.sentence ?? "Desk couldn't make a deposit address right now."; return }
        }
        var seen: Set<String>?
        while !Task.isCancelled {
            if let latest = try? await DepositAPI.activity(wallet: wallet, family: family) {
                let mine = latest.filter { $0.sent.chainId == nil || $0.sent.chainId == network.chainID }
                let arrived = Set(latest.filter { $0.phase == "arrived" }.map(\.id))
                // Only a deposit that lands while this is open refreshes; past ones are already counted.
                if let seen, !arrived.subtracting(seen).isEmpty { await model.refreshBalances() }
                seen = arrived
                withAnimation(.snappy) { deposits = mine }
            }
            try? await Task.sleep(for: .seconds(6))
        }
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
                "Send USDC or USDT on Ethereum, Base, Arbitrum, Optimism, Polygon or BNB Chain, or ETH on Ethereum, Base, Arbitrum or Optimism. It arrives here as AUSD within a minute or two. Send $5 or more; other tokens can't be returned."
            case .solana:
                "Send SOL, USDC or USDT on Solana. It arrives here as AUSD within a minute or two. Send $5 or more, from your own wallet: if a deposit can't be filled it goes back to the wallet that sent it."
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
