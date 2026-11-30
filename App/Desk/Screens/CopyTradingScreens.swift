import DeskFlow
import DeskUI
import SwiftUI

private struct CopyRulesSections: View {
    @Binding var rules: CopyRules
    let network: DeskNetwork

    @State private var lastStop = 25
    @State private var lastTake = 50

    private var stopLoss: Binding<Bool> {
        Binding(get: { rules.stopLossPercent != nil }, set: { on in
            if let stop = rules.stopLossPercent { lastStop = stop }
            rules.stopLossPercent = on ? lastStop : nil
        })
    }

    private var takeProfit: Binding<Bool> {
        Binding(get: { rules.takeProfitPercent != nil }, set: { on in
            if let take = rules.takeProfitPercent { lastTake = take }
            rules.takeProfitPercent = on ? lastTake : nil
        })
    }

    /// The presets plus whatever the rules hold, so a saved value never renders blank.
    private static func options(_ presets: [Int], including value: Int) -> [Int] {
        presets.contains(value) ? presets : (presets + [value]).sorted()
    }

    var body: some View {
        GlassSection("Strategy", footer: strategyFooter) {
            GlassRow("Mode") {
                Picker("Mode", selection: $rules.mode.animation()) {
                    Text("Shadow").tag(CopyMode.shadow)
                    Text("Live").tag(CopyMode.live)
                }
                .pickerStyle(.segmented)
                .fixedSize()
            }
            GlassRow("Direction") {
                Picker("Direction", selection: $rules.direction.animation()) {
                    Text("Follow").tag(CopyDirection.follow)
                    Text("Fade").tag(CopyDirection.fade)
                }
                .pickerStyle(.segmented)
                .fixedSize()
            }
            GlassRow("Sizing") {
                Picker("Sizing", selection: $rules.sizing.animation()) {
                    Text("Fixed").tag(CopySizing.fixed)
                    Text("Conviction").tag(CopySizing.conviction)
                }
                .pickerStyle(.segmented)
                .fixedSize()
            }
        }

        GlassSection("Size", footer: sizeFooter) {
            GlassRow(rules.sizing == .conviction ? "Base margin" : "Margin per trade") {
                Picker("Margin per trade", selection: $rules.marginPerTrade) {
                    ForEach(Self.options([5, 10, 25, 50, 100, 250], including: rules.marginPerTrade), id: \.self) { Text("\($0) AUSD").tag($0) }
                }
                .labelsHidden()
            }
            GlassRow("Leverage cap") {
                Text("\(rules.maxLeverage)×")
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
                    .contentTransition(.numericText())
                Stepper("Leverage cap", value: $rules.maxLeverage.animation(), in: 1...20)
                    .labelsHidden()
            }
            GlassRow("Largest position",
                     value: "\(rules.marginPerTrade * rules.maxLeverage * (rules.sizing == .conviction ? 2 : 1)) AUSD")
        }

        GlassSection("Protection", footer: protectionFooter) {
            Toggle("Stop loss", isOn: stopLoss.animation())
            if let stop = rules.stopLossPercent {
                GlassRow("Loss of margin") {
                    Picker("Stop loss", selection: Binding(get: { stop }, set: { rules.stopLossPercent = $0 })) {
                        ForEach(Self.options([10, 15, 25, 35, 50], including: stop), id: \.self) { Text("−\($0)%").tag($0) }
                    }
                    .labelsHidden()
                }
            }
            Toggle("Take profit", isOn: takeProfit.animation())
            if let take = rules.takeProfitPercent {
                GlassRow("Gain on margin") {
                    Picker("Take profit", selection: Binding(get: { take }, set: { rules.takeProfitPercent = $0 })) {
                        ForEach(Self.options([25, 50, 100, 200], including: take), id: \.self) { Text("+\($0)%").tag($0) }
                    }
                    .labelsHidden()
                }
            }
        }

        GlassSection("Execution", footer: "Price-protected: an order can never fill further than this from their entry, and a copy is skipped if the market is already past it.") {
            Toggle("Close when they close", isOn: $rules.closeWithTrader)
            GlassRow("Max from their entry") {
                Picker("Max from their entry", selection: $rules.maxChaseBps) {
                    ForEach(Self.options([25, 50, 100, 200], including: rules.maxChaseBps), id: \.self) { Text(String(format: "%.2g%%", Double($0) / 100)).tag($0) }
                }
                .labelsHidden()
            }
        }

        if rules.mode == .live && network.holdsRealFunds {
            GlassSection {
                Label("Live copies on mainnet use real AUSD.", systemImage: "exclamationmark.triangle.fill")
                    .foregroundStyle(.orange)
            }
        }
    }

    private var strategyFooter: String {
        let mode = rules.mode == .shadow
            ? "Shadow sends nothing: each copy fills at the live mainnet price with fees, against a 1,000 AUSD paper balance, and is liquidated where the venue would liquidate it."
            : "Live sends real orders to your Perpl \(network.shortName.lowercased()) account, signed on this iPhone."
        let direction = rules.direction == .fade ? " Fade takes the opposite side of every trade they make." : ""
        return mode + direction + " Their past results don't predict yours."
    }

    private var sizeFooter: String {
        rules.sizing == .conviction
            ? "Conviction scales the base margin by how much of their own account they put in: a tenth is 1×, half is 2×, a sliver is 0.5×."
            : "Their size fits their account, not yours. Each copy uses your margin at their leverage, up to your cap."
    }

    private var protectionFooter: String {
        guard let stop = rules.stopLossPercent else {
            return "Without a stop, a copy stays open until they close or you do."
        }
        let move = Double(stop) / Double(rules.maxLeverage)
        return String(format: "At your %d× cap a −%d%% stop is a %.1f%% price move against you; at lower leverage it sits further away. Live stops are placed on Perpl.",
                      rules.maxLeverage, stop, move)
    }
}

private struct PrimaryBarButton: View {
    let title: String
    let action: () -> Void

    var body: some View {
        Button {
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            action()
        } label: {
            Text(title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.black)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 2)
        }
        .controlSize(.large)
        .deskProminentButton()
        .padding(.horizontal, 20)
        .padding(.bottom, 8)
    }
}

struct AutoCopySheet: View {
    let address: String
    let name: String
    let copier: CopyTrader

    @Environment(\.dismiss) private var dismiss
    @State private var rules: CopyRules
    @State private var confirmsStop = false

    init(address: String, name: String, copier: CopyTrader) {
        self.address = address
        self.name = name
        self.copier = copier
        _rules = State(initialValue: copier.rules(for: address) ?? CopyRules())
    }

    private var isActive: Bool { copier.rules(for: address) != nil }

    var body: some View {
        NavigationStack {
            GlassPage {
                GlassSection {
                    HStack(spacing: 12) {
                        TraderAvatar(address: address, size: 38)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(name).font(.headline).lineLimit(1)
                            Text(recordLine).font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
                CopyRulesSections(rules: $rules, network: copier.network)
                if isActive {
                    GlassSection {
                        Button("Stop Copying", role: .destructive) { confirmsStop = true }
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            }
            .tint(DeskColor.rise.color)
            .navigationTitle(isActive ? "Copy Rules" : "Auto-Copy")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
            .safeAreaInset(edge: .bottom) {
                PrimaryBarButton(title: isActive ? "Save Rules" : (rules.mode == .shadow ? "Start Shadow Copy" : "Start Copying")) {
                    copier.start(address, rules: rules)
                    dismiss()
                }
            }
            .confirmationDialog("Stop copying \(name)?", isPresented: $confirmsStop, titleVisibility: .visible) {
                Button("Stop Copying", role: .destructive) {
                    copier.stop(address)
                    dismiss()
                }
            } message: {
                Text("Copies already open stay open, with their stops, until you close them.")
            }
        }
    }

    private var recordLine: String {
        let record = copier.record(for: address)
        guard record.trades > 0 else { return "Try Shadow first: no money moves until you go live." }
        let shadow = DisplayCurrency.shared.format(record.shadow, signed: true)
        let live = DisplayCurrency.shared.format(record.live, signed: true)
        return "Copying so far: \(live) live · \(shadow) shadow"
    }
}

struct CopyBasketSheet: View {
    let copier: CopyTrader

    @Environment(\.dismiss) private var dismiss
    @State private var rules: CopyRules
    @State private var size: Int
    @State private var rotateHours: Int

    init(copier: CopyTrader) {
        self.copier = copier
        _rules = State(initialValue: copier.basket?.rules ?? CopyRules(marginPerTrade: 5, maxLeverage: 3))
        _size = State(initialValue: copier.basket?.size ?? 5)
        _rotateHours = State(initialValue: copier.basket?.rotateHours ?? 24)
    }

    var body: some View {
        NavigationStack {
            GlassPage {
                GlassSection("Basket", footer: "The leaderboard's best, re-picked on this schedule. Open copies keep their stops.") {
                    GlassRow("Traders") {
                        Picker("Traders", selection: $size) {
                            ForEach([3, 5, 10], id: \.self) { Text("Top \($0)").tag($0) }
                        }
                        .labelsHidden()
                    }
                    GlassRow("Re-pick every") {
                        Picker("Re-pick every", selection: $rotateHours) {
                            Text("6 hours").tag(6)
                            Text("Day").tag(24)
                            Text("Week").tag(168)
                        }
                        .labelsHidden()
                    }
                }
                CopyRulesSections(rules: $rules, network: copier.network)
                if copier.basket != nil {
                    GlassSection {
                        Button("Stop Basket", role: .destructive) {
                            copier.stopBasket()
                            dismiss()
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            }
            .tint(DeskColor.rise.color)
            .navigationTitle("Copy a Basket")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
            .safeAreaInset(edge: .bottom) {
                PrimaryBarButton(title: copier.basket == nil ? "Start Basket" : "Save Basket") {
                    copier.startBasket(size: size, rules: rules, rotateHours: rotateHours)
                    dismiss()
                }
            }
        }
    }
}

struct AutoCopyButton: View {
    let rules: CopyRules?
    /// What it says before anyone is copied; a wallet profile says it's their perps.
    var idleSummary = "Shadow or live, follow or fade, with your own limits"
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Image(systemName: rules == nil ? "bolt.fill" : (rules?.mode == .shadow ? "eye.circle.fill" : "bolt.circle.fill"))
                    .font(.body)
                    .foregroundStyle(rules == nil ? AnyShapeStyle(.primary) : AnyShapeStyle(DeskColor.rise.color))
                    .symbolEffect(.pulse, options: .repeating, isActive: rules != nil)
                    .frame(width: 28)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.subheadline.weight(.semibold))
                    Text(summary).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                Spacer(minLength: 8)
                Image(systemName: "chevron.right")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.tertiary)
            }
            .foregroundStyle(.white)
            .padding(.horizontal, 14)
            .padding(.vertical, 9)
            .contentShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        }
        .buttonStyle(.plain)
        .deskGlass(interactive: true, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    }

    private var title: String {
        guard let rules else { return "Auto-Copy" }
        return rules.mode == .shadow ? "Shadow-Copying" : (rules.direction == .fade ? "Fading" : "Auto-Copying")
    }

    private var summary: String {
        guard let rules else { return idleSummary }
        var parts = ["\(rules.marginPerTrade) AUSD", "up to \(rules.maxLeverage)×"]
        if rules.sizing == .conviction { parts.append("conviction") }
        if let stop = rules.stopLossPercent { parts.append("stop −\(stop)%") }
        return parts.joined(separator: " · ")
    }
}

struct CopyStatusCard: View {
    let copier: CopyTrader
    let onOpen: () -> Void

    var body: some View {
        Button(action: onOpen) {
            HStack(spacing: 12) {
                Image(systemName: copier.isPaused ? "pause.circle.fill" : "bolt.circle.fill")
                    .font(.system(size: 24))
                    .foregroundStyle(copier.isPaused ? AnyShapeStyle(.secondary) : AnyShapeStyle(DeskColor.rise.color))
                    .symbolEffect(.pulse, options: .repeating, isActive: !copier.isPaused && copier.readProblem == nil)
                VStack(alignment: .leading, spacing: 2) {
                    Text(headline).font(.subheadline.weight(.semibold))
                    Text(detail)
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 8)
                VStack(alignment: .trailing, spacing: 2) {
                    Text(DisplayCurrency.shared.format(copier.realisedToday, signed: true))
                        .font(.subheadline.weight(.bold).monospacedDigit())
                        .foregroundStyle(pnlTint(copier.realisedToday))
                        .contentTransition(.numericText())
                    Text("Today").font(.caption2).foregroundStyle(.secondary)
                }
            }
            .foregroundStyle(.white)
            .padding(.horizontal, 14)
            .padding(.vertical, 9)
            .contentShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        }
        .buttonStyle(.plain)
        .deskGlass(interactive: true, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    }

    private var headline: String {
        let spotCount = SpotCopier.shared.leaders.count
        if copier.server.isOn ? copier.server.isPaused : copier.isPaused, copier.traders.isEmpty || spotCount == 0 { return "Auto-Copy Paused" }
        let count = copier.traders.count + spotCount + SolanaCopier.shared.leaders.count
        return "Copying \(count) \(count == 1 ? "Trader" : "Traders")" + (copier.basket != nil ? " · Basket" : "")
    }

    private var detail: String {
        let spot = SpotCopier.shared
        let solana = SolanaCopier.shared
        if copier.traders.isEmpty, spot.leaders.isEmpty, !solana.leaders.isEmpty {
            if solana.isPaused { return "Solana copies paused" }
            return solana.isLive ? "On Solana · live" : "On Solana · shadow run"
        }
        if copier.traders.isEmpty, !spot.leaders.isEmpty {
            if spot.isPaused { return "Token copies paused" }
            return "\(spot.leaders.count == 1 ? "Their token trades" : "Their token trades"), copied on Desk's server"
        }
        if copier.server.isOn {
            if let problem = copier.server.problem { return problem }
            return "\(copier.shownOpen.count) open · on Desk's server"
        }
        if let problem = copier.readProblem { return problem }
        return "\(copier.open.count) open · \(copier.isStreaming ? "live from the chain" : "checking every few seconds")"
    }
}

private func pnlTint(_ value: Double) -> Color {
    value < 0 ? DeskColor.fall.color : (value > 0 ? DeskColor.rise.color : .primary)
}

struct CopyActivityScreen: View {
    let model: AppModel
    let copier: CopyTrader
    let directory: TraderDirectory

    @State private var editing: CopiedTrader?
    @State private var boarding: CopiedTrader?
    @State private var boardingSpot: SpotLeaderRef?
    @State private var showsSpot = false
    @State private var spot = SpotCopier.shared
    @State private var solana = SolanaCopier.shared
    @State private var showsSolana = false
    @State private var showsBasket = false
    @State private var showsSettings = false
    @State private var showsShadow = true
    @State private var pickedMode = false
    @State private var goingLive: CopiedTrader?

    private var figures: CopyTrader.Figures { copier.figures(shadow: showsShadow) }
    private var openCopies: [OpenCopy] { copier.shownOpen.filter { $0.shadowed == showsShadow } }
    private var entries: [CopyLogEntry] { copier.shownLog.filter { $0.shadowed == showsShadow } }

    private var records: [String: Double] {
        var out: [String: Double] = [:]
        for entry in copier.shownLog {
            guard let pnl = entry.pnl else { continue }
            let shadow = entry.shadowed
            let key = "\(entry.trader.lowercased())-\(shadow)"
            out[key, default: 0] += pnl
        }
        return out
    }

    var body: some View {
        GlassPage {
            Picker("Results", selection: $showsShadow.animation(.snappy(duration: 0.2))) {
                Text("Shadow").tag(true)
                Text("Live").tag(false)
            }
            .pickerStyle(.segmented)

            summary

            GlassSection("Copying") {
                let records = records
                ForEach(copier.traders) { trader in
                    Button { boarding = trader } label: { traderRow(trader, records) }
                        .buttonStyle(.plain)
                        .contextMenu {
                            if trader.rules.mode == .shadow {
                                Button("Go Live", systemImage: "bolt.fill") { goingLive = trader }
                            } else {
                                Button("Back to Shadow", systemImage: "eye") { copier.setMode(.shadow, for: trader.address) }
                            }
                            Button("Edit Rules", systemImage: "slider.horizontal.3") { editing = trader }
                            Button("Stop Copying", systemImage: "stop.circle", role: .destructive) { copier.stop(trader.address) }
                        }
                }
                Button { showsBasket = true } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "square.stack.3d.up.fill")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(DeskColor.action.color)
                            .frame(width: 30, height: 30)
                            .background(DeskColor.action.color.opacity(0.16), in: Circle())
                        VStack(alignment: .leading, spacing: 1) {
                            Text(copier.basket.map { "Top \($0.size) Basket" } ?? "Copy the Top Traders")
                            Text(basketLine).font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                        chevron
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }

            if !spot.leaders.isEmpty || spot.isOn {
                GlassSection("Copying tokens", footer: spot.leaders.isEmpty ? "Open a wallet you follow and tap Auto-Copy Trades to copy its token buys." : nil) {
                    ForEach(spot.leaders.keys.sorted(), id: \.self) { address in
                        let entry = spot.leaders[address]
                        Button { boardingSpot = SpotLeaderRef(address: address) } label: {
                            HStack(spacing: 10) {
                                TraderAvatar(address: address, size: 28)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(entry?.name ?? directory.name(for: address)).fontWeight(.medium).lineLimit(1)
                                    Text(spotRulesLine(entry?.rules)).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                                }
                                Spacer(minLength: 8)
                                Text(spot.isPaused ? "Paused" : spot.stage == "live" ? "Live" : "Starting")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(spot.isPaused ? AnyShapeStyle(.secondary) : AnyShapeStyle(DeskColor.rise.color))
                                chevron
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .contextMenu {
                            Button("Stop Copying", systemImage: "stop.circle", role: .destructive) {
                                Task { try? await spot.setRules(nil, for: address, name: entry?.name) }
                            }
                        }
                    }
                    Button { showsSpot = true } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "slider.horizontal.3")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(DeskColor.rise.color)
                                .frame(width: 30, height: 30)
                                .background(DeskColor.rise.color.opacity(0.16), in: Circle())
                            VStack(alignment: .leading, spacing: 1) {
                                Text("Token copy limits")
                                Text(spot.limits.map { "Up to \($0.perTrade) AUSD a buy · \($0.perDay) a day" } ?? "Limits, pause and what the copies hold")
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer()
                            chevron
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }

            if !solana.leaders.isEmpty {
                GlassSection("Copying on Solana", footer: solana.isLive ? nil : "A shadow run: Desk logs what it would copy. No money is in the copy wallet and nothing is traded.") {
                    ForEach(solana.leaders.keys.sorted(), id: \.self) { address in
                        let what = solana.leaders[address]
                        Button { showsSolana = true } label: {
                            HStack(spacing: 10) {
                                TraderAvatar(address: address, size: 28)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(solanaName(address)).fontWeight(.medium).lineLimit(1)
                                    Text([what?.perps == true ? "Perps" : nil, what?.tokens == true ? "Tokens" : nil].compactMap { $0 }.joined(separator: " and "))
                                        .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                                }
                                Spacer(minLength: 8)
                                Text(solana.isPaused ? "Paused" : solana.isLive ? "Live" : "Shadow")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(solana.isPaused ? AnyShapeStyle(.secondary) : AnyShapeStyle(DeskColor.rise.color))
                                chevron
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .contextMenu {
                            Button("Stop Copying", systemImage: "stop.circle", role: .destructive) {
                                Task { try? await solana.unfollow(address) }
                            }
                        }
                    }
                }
            }

            if !openCopies.isEmpty {
                GlassSection("Open") {
                    ForEach(openCopies) { copy in
                        OpenCopyRow(copy: copy, name: directory.name(for: copy.trader),
                                    pnl: copy.shadowPnL(takerFeeMicros: copier.takerFee(for: copy.symbol)))
                            .contextMenu {
                                if copier.server.isOn {
                                    Button("Close Now", systemImage: "xmark.circle") { Task { await copier.server.close(copy) } }
                                } else if copy.shadowed {
                                    Button("Close Shadow Copy", systemImage: "xmark.circle") { copier.closeShadow(copy) }
                                }
                            }
                    }
                }
            }

            GlassSection("Recent") {
                if entries.isEmpty {
                    Text("Copies show up here from your traders' next move.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(entries.prefix(4)) { entry in
                        CopyLogRow(entry: entry, name: name(for: entry), compact: true)
                    }
                    if entries.count > 4 {
                        NavigationLink {
                            CopyLogScreen(entries: entries, shadow: showsShadow, name: name(for:))
                        } label: {
                            HStack {
                                Text("See All")
                                Spacer()
                                Text("\(min(entries.count, 200))").foregroundStyle(.secondary).monospacedDigit()
                                chevron
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .tint(DeskColor.rise.color)
        .navigationTitle("Auto-Copy")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.visible, for: .navigationBar)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("Settings", systemImage: "slider.horizontal.3") { showsSettings = true }
            }
        }
        .navigationDestination(item: $boarding) { trader in
            CopyBoardScreen(address: trader.address, model: model, copier: copier, directory: directory)
        }
        .navigationDestination(item: $boardingSpot) { leader in
            CopyBoardScreen(address: leader.address, model: model, copier: copier, directory: directory)
        }
        .navigationDestination(isPresented: $showsSpot) { SpotCopyActivityScreen(model: model) }
        .sheet(isPresented: $showsSolana) {
            SolanaCopyWalletSheet(names: Dictionary(uniqueKeysWithValues: solana.leaders.keys.map { ($0, Optional(solanaName($0))) }), model: model)
        }
        .task(id: model.address?.checksummed) {
            spot.bind(address: model.address?.checksummed)
            await spot.refresh()
            await solana.check()
        }
        #if DEBUG
        .task { if ProcessInfo.processInfo.arguments.contains("-copy-board") { boarding = copier.traders.first } }
        .task {
            guard ProcessInfo.processInfo.arguments.contains("-solana-copy-wallet") else { return }
            try? await Task.sleep(for: .seconds(1))
            showsSolana = true
        }
        #endif
        .sheet(item: $editing) { trader in
            AutoCopySheet(address: trader.address, name: directory.name(for: trader.address), copier: copier)
        }
        .sheet(isPresented: $showsBasket) { CopyBasketSheet(copier: copier) }
        .sheet(isPresented: $showsSettings) { CopySettingsSheet(model: model, copier: copier) }
        .confirmationDialog(
            "Go live copying \(goingLive.map { directory.name(for: $0.address) } ?? "")?",
            isPresented: Binding(get: { goingLive != nil }, set: { if !$0 { goingLive = nil } }),
            titleVisibility: .visible
        ) {
            Button("Go Live", role: .destructive) {
                if let trader = goingLive { copier.setMode(.live, for: trader.address) }
                goingLive = nil
            }
            Button("Keep Shadow", role: .cancel) { goingLive = nil }
        } message: {
            if let trader = goingLive {
                Text("Real AUSD: \(trader.rules.marginPerTrade) margin per copy at up to \(trader.rules.maxLeverage)×, sent to your Perpl \(copier.network.shortName.lowercased()) account.")
            }
        }
        // Opens on the mode with money in it; the person can still flip the switch.
        .task { if !pickedMode { pickedMode = true; showsShadow = !copier.showsLiveFigures } }
        #if DEBUG
        .task { if ProcessInfo.processInfo.arguments.contains("-copy-settings") { showsSettings = true } }
        #endif
    }

    private var summary: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 6) {
                Circle()
                    .fill(statusTint)
                    .frame(width: 7, height: 7)
                Text(statusText)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(statusTint)
                    .lineLimit(1)
            }
            .padding(.horizontal, 10)
            .frame(height: 24)
            .background(.black.opacity(0.35), in: Capsule())

            VStack(alignment: .leading, spacing: 2) {
                Text(DisplayCurrency.shared.format(figures.realised, signed: true))
                    .font(.system(size: 44, weight: .bold, design: .rounded))
                    .monospacedDigit()
                    .foregroundStyle(pnlTint(figures.realised))
                    .contentTransition(.numericText(value: figures.realised))
                    .minimumScaleFactor(0.6)
                    .lineLimit(1)
                Text(showsShadow ? "Shadow result · no money moved" : "Live result on Perpl \(copier.network.shortName.lowercased())")
                    .font(.footnote)
                    .foregroundStyle(.white.opacity(0.62))
            }

            HStack(spacing: 18) {
                stat(figures.winRate.map { String(format: "%.0f%%", $0 * 100) } ?? "—", "Win rate")
                stat("\(figures.copies)", "Copies")
                stat(figures.averageFillSeconds.map { String(format: "%.1fs", $0) } ?? "—", "To fill")
                // Shadow copies fill at the mark by construction, so only live ones have slippage.
                if !showsShadow {
                    stat(figures.averageSlippageBps.map { String(format: "%+.0f bps", $0) } ?? "—", "Vs mark")
                }
            }
            .padding(.top, 2)

            let paused = copier.server.isOn ? copier.server.isPaused : copier.isPaused
            Button { copier.setPaused(!paused) } label: {
                Label(paused ? "Resume" : "Pause", systemImage: paused ? "play.fill" : "pause.fill")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(paused ? DeskColor.onAction.color : .white)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 2)
            }
            .controlSize(.large)
            .modifier(PauseButtonStyle(isPaused: paused))
        }
        .padding(18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background {
            GeometryReader { proxy in
                ZStack(alignment: .topTrailing) {
                    DeskColor.night.color
                    Image("TradeShareCardBackground")
                        .resizable()
                        .scaledToFill()
                        .frame(width: proxy.size.width * 0.95, height: proxy.size.width * 0.95 * 1402 / 1122)
                        .offset(x: proxy.size.width * 0.06, y: -proxy.size.width * 0.05)
                    LinearGradient(stops: [.init(color: .black.opacity(0.55), location: 0),
                                           .init(color: .black.opacity(0.1), location: 0.6),
                                           .init(color: .clear, location: 1)],
                                   startPoint: .leading, endPoint: .trailing)
                }
                .frame(width: proxy.size.width, height: proxy.size.height, alignment: .topTrailing)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 24, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 24, style: .continuous)
                .strokeBorder(DeskColor.action.color.opacity(0.28), lineWidth: 0.8)
        }
    }

    private var isLive: Bool { !copier.isPaused && copier.readProblem == nil && !copier.traders.isEmpty }

    private var statusText: String {
        if copier.traders.isEmpty, !solana.leaders.isEmpty {
            return solana.isPaused ? "Solana copies paused" : solana.isLive ? "Copying on Solana" : "Shadow run on Solana"
        }
        if copier.server.isOn {
            if copier.server.isPaused { return copier.server.snapshot?.copier.pausedBy == "you" ? "Paused on Desk's server" : "Paused: daily loss limit" }
            if copier.server.problem != nil { return "Can't reach Desk's server" }
            return copier.traders.isEmpty ? "On Desk's server · nobody to copy" : "Copying on Desk's server"
        }
        if copier.isPaused { return "Paused" }
        if copier.readProblem != nil { return "Reconnecting" }
        if copier.traders.isEmpty { return "Nobody to copy yet" }
        return copier.isStreaming ? "Copying live" : "Copying"
    }

    private var statusTint: Color {
        if copier.traders.isEmpty, !solana.leaders.isEmpty { return solana.isPaused ? DeskColor.action.color : DeskColor.rise.color }
        if copier.server.isOn {
            if copier.server.isPaused || copier.server.problem != nil { return DeskColor.action.color }
            return copier.traders.isEmpty ? .secondary : DeskColor.rise.color
        }
        if copier.isPaused || copier.readProblem != nil { return DeskColor.action.color }
        return copier.traders.isEmpty ? .secondary : DeskColor.rise.color
    }

    private func stat(_ value: String, _ label: String) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(value)
                .font(.headline.monospacedDigit())
            Text(label)
                .font(.caption2)
                .foregroundStyle(.white.opacity(0.55))
        }
    }

    private var chevron: some View {
        Image(systemName: "chevron.right")
            .font(.footnote.weight(.semibold))
            .foregroundStyle(.tertiary)
    }

    private func solanaName(_ address: String) -> String {
        if let name = TrackedWallets.shared.wallet(for: address)?.name, !name.isEmpty { return name }
        return IdentityDirectory.shared.displayName(for: address)
    }

    private var basketLine: String {
        guard let basket = copier.basket else { return "The leaderboard's best, re-picked for you" }
        let every = basket.rotateHours == 168 ? "week" : "\(basket.rotateHours)h"
        return "\(basket.rules.mode == .shadow ? "Shadow" : "Live") · re-picked every \(every)"
    }

    private func name(for entry: CopyLogEntry) -> String {
        entry.trader.isEmpty ? "Auto-Copy" : directory.name(for: entry.trader)
    }

    private func traderRow(_ trader: CopiedTrader, _ records: [String: Double]) -> some View {
        let shadow = trader.rules.mode == .shadow
        let result = records["\(trader.id)-\(shadow)"]
        return HStack(spacing: 10) {
            TraderAvatar(address: trader.address, size: 30)
            VStack(alignment: .leading, spacing: 1) {
                Text(directory.name(for: trader.address)).lineLimit(1)
                Text("\(trader.rules.mode == .shadow ? "Shadow" : "Live")\(trader.rules.direction == .fade ? " · Fade" : "") · \(trader.rules.marginPerTrade) AUSD · \(trader.rules.maxLeverage)×")
                    .font(.caption)
                    .foregroundStyle(trader.rules.mode == .shadow ? AnyShapeStyle(.secondary) : AnyShapeStyle(DeskColor.rise.color))
            }
            Spacer(minLength: 8)
            if let result {
                Text(DisplayCurrency.shared.format(result, signed: true))
                    .font(.subheadline.weight(.semibold).monospacedDigit())
                    .foregroundStyle(pnlTint(result))
            }
            chevron
        }
        .contentShape(Rectangle())
    }
}

private struct PauseButtonStyle: ViewModifier {
    let isPaused: Bool

    func body(content: Content) -> some View {
        if isPaused {
            content.deskProminentButton()
        } else {
            content.deskSecondaryButton()
        }
    }
}

struct CopySettingsSheet: View {
    let model: AppModel
    let copier: CopyTrader
    @State private var showsServerSheet = false
    @State private var confirmsTurnOff = false
    @State private var turnOffProblem: String?

    private static func ago(_ date: Date?) -> String {
        guard let date else { return "Not yet" }
        if abs(date.timeIntervalSinceNow) < 5 { return "Just now" }
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .short
        return formatter.localizedString(for: date, relativeTo: .now)
    }
    @AppStorage(AutoCopyAway.key) private var copiesWhileAway = false

    @Environment(\.dismiss) private var dismiss
    @AppStorage(AutoCopyPublisher.liveActivityKey) private var showsLiveActivity = true

    var body: some View {
        NavigationStack {
            GlassPage {
                GlassSection("Limits", footer: "Auto-Copy pauses itself if today's copies lose the daily limit.") {
                    GlassRow("Open copies at once") {
                        Picker("Open copies at once", selection: guardBinding(\.maxOpenCopies)) {
                            ForEach([1, 3, 5, 10], id: \.self) { Text("\($0)").tag($0) }
                        }
                        .labelsHidden()
                    }
                    GlassRow("Daily loss limit") {
                        Picker("Daily loss limit", selection: guardBinding(\.dailyLossLimit)) {
                            ForEach([25, 50, 100, 250], id: \.self) { Text("\($0) AUSD").tag($0) }
                        }
                        .labelsHidden()
                    }
                    GlassRow("Max per market") {
                        Picker("Max per market", selection: guardBinding(\.maxMarketExposure)) {
                            ForEach([100, 250, 500, 1000], id: \.self) { Text("\($0) AUSD").tag($0) }
                        }
                        .labelsHidden()
                    }
                }

                serverSection

                if !copier.server.isOn {
                GlassSection(footer: "Woken by a silent push when a trader you copy moves, until iOS closes Desk.") {
                    Toggle(isOn: $copiesWhileAway) {
                        GlassRow("Keep copying when I leave", subtitle: "Woken by a silent push") { EmptyView() }
                    }
                    if copiesWhileAway {
                        GlassRow("Last synced", value: Self.ago(TradeAlerts.shared.lastSyncedAt))
                        GlassRow("Last woken", value: Self.ago(copier.lastWokenAt))
                    }
                    Toggle(isOn: $showsLiveActivity) {
                        GlassRow("Live Activity", subtitle: "Lock Screen and Dynamic Island") { EmptyView() }
                    }
                }
                }
            }
            .tint(DeskColor.rise.color)
            .navigationTitle("Auto-Copy Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
            .sheet(isPresented: $showsServerSheet) { ServerCopySheet(model: model, copier: copier) }
            #if DEBUG
            .task { if ProcessInfo.processInfo.arguments.contains("-server-copy-sheet") { showsServerSheet = true } }
            .task {
                guard ProcessInfo.processInfo.arguments.contains("-server-copy-off") else { return }
                try? await Task.sleep(for: .seconds(2))
                if copier.server.isOn { try? await copier.server.disable() }
            }
            #endif
            .confirmationDialog("Stop copying on Desk's server?", isPresented: $confirmsTurnOff, titleVisibility: .visible) {
                Button("Turn Off", role: .destructive) {
                    Task {
                        do { try await copier.server.disable(); turnOffProblem = nil }
                        catch { turnOffProblem = error.localizedDescription }
                    }
                }
            } message: {
                Text("The server stops at once and its key is retired. Open copies stay open with the stops Perpl holds for them; Desk on this iPhone copies again while it's open.")
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    @ViewBuilder private var serverSection: some View {
        let server = copier.server
        if server.isOn {
            GlassSection("Desk's server", footer: turnOffProblem ?? server.problem ?? "Copies run on Desk's server even with your phone off, inside the limits you approved with Face ID.") {
                GlassRow("Status", value: server.isPaused ? "Paused" : "Copying")
                GlassRow("Last checked", value: Self.ago(server.checkedAt))
                if let caps = server.caps {
                    GlassRow("Most per copy", value: "\(caps.maxMarginPerTrade) AUSD · \(caps.maxLeverage)×")
                    GlassRow("Daily loss cap", value: "\(caps.maxDailyLoss) AUSD")
                }
                Button("Turn Off Server Copying", role: .destructive) { confirmsTurnOff = true }
            }
        } else {
            GlassSection("Desk's server", footer: "Your rules run on Desk's server, so copies happen with your phone off or out of signal. One Face ID signs the limits; the server can't go past them.") {
                Button { showsServerSheet = true } label: {
                    GlassRow("Run on Desk's server", subtitle: "Copy with your phone off") {
                        Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func guardBinding(_ keyPath: WritableKeyPath<CopyGuards, Int>) -> Binding<Int> {
        Binding(get: { copier.guards[keyPath: keyPath] },
                set: { value in
                    var next = copier.guards
                    next[keyPath: keyPath] = value
                    copier.updateGuards(next)
                })
    }
}

struct CopyLogScreen: View {
    let entries: [CopyLogEntry]
    let shadow: Bool
    let name: (CopyLogEntry) -> String

    var body: some View {
        GlassPage {
            GlassSection {
                ForEach(entries.prefix(200)) { entry in
                    CopyLogRow(entry: entry, name: name(entry), compact: false)
                }
            }
        }
        .navigationTitle(shadow ? "Shadow Activity" : "Live Activity")
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct OpenCopyRow: View {
    let copy: OpenCopy
    let name: String
    let pnl: Double?

    var body: some View {
        HStack(spacing: 10) {
            MarketTokenLogo(symbol: copy.symbol, size: 28)
            VStack(alignment: .leading, spacing: 1) {
                Text("\(copy.isLong ? "Long" : "Short") \(copy.symbol) \(copy.leverage)×").fontWeight(.medium)
                Text("\(name) · \(copy.openedAt.formatted(.relative(presentation: .numeric, unitsStyle: .abbreviated)))")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 8)
            if let pnl {
                Text(DisplayCurrency.shared.format(pnl, signed: true))
                    .fontWeight(.semibold)
                    .monospacedDigit()
                    .foregroundStyle(pnlTint(pnl))
                    .contentTransition(.numericText())
            } else {
                Text("On Perpl").font(.caption).foregroundStyle(.secondary)
            }
        }
    }
}

private struct CopyLogRow: View {
    let entry: CopyLogEntry
    let name: String
    var compact = false

    private var icon: (name: String, tint: Color) {
        switch entry.kind {
        case .opened: ("arrow.up.right.circle.fill", DeskColor.rise.color)
        case .closed: ("checkmark.circle.fill", .secondary)
        case .protected: ("shield.lefthalf.filled", .blue)
        case .skipped: ("forward.circle.fill", .secondary)
        case .failed: ("exclamationmark.circle.fill", DeskColor.fall.color)
        case .paused: ("pause.circle.fill", .orange)
        case .resumed: ("play.circle.fill", .green)
        case .basket: ("arrow.triangle.2.circlepath", .secondary)
        }
    }

    private var title: String {
        let side = "\(entry.isLong ? "Long" : "Short") \(entry.symbol)\(entry.leverage.map { " \($0)×" } ?? "")"
        return switch entry.kind {
        case .opened: "Copied \(side)"
        case .closed: "Closed \(side)"
        case .protected: "\(side) closed by its trigger"
        case .skipped: "Skipped \(side)"
        case .failed: "Couldn't copy \(side)"
        case .paused: "Auto-Copy paused"
        case .resumed: "Auto-Copy resumed"
        case .basket: "Basket updated"
        }
    }

    private var when: String {
        let ago = entry.date.formatted(.relative(presentation: .named))
        guard entry.byServer == true, [.opened, .closed, .protected].contains(entry.kind) else { return ago }
        return "\(ago) · while your phone was off"
    }

    var body: some View {
        if compact { compactBody } else { fullBody }
    }

    private var compactBody: some View {
        HStack(spacing: 10) {
            Image(systemName: icon.name)
                .font(.body)
                .foregroundStyle(icon.tint)
            VStack(alignment: .leading, spacing: 1) {
                Text(title).lineLimit(1)
                Text("\(name) · \(when)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 8)
            if let pnl = entry.pnl {
                Text(DisplayCurrency.shared.format(pnl, signed: true))
                    .font(.subheadline.weight(.semibold).monospacedDigit())
                    .foregroundStyle(pnlTint(pnl))
            }
        }
    }

    private var fullBody: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: icon.name)
                .font(.body)
                .foregroundStyle(icon.tint)
                .alignmentGuide(.firstTextBaseline) { $0[.bottom] - 4 }
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline) {
                    Text(title).font(.footnote.weight(.semibold))
                    Spacer(minLength: 8)
                    if let pnl = entry.pnl {
                        Text(DisplayCurrency.shared.format(pnl, signed: true))
                            .font(.footnote.weight(.semibold).monospacedDigit())
                            .foregroundStyle(pnlTint(pnl))
                    }
                }
                Text(entry.detail).font(.caption2).foregroundStyle(.secondary)
                Text(footnote).font(.caption2).foregroundStyle(.tertiary)
            }
        }
    }

    private var footnote: String {
        [name,
         when,
         entry.fillSeconds.map { String(format: "%.1f s after their move", $0) },
         entry.slippageBps.map { String(format: "%+d bps vs mark", $0) }]
            .compactMap { $0 }.joined(separator: " · ")
    }
}

/// A wallet whose token trades are copied, as a navigation item.
struct SpotLeaderRef: Identifiable, Hashable {
    let address: String
    var id: String { address }
}

private func spotRulesLine(_ rules: SpotCopyProtocol.Rules?) -> String {
    guard let rules else { return "Token trades" }
    let size = rules.sizing == .fixed ? "\(Int(rules.amount)) AUSD a buy" : "Their size, up to \(Int(rules.maxPerBuy)) AUSD"
    return size + (rules.copySells ? " · sells with them" : "")
}
