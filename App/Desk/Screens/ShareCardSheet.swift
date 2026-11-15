import DeskUI
import PhotosUI
import SwiftUI
import UIKit

/// A card made to be posted: a 900 × 1125 image over Desk's background or the person's own
/// photo, saved to Photos or handed to the share sheet. The card itself is supplied by the
/// caller and drawn with whichever photo is chosen.
struct ShareCardSheet<Card: View>: View {
    let title: String
    @ViewBuilder let card: (UIImage?) -> Card

    static var size: CGSize { CGSize(width: 900, height: 1125) }

    @Environment(\.dismiss) private var dismiss
    @State private var photoItem: PhotosPickerItem?
    @State private var photo: UIImage?
    @State private var rendered: UIImage?
    @State private var presentsActivity = false
    @State private var saveNotice: String?
    @State private var saver = PhotoSaver()

    var body: some View {
        NavigationStack {
            ZStack {
                DeskColor.night.color.ignoresSafeArea()
                GeometryReader { proxy in
                    let usableWidth = proxy.size.width - 28
                    let controlsHeight: CGFloat = 174
                    let cardHeight = min(usableWidth * 1.25, proxy.size.height - controlsHeight)
                    let cardWidth = cardHeight * 0.8

                    VStack(spacing: 10) {
                        card(photo)
                            .frame(width: Self.size.width, height: Self.size.height)
                            .scaleEffect(cardWidth / Self.size.width, anchor: .topLeading)
                            .frame(width: cardWidth, height: cardHeight, alignment: .topLeading)
                            .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 22).stroke(Color.white.opacity(0.1)))
                            .frame(maxWidth: .infinity)

                        backgroundPicker

                        HStack(spacing: 10) {
                            Button(action: save) {
                                Label("Save", systemImage: "square.and.arrow.down")
                                    .font(.system(size: 16, weight: .bold, design: .rounded))
                                    .frame(maxWidth: .infinity).frame(height: 48)
                                    .contentShape(Capsule())
                            }
                            .buttonStyle(.plain)
                            .foregroundStyle(DeskColor.nightText.color)
                            .background(DeskColor.nightChip.color, in: Capsule())
                            .overlay(Capsule().stroke(Color.white.opacity(0.12)))

                            Button {
                                rendered = render()
                                presentsActivity = rendered != nil
                            } label: {
                                Label("Share", systemImage: "square.and.arrow.up")
                                    .font(.system(size: 16, weight: .bold, design: .rounded))
                                    .frame(maxWidth: .infinity).frame(height: 48)
                                    .contentShape(Capsule())
                            }
                            .buttonStyle(.plain)
                            .foregroundStyle(DeskColor.night.color)
                            .background(DeskColor.action.color, in: Capsule())
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }.foregroundStyle(DeskColor.action.color)
                }
            }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .onChange(of: photoItem) { _, item in
            guard let item else { return }
            Task {
                guard let data = try? await item.loadTransferable(type: Data.self),
                      let selected = UIImage(data: data) else { return }
                photo = selected
            }
        }
        #if DEBUG
        .task {
            if ProcessInfo.processInfo.arguments.contains("-share-photo") {
                photo = UIGraphicsImageRenderer(size: CGSize(width: 300, height: 700)).image { context in
                    UIColor.systemTeal.setFill(); context.fill(CGRect(x: 0, y: 0, width: 300, height: 700))
                    UIColor.systemOrange.setFill(); context.fill(CGRect(x: 0, y: 0, width: 300, height: 120))
                }
            }
        }
        #endif
        .sheet(isPresented: $presentsActivity) {
            if let rendered { ActivitySheet(items: [rendered]) }
        }
        .overlay(alignment: .top) {
            if let saveNotice {
                Label(saveNotice, systemImage: "checkmark.circle.fill")
                    .font(.system(size: 14, weight: .semibold, design: .rounded))
                    .foregroundStyle(DeskColor.nightText.color)
                    .padding(.horizontal, 16)
                    .frame(height: 40)
                    .background(.ultraThinMaterial, in: Capsule())
                    .padding(.top, 8)
                    .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
    }

    private func save() {
        guard let image = render() else { return }
        saver.save(image) { saved in
            withAnimation(.snappy) {
                saveNotice = saved ? "Saved to Photos" : "Allow Photos access in Settings to save"
            }
            Task {
                try? await Task.sleep(for: .seconds(2))
                withAnimation(.snappy) { saveNotice = nil }
            }
        }
    }

    private var backgroundPicker: some View {
        let hasPhoto = photo != nil
        return VStack(alignment: .leading, spacing: 10) {
            Text("BACKGROUND")
                .font(.system(size: 11, weight: .bold, design: .rounded))
                .tracking(1.1)
                .foregroundStyle(DeskColor.nightMuted.color)
            HStack(spacing: 12) {
                Button { photo = nil; photoItem = nil } label: {
                    Image("TradeShareCardBackground").resizable().scaledToFill()
                        .frame(width: 106, height: 68).clipped()
                        .clipShape(RoundedRectangle(cornerRadius: 16))
                        .overlay(RoundedRectangle(cornerRadius: 16)
                            .stroke(!hasPhoto ? DeskColor.action.color : Color.white.opacity(0.1), lineWidth: 2))
                }
                .buttonStyle(.plain)

                PhotosPicker(selection: $photoItem, matching: .images) {
                    SharePhotoTile(selected: hasPhoto)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @MainActor private func render() -> UIImage? {
        let renderer = ImageRenderer(content: card(photo).frame(width: Self.size.width, height: Self.size.height))
        renderer.scale = 1
        renderer.isOpaque = true
        return renderer.uiImage
    }
}

/// The card's background: Desk's own, or the person's photo darkened so the figures stay legible.
struct ShareCardBackground: View {
    let photo: UIImage?

    var body: some View {
        let size = CGSize(width: 900, height: 1125)
        if let photo {
            Image(uiImage: photo).resizable().scaledToFill()
                .frame(width: size.width, height: size.height)
                .clipped()
                .overlay { Color.black.opacity(0.58) }
                .overlay {
                    LinearGradient(colors: [.black.opacity(0.08), .black.opacity(0.84)],
                                   startPoint: .top, endPoint: .bottom)
                }
        } else {
            Image("TradeShareCardBackground").resizable().scaledToFill()
                .frame(width: size.width, height: size.height)
                .clipped()
        }
    }
}

private struct SharePhotoTile: View {
    let selected: Bool

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            RoundedRectangle(cornerRadius: 16)
                .fill(DeskColor.nightChip.color)
                .overlay {
                    VStack(spacing: 7) {
                        Image(systemName: selected ? "photo.fill" : "photo.on.rectangle.angled")
                        Text(selected ? "Photo selected" : "Your photo")
                            .font(.system(size: 11, weight: .bold, design: .rounded))
                    }
                    .foregroundStyle(selected ? DeskColor.nightText.color : DeskColor.nightMuted.color)
                }
                .overlay(RoundedRectangle(cornerRadius: 16)
                    .stroke(selected ? DeskColor.action.color : Color.white.opacity(0.1), lineWidth: 2))
            Image(systemName: "pencil")
                .font(.system(size: 11, weight: .bold))
                .frame(width: 28, height: 28)
                .foregroundStyle(DeskColor.night.color)
                .background(DeskColor.action.color, in: Circle())
                .padding(7)
        }
        .frame(width: 106, height: 68)
    }
}

@MainActor
private final class PhotoSaver: NSObject {
    private var completion: ((Bool) -> Void)?

    func save(_ image: UIImage, completion: @escaping (Bool) -> Void) {
        self.completion = completion
        UIImageWriteToSavedPhotosAlbum(image, self, #selector(finished(_:didFinishSavingWithError:contextInfo:)), nil)
    }

    @objc nonisolated private func finished(
        _ image: UIImage, didFinishSavingWithError error: Error?, contextInfo: UnsafeRawPointer
    ) {
        let saved = error == nil
        Task { @MainActor in self.completion?(saved) }
    }
}

private struct ActivitySheet: UIViewControllerRepresentable {
    let items: [Any]
    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: items, applicationActivities: nil)
    }
    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}

// MARK: - Your record

/// The person's own Perpl record as a card: what they've made on Desk, on-chain, with a code
/// that opens their public profile.
struct RecordShareSheet: View {
    let address: String
    let tag: String?

    @State private var history: TraderHistory?
    @State private var loaded = false

    var body: some View {
        Group {
            if let stats = history?.stats, stats.trades > 0 {
                ShareCardSheet(title: "Share your record") { photo in
                    RecordShareCard(stats: stats, address: address, tag: tag, photo: photo)
                }
            } else {
                NavigationStack {
                    ZStack {
                        DeskColor.night.color.ignoresSafeArea()
                        if loaded {
                            ContentUnavailableView(
                                "No closed trades yet",
                                systemImage: "chart.line.uptrend.xyaxis",
                                description: Text("Your record fills in from your closed trades on Perpl. Close a trade and it shows here within a few minutes."))
                        } else {
                            ProgressView().tint(.white)
                        }
                    }
                    .navigationTitle("Share your record")
                    .navigationBarTitleDisplayMode(.inline)
                }
                .presentationDetents([.medium, .large])
            }
        }
        .preferredColorScheme(.dark)
        .task {
            var source = address
            #if DEBUG
            let arguments = ProcessInfo.processInfo.arguments
            if let index = arguments.firstIndex(of: "-record-address"), arguments.indices.contains(index + 1) {
                source = arguments[index + 1]
            }
            #endif
            history = await Self.load(source)
            loaded = true
        }
    }

    static func load(_ address: String) async -> TraderHistory? {
        var components = URLComponents(string: "https://web-lovat-nine-49.vercel.app/api/traders")!
        components.queryItems = [URLQueryItem(name: "view", value: "history"), URLQueryItem(name: "address", value: address)]
        guard let url = components.url,
              let (data, _) = try? await URLSession.shared.data(from: url) else { return nil }
        return try? JSONDecoder().decode(TraderHistory.self, from: data)
    }
}

struct RecordShareCard: View {
    let stats: TraderHistory.Stats
    let address: String
    let tag: String?
    let photo: UIImage?

    private var profit: Bool { stats.realised >= 0 }
    private var tint: Color { profit ? DeskColor.rise.color : DeskColor.fall.color }
    private var link: String { tag.map { "https://trydesk.trade/@\($0)" } ?? "https://trydesk.trade/app/wallet/\(address)" }
    private var who: String { tag.map { "@\($0)" } ?? "\(address.prefix(6))…\(address.suffix(4))" }

    private var realised: String {
        let amount = abs(stats.realised).formatted(.number.precision(.fractionLength(2)).grouping(.automatic))
        return (profit ? "+$" : "−$") + amount
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 18) {
                DeskBrandMark(size: 68)
                Text("DESK")
                    .font(.system(size: 34, weight: .black, design: .rounded))
                    .tracking(7)
                Spacer()
                Text(Date.now.formatted(date: .abbreviated, time: .omitted))
                    .font(.system(size: 20, weight: .semibold, design: .rounded))
                    .foregroundStyle(Color.white.opacity(0.58))
            }

            Spacer().frame(height: 84)

            Text(who)
                .font(.system(size: 40, weight: .black, design: .rounded))
                .lineLimit(1).minimumScaleFactor(0.6)
            Text(sinceLine)
                .font(.system(size: 20, weight: .bold, design: .rounded))
                .tracking(1)
                .foregroundStyle(Color.white.opacity(0.5))
                .padding(.top, 8)

            Spacer().frame(height: 46)

            Text(realised)
                .font(.system(size: 92, weight: .black, design: .rounded).monospacedDigit())
                .foregroundStyle(tint).minimumScaleFactor(0.5).lineLimit(1)
            Text("realized on perpetuals")
                .font(.system(size: 30, weight: .bold, design: .rounded))
                .foregroundStyle(tint.opacity(0.92))
                .padding(.top, 4)

            Spacer()

            HStack(alignment: .top, spacing: 46) {
                fact("WIN RATE", stats.winRate.map { "\(Int(($0 * 100).rounded()))%" } ?? "—")
                fact("TRADES", stats.trades.formatted())
                if let best = stats.bestMarket {
                    fact("BEST MARKET", best.symbol)
                } else {
                    fact("PROFIT FACTOR", stats.profitFactor.map { String(format: "%.2f", $0) } ?? "—")
                }
            }

            Rectangle().fill(DeskColor.action.color.opacity(0.6)).frame(height: 1)
                .padding(.top, 40)

            HStack {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Copy my trades on Desk.")
                        .font(.system(size: 25, weight: .bold, design: .rounded))
                    Text("Every trade on-chain · Perpl on Monad")
                        .font(.system(size: 18, weight: .semibold, design: .rounded))
                        .foregroundStyle(Color.white.opacity(0.56))
                }
                Spacer()
                AddressQR(address: link, size: 80, label: "Code to open \(who) on Desk")
            }
            .padding(.top, 34)
        }
        .padding(58)
        .foregroundStyle(.white)
        .frame(width: 900, height: 1125)
        .background { ShareCardBackground(photo: photo) }
        .clipped()
    }

    private var sinceLine: String {
        guard let since = stats.since else { return "ALL TIME ON PERPL" }
        return "ON PERPL SINCE " + Date(timeIntervalSince1970: since).formatted(.dateTime.month(.abbreviated).year()).uppercased()
    }

    private func fact(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(label).font(.system(size: 16, weight: .bold, design: .rounded))
                .tracking(1).foregroundStyle(Color.white.opacity(0.5))
            Text(value).font(.system(size: 30, weight: .bold, design: .rounded).monospacedDigit())
                .lineLimit(1).minimumScaleFactor(0.7)
        }
    }
}
