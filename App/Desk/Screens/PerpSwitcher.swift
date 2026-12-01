import DeskPerpl
import DeskUI
import Observation
import SwiftUI

/// A perp market's page, on whichever venue trades it, with a row of other markets to switch to
/// without leaving: the page underneath is swapped in place, across venues.
struct PerpMarketHost: View {
    let app: AppModel
    /// Opens a market this host can't show itself (Perpl's page needs the Monad session).
    var elsewhere: ((PerpListing) -> Void)?

    @State private var pick: PerpPick

    init(app: AppModel, venue: PerpListing.Venue, symbol: String, elsewhere: ((PerpListing) -> Void)? = nil) {
        self.app = app
        self.elsewhere = elsewhere
        _pick = State(initialValue: PerpPick(venue: venue, symbol: symbol))
    }

    var body: some View {
        Group {
            switch pick.venue {
            case .phoenix: PhoenixPerpScreen(app: app, symbol: pick.symbol)
            default: SolanaPerpDetailScreen(app: app, symbol: pick.symbol)
            }
        }
        .id(pick)
        .environment(\.perpSwitch, PerpSwitch(allowsPerpl: elsewhere != nil) { listing in
            switch listing.venue {
            case .jupiter, .phoenix: pick = PerpPick(venue: listing.venue, symbol: listing.venueSymbol)
            case .perpl: elsewhere?(listing)
            }
        })
        .task { if PerpsAll.shared.listings.isEmpty { await PerpsAll.shared.load() } }
    }
}

struct PerpPick: Hashable {
    let venue: PerpListing.Venue
    let symbol: String
}

extension PerpListing.Venue: Hashable {}

/// What a market page needs to offer others: how to switch, and whether Perpl's can be opened.
struct PerpSwitch: Sendable {
    let allowsPerpl: Bool
    let pick: @MainActor @Sendable (PerpListing) -> Void
}

private struct PerpSwitchKey: EnvironmentKey { static let defaultValue: PerpSwitch? = nil }

extension EnvironmentValues {
    var perpSwitch: PerpSwitch? {
        get { self[PerpSwitchKey.self] }
        set { self[PerpSwitchKey.self] = newValue }
    }
}

/// The person's starred perps, by asset, newest first. They lead the switcher's row.
@MainActor @Observable
final class PerpStars {
    static let shared = PerpStars()
    private static let key = "desk.perps.starred"

    private(set) var symbols: [String] = (UserDefaults.standard.string(forKey: PerpStars.key) ?? "")
        .split(separator: ",").map(String.init)

    func contains(_ symbol: String) -> Bool { symbols.contains(symbol) }

    func toggle(_ symbol: String) {
        if let index = symbols.firstIndex(of: symbol) { symbols.remove(at: index) } else { symbols.insert(symbol, at: 0) }
        UserDefaults.standard.set(symbols.joined(separator: ","), forKey: Self.key)
    }
}

/// Live price, change and volume for a listing, from its venue's feed when it has one.
@MainActor
enum PerpQuote {
    static func of(_ listing: PerpListing) -> (price: String, change: Double?, volume: Double) {
        switch listing.venue {
        case .jupiter:
            let live = SolanaPerpsAccount.shared.market(listing.venueSymbol)
            let price = live?.price ?? listing.price
            return (price.map(SolanaPerpFormat.price) ?? "—", live?.change ?? listing.change, live?.volume ?? listing.volume)
        case .phoenix:
            let live = PhoenixPerps.shared.market(listing.venueSymbol)
            let price = live?.price ?? listing.price
            return (price.map(PhoenixFormat.price) ?? "—", live?.change ?? listing.change, live?.volume ?? listing.volume)
        case .perpl:
            return (listing.price.map(PhoenixFormat.price) ?? "—", listing.change, listing.volume)
        }
    }
}

/// A listing's coin with its venue's badge, as the perps list draws it.
struct PerpListingLogo: View {
    let listing: PerpListing
    let size: CGFloat

    var body: some View {
        switch listing.venue {
        case .jupiter: MarketTokenLogo(symbol: listing.symbol, size: size, jupiter: true)
        case .perpl: MarketTokenLogo(symbol: listing.symbol, size: size, venue: true)
        case .phoenix:
            MarketTokenLogo(symbol: listing.symbol, size: size, remoteURL: listing.logo.flatMap(URL.init(string:)))
                .overlay(alignment: .bottomTrailing) { PhoenixBadge(size: size * 0.38).offset(x: 2, y: 2) }
        }
    }
}

/// Above a market's price: the person's starred perps and the most traded ones, the one on screen
/// picked out, and a button for the whole list.
struct PerpSwitcherBar: View {
    let venue: PerpListing.Venue
    let venueSymbol: String
    let action: PerpSwitch

    @State private var showsAll = false

    private var all: PerpsAll { .shared }
    private var stars: PerpStars { .shared }

    private var current: PerpListing? {
        all.listings.first { $0.venue == venue && $0.venueSymbol == venueSymbol }
            ?? all.listings.first { $0.symbol.uppercased() == venueSymbol.uppercased() }
    }

    private var offered: [PerpListing] {
        all.listings.filter { action.allowsPerpl || $0.venue != .perpl }
    }

    private var chips: [PerpListing] {
        let starred = stars.symbols.compactMap { symbol in offered.first { $0.symbol == symbol } }
        let top = offered.sorted { $0.volume > $1.volume }.prefix(8)
        var seen = Set<String>()
        var row = (starred + top).filter { seen.insert($0.symbol).inserted }
        if let current, !seen.contains(current.symbol) { row.insert(current, at: 0) }
        return row
    }

    var body: some View {
        HStack(spacing: 8) {
            ScrollViewReader { scroller in
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(chips) { listing in
                            chip(listing).id(listing.symbol)
                        }
                    }
                }
                .onAppear { if let current { scroller.scrollTo(current.symbol, anchor: .center) } }
            }
            Button { showsAll = true } label: {
                Image(systemName: "chevron.down")
                    .font(.system(size: 14, weight: .bold))
                    .frame(width: 40, height: 40)
                    .contentShape(Circle())
            }
            .buttonStyle(DeskPressStyle())
            .foregroundStyle(DeskColor.nightText.color)
            .deskGlass(interactive: true, in: Circle())
            .accessibilityLabel("All markets")
        }
        .frame(height: 44)
        .sheet(isPresented: $showsAll) {
            PerpMarketPicker(current: current?.symbol, allowsPerpl: action.allowsPerpl) { listing in
                showsAll = false
                if listing.symbol != current?.symbol { action.pick(listing) }
            }
        }
        #if DEBUG
        .task { await debugSteps() }
        #endif
    }

    private func chip(_ listing: PerpListing) -> some View {
        let selected = listing.symbol == current?.symbol
        return Button {
            guard !selected else { return }
            Haptics.selection()
            action.pick(listing)
        } label: {
            HStack(spacing: 7) {
                PerpListingLogo(listing: listing, size: 24)
                Text(listing.symbol)
                    .font(.system(size: 14, weight: .bold, design: .rounded))
                Text("\(Int(listing.maxLeverage))x")
                    .font(.system(size: 11, weight: .bold, design: .rounded))
                    .padding(.horizontal, 5)
                    .padding(.vertical, 2)
                    .background((selected ? Color.black : Color.white).opacity(0.1), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
            }
            .foregroundStyle(selected ? Color.black : DeskColor.nightText.color)
            .padding(.leading, 6)
            .padding(.trailing, 10)
            .frame(height: 38)
            .background(selected ? Color.white : Color.white.opacity(0.08), in: Capsule())
            .contentShape(Capsule())
        }
        .buttonStyle(DeskPressStyle())
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    #if DEBUG
    /// `-perp-star <SYM>`, `-perp-switch-to <SYM>`, `-perp-switch-sheet`, `-perp-switch-pick <SYM>`:
    /// the bar's taps, for checking where they land.
    private func debugSteps() async {
        let arguments = ProcessInfo.processInfo.arguments
        func value(_ flag: String) -> String? {
            arguments.firstIndex(of: flag).flatMap { $0 + 1 < arguments.count ? arguments[$0 + 1] : nil }
        }
        while all.listings.isEmpty { try? await Task.sleep(for: .milliseconds(300)) }
        if let symbol = value("-perp-star"), !stars.contains(symbol) { stars.toggle(symbol) }
        if let symbol = value("-perp-switch-to"), symbol != current?.symbol, let listing = all.listing(symbol) {
            try? await Task.sleep(for: .seconds(3))
            action.pick(listing)
        }
        if arguments.contains("-perp-switch-sheet"), Self.sheetOnce {
            Self.sheetOnce = false
            try? await Task.sleep(for: .seconds(3))
            showsAll = true
        }
    }

    private static var sheetOnce = true
    #endif
}

/// Every perp, one per asset, to switch to: by kind, searchable, starred ones marked.
struct PerpMarketPicker: View {
    let current: String?
    let allowsPerpl: Bool
    let onPick: (PerpListing) -> Void

    @State private var query = ""
    @State private var kind: PhoenixMarket.Kind?

    private var stars: PerpStars { .shared }

    private var shown: [PerpListing] {
        PerpsAll.shared.listings
            .filter { (allowsPerpl || $0.venue != .perpl) && (kind == nil || $0.kind == kind) && $0.matches(query) }
            .sorted { $0.volume > $1.volume }
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            kindChip(nil, "All")
                            ForEach(PhoenixMarket.Kind.allCases, id: \.self) { kindChip($0, PhoenixFormat.kind($0)) }
                        }
                    }
                    .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
                    .listRowBackground(Color.clear)
                }
                Section {
                    ForEach(shown) { listing in row(listing) }
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search markets")
            .navigationTitle("Select market")
            .navigationBarTitleDisplayMode(.inline)
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .task { await SolanaPerpLive.shared.watch() }
        .task { await PhoenixLive.shared.watch() }
        #if DEBUG
        .task {
            let arguments = ProcessInfo.processInfo.arguments
            guard let index = arguments.firstIndex(of: "-perp-switch-pick"), index + 1 < arguments.count,
                  let listing = PerpsAll.shared.listing(arguments[index + 1]) else { return }
            try? await Task.sleep(for: .seconds(3))
            onPick(listing)
        }
        #endif
    }

    private func kindChip(_ value: PhoenixMarket.Kind?, _ title: String) -> some View {
        let on = kind == value
        return Button { kind = value } label: {
            Text(title)
                .font(.system(size: 14, weight: .semibold, design: .rounded))
                .foregroundStyle(on ? Color.black : DeskColor.nightText.color)
                .padding(.horizontal, 14)
                .frame(height: 34)
                .background(on ? Color.white : Color.white.opacity(0.08), in: Capsule())
        }
        .buttonStyle(.plain)
    }

    private func row(_ listing: PerpListing) -> some View {
        let quote = PerpQuote.of(listing)
        let starred = stars.contains(listing.symbol)
        return HStack(spacing: 12) {
            Button { stars.toggle(listing.symbol) } label: {
                Image(systemName: starred ? "star.fill" : "star")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(starred ? Color.yellow : DeskColor.nightMuted.color)
                    .frame(width: 28, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(starred ? "Unstar \(listing.symbol)" : "Star \(listing.symbol)")

            Button { onPick(listing) } label: {
                HStack(spacing: 12) {
                    PerpListingLogo(listing: listing, size: 38)
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            Text(listing.symbol).font(.system(size: 16, weight: .bold, design: .rounded))
                            Text("\(Int(listing.maxLeverage))x")
                                .font(.system(size: 11, weight: .bold, design: .rounded))
                                .padding(.horizontal, 5)
                                .padding(.vertical, 2)
                                .background(Color.white.opacity(0.1), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                        }
                        Text(quote.volume > 0 ? "\(TraderFormat.compact(quote.volume)) Vol" : listing.name)
                            .font(.system(size: 13, weight: .medium, design: .rounded).monospacedDigit())
                            .foregroundStyle(DeskColor.nightMuted.color)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 8)
                    VStack(alignment: .trailing, spacing: 3) {
                        Text(quote.price).font(.system(size: 16, weight: .bold, design: .rounded).monospacedDigit())
                        Text(quote.change.map { String(format: "%+.2f%%", $0) } ?? "—")
                            .font(.system(size: 13, weight: .semibold, design: .rounded).monospacedDigit())
                            .foregroundStyle((quote.change ?? 0) >= 0 ? DeskColor.rise.color : DeskColor.fall.color)
                    }
                }
                .foregroundStyle(DeskColor.nightText.color)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .listRowBackground(listing.symbol == current ? Color.white.opacity(0.06) : Color.clear)
        .listRowInsets(EdgeInsets(top: 4, leading: 8, bottom: 4, trailing: 16))
    }
}
