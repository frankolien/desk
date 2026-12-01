import SwiftUI

/// Which Markets segments show, and in what order, kept on the phone.
enum MarketsDisplay {
    static let orderKey = "desk.markets.order"
    static let hiddenKey = "desk.markets.hidden"
    static let defaultOrder = MarketsScreen.Segment.allCases.map(\.rawValue).joined(separator: ",")

    static func order(_ stored: String) -> [MarketsScreen.Segment] {
        let read = stored.split(separator: ",").compactMap { MarketsScreen.Segment(rawValue: String($0)) }
        var seen = Set<MarketsScreen.Segment>()
        let unique = read.filter { seen.insert($0).inserted }
        return unique + MarketsScreen.Segment.allCases.filter { !seen.contains($0) }
    }

    static func hidden(_ stored: String) -> Set<MarketsScreen.Segment> {
        Set(stored.split(separator: ",").compactMap { MarketsScreen.Segment(rawValue: String($0)) })
    }

    static let blurbs: [MarketsScreen.Segment: String] = [
        .coins: "Trending, crypto and most held tokens",
        .perps: "Every perp, on the venue that trades it most",
        .predict: "Live rounds and prediction markets",
        .stocks: "Tokenized stocks at their real price",
    ]
}

/// Display settings: switch Markets segments on or off and drag them into order.
struct MarketsDisplaySheet: View {
    @Binding var order: String
    @Binding var hidden: String
    @Environment(\.dismiss) private var dismiss

    private var segments: [MarketsScreen.Segment] { MarketsDisplay.order(order) }
    private var off: Set<MarketsScreen.Segment> { MarketsDisplay.hidden(hidden) }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach(Array(segments.enumerated()), id: \.element) { index, segment in
                        HStack(spacing: 12) {
                            Text("\(index + 1)")
                                .font(.system(size: 13, weight: .bold, design: .rounded).monospacedDigit())
                                .foregroundStyle(.secondary)
                                .frame(width: 18)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(segment.rawValue).font(.system(size: 16, weight: .semibold, design: .rounded))
                                Text(MarketsDisplay.blurbs[segment] ?? "")
                                    .font(.system(size: 12, weight: .medium, design: .rounded))
                                    .foregroundStyle(.secondary)
                            }
                            Spacer(minLength: 8)
                            Toggle("", isOn: binding(for: segment))
                                .labelsHidden()
                                .disabled(!off.contains(segment) && segments.count - off.count <= 1)
                        }
                    }
                    .onMove { from, to in
                        var list = segments
                        list.move(fromOffsets: from, toOffset: to)
                        order = list.map(\.rawValue).joined(separator: ",")
                    }
                } header: {
                    Text("Markets")
                } footer: {
                    Text("Drag to reorder. At least one stays on.")
                }
            }
            .environment(\.editMode, .constant(.active))
            .navigationTitle("Display settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Reset") {
                        order = MarketsDisplay.defaultOrder
                        hidden = ""
                    }
                }
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
    }

    private func binding(for segment: MarketsScreen.Segment) -> Binding<Bool> {
        Binding(
            get: { !off.contains(segment) },
            set: { on in
                var set = off
                if on { set.remove(segment) } else { set.insert(segment) }
                hidden = MarketsScreen.Segment.allCases.filter { set.contains($0) }.map(\.rawValue).joined(separator: ",")
            }
        )
    }
}
