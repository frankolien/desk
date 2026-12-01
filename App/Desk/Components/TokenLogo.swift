import DeskMoney
import DeskUI
import SwiftUI
import UIKit

private struct TokenPaletteSample: Sendable {
    let red: Double
    let green: Double
    let blue: Double
}

private actor TokenPaletteCache {
    static let shared = TokenPaletteCache()
    private var values: [String: TokenPaletteSample] = [:]

    func value(for key: String) -> TokenPaletteSample? { values[key] }
    func insert(_ value: TokenPaletteSample, for key: String) { values[key] = value }
}

struct TokenLogo: View {
    enum Asset { case bitcoin, ausd }
    let asset: Asset
    var size: CGFloat = 38

    private var url: URL? {
        switch asset {
        case .bitcoin:
            URL(string: "https://assets.coingecko.com/coins/images/1/large/bitcoin.png")
        case .ausd:
            URL(string: "https://coin-images.coingecko.com/coins/images/39284/large/AUSD_1024px.png")
        }
    }

    var body: some View {
        Group {
            if asset == .ausd {
                // The one balance is shown as dollars, without the issuer's mark.
                Image(systemName: "dollarsign.circle.fill")
                    .resizable().scaledToFit()
                    .symbolRenderingMode(.palette)
                    .foregroundStyle(.white, DeskColor.rise.color)
            } else {
                RemoteImage(url: url) {
                    Image(systemName: "bitcoinsign.circle.fill")
                        .resizable().scaledToFit().foregroundStyle(.orange)
                }
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

enum TokenArtwork {
    /// Matched on the registrable suffix, so a subdomain of a known CDN passes and a host that merely
    /// ends in the same letters does not.
    private static let hosts = ["coingecko.com", "oklink.com", "okx.com", "coinall.ltd", "nadapp.net", "raw.githubusercontent.com", "mobula.io", "jup.ag", "backed.fi"]

    static func url(_ text: String?) -> URL? {
        guard let text, let url = URL(string: text), url.scheme?.lowercased() == "https",
              let host = url.host()?.lowercased() else { return nil }
        let allowed = hosts.contains { host == $0 || host.hasSuffix(".\($0)") }
        return allowed ? url : nil
    }
}

struct TokenSymbolBadge: View {
    let symbol: String
    let seed: String
    let size: CGFloat

    var body: some View {
        let hue = AddressAvatar.seed(for: seed).primary / 360
        Text(String(symbol.prefix(2)).uppercased())
            .font(.system(size: size * 0.35, weight: .heavy, design: .rounded))
            .foregroundStyle(.white)
            .lineLimit(1)
            .minimumScaleFactor(0.6)
            .frame(width: size, height: size)
            .background(Color(hue: hue, saturation: 0.55, brightness: 0.50), in: Circle())
            .accessibilityLabel("\(symbol) logo unavailable")
    }
}

struct MarketTokenLogo: View {
    let symbol: String
    var size: CGFloat = 38
    var remoteURL: URL? = nil
    /// Marks a Perpl market, the way an exchange badge sits on a coin.
    var venue = false
    /// Marks a Jupiter Perps market on Solana instead.
    var jupiter = false

    static func artworkURL(for symbol: String) -> URL? {
        let address = switch symbol.uppercased() {
        case "BTC": "https://assets.coingecko.com/coins/images/1/large/bitcoin.png"
        case "ETH": "https://assets.coingecko.com/coins/images/279/large/ethereum.png"
        case "SOL": "https://assets.coingecko.com/coins/images/4128/large/solana.png"
        case "MON": "https://coin-images.coingecko.com/coins/images/38909/large/monad.png"
        case "ZEC": "https://assets.coingecko.com/coins/images/486/large/circle-zcash-color.png"
        case "VVV": "https://coin-images.coingecko.com/coins/images/54023/large/VVV_Token_Transparent.png"
        case "NEAR": "https://coin-images.coingecko.com/coins/images/10365/large/near.jpg"
        case "JUP": "https://assets.coingecko.com/coins/images/34188/large/jup.png"
        default: ""
        }
        return URL(string: address)
    }

    private var url: URL? { remoteURL ?? Self.artworkURL(for: symbol) }

    var body: some View {
        Group {
            if remoteURL == nil, UIImage(named: symbol.uppercased()) != nil {
                Image(symbol.uppercased()).resizable().scaledToFit()
            } else {
                RemoteImage(url: url) {
                    TokenSymbolBadge(symbol: symbol, seed: symbol, size: size)
                }
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
        .overlay(alignment: .bottomTrailing) {
            if venue, size >= 26 { PerplBadge(size: max(12, size * 0.38)).offset(x: size * 0.06, y: size * 0.06) }
            if jupiter, size >= 26 { JupiterBadge(size: max(12, size * 0.38)).offset(x: size * 0.06, y: size * 0.06) }
        }
        .accessibilityLabel(venue ? "\(symbol) on Perpl" : jupiter ? "\(symbol) on Jupiter" : symbol)
    }
}

/// Jupiter's mark on a dark ring, for markets traded on Solana.
struct JupiterBadge: View {
    let size: CGFloat

    var body: some View {
        RemoteImage(url: MarketTokenLogo.artworkURL(for: "JUP")) { Color(red: 0.086, green: 0.078, blue: 0.094) }
            .frame(width: size, height: size)
            .clipShape(Circle())
            .overlay(Circle().stroke(Color.black, lineWidth: max(1, size * 0.1)))
            .accessibilityHidden(true)
    }
}

/// Perpl's mark, three bars, in violet on a dark disc.
struct PerplBadge: View {
    let size: CGFloat

    var body: some View {
        Canvas { context, canvas in
            let unit = canvas.width / 32
            let bars = [CGRect(x: 4, y: 0, width: 5.71, height: 31),
                        CGRect(x: 15.79, y: 15.44, width: 5.71, height: 15.56),
                        CGRect(x: 21.51, y: 0, width: 5.71, height: 15.44)]
            for bar in bars {
                let scaled = CGRect(x: bar.minX * unit, y: bar.minY * unit, width: bar.width * unit, height: bar.height * unit)
                context.fill(Path(scaled), with: .color(Color(red: 0.545, green: 0.361, blue: 0.965)))
            }
        }
        .frame(width: size * 0.5, height: size * 0.5)
        .frame(width: size, height: size)
        .background(Color(red: 0.086, green: 0.078, blue: 0.094), in: Circle())
        .overlay(Circle().stroke(Color.black, lineWidth: max(1, size * 0.1)))
        .accessibilityHidden(true)
    }
}

struct TokenAdaptiveCardBackground: View {
    let symbol: String
    var cornerRadius: CGFloat = 20
    var artworkURL: URL? = nil
    @State private var tint = Color.white.opacity(0.16)

    var body: some View {
        RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
            .fill(
                LinearGradient(
                    colors: [tint.opacity(0.30), tint.opacity(0.09), Color(.secondarySystemBackground).opacity(0.72)],
                    startPoint: .leading,
                    endPoint: .trailing
                )
            )
            .overlay {
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .stroke(tint.opacity(0.34), lineWidth: 0.75)
            }
            .task(id: artworkURL?.absoluteString ?? symbol) { await loadTint() }
    }

    @MainActor
    private func loadTint() async {
        let key = symbol.uppercased()
        let cacheKey = artworkURL?.absoluteString ?? "asset:\(key)"
        if let cached = await TokenPaletteCache.shared.value(for: cacheKey) {
            tint = Self.color(cached)
            return
        }
        let data: Data?
        if let artworkURL,
           let (downloaded, _) = try? await URLSession.shared.data(from: artworkURL) {
            data = downloaded
        } else if ["MON", "LIT", "PUMP"].contains(key) {
            data = await Task.detached(priority: .utility) { UIImage(named: key)?.pngData() }.value
        } else if let url = MarketTokenLogo.artworkURL(for: key),
                  let (downloaded, _) = try? await URLSession.shared.data(from: url) {
            data = downloaded
        } else {
            data = nil
        }
        guard let data else { return }
        let sampled = await Task.detached(priority: .utility) {
            Self.averageColor(in: data)
        }.value
        guard !Task.isCancelled, let sampled else { return }
        await TokenPaletteCache.shared.insert(sampled, for: cacheKey)
        tint = Self.color(sampled)
    }

    nonisolated private static func averageColor(in data: Data) -> TokenPaletteSample? {
        guard let image = UIImage(data: data) else { return nil }
        guard let cgImage = image.cgImage else { return nil }
        var pixel = [UInt8](repeating: 0, count: 4)
        guard let context = CGContext(
            data: &pixel,
            width: 1,
            height: 1,
            bitsPerComponent: 8,
            bytesPerRow: 4,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return nil }
        context.draw(cgImage, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        let original = UIColor(red: CGFloat(pixel[0]) / 255, green: CGFloat(pixel[1]) / 255,
                               blue: CGFloat(pixel[2]) / 255, alpha: 1)
        let vivid = vivid(original)
        var red: CGFloat = 0, green: CGFloat = 0, blue: CGFloat = 0, alpha: CGFloat = 0
        guard vivid.getRed(&red, green: &green, blue: &blue, alpha: &alpha) else { return nil }
        return TokenPaletteSample(red: Double(red), green: Double(green), blue: Double(blue))
    }

    nonisolated private static func vivid(_ color: UIColor) -> UIColor {
        var hue: CGFloat = 0
        var saturation: CGFloat = 0
        var brightness: CGFloat = 0
        var alpha: CGFloat = 0
        guard color.getHue(&hue, saturation: &saturation, brightness: &brightness, alpha: &alpha) else {
            return color
        }
        return UIColor(hue: hue, saturation: min(max(saturation * 1.45, 0.34), 0.90),
                       brightness: min(max(brightness, 0.40), 0.76), alpha: 1)
    }

    private static func color(_ sample: TokenPaletteSample) -> Color {
        Color(red: sample.red, green: sample.green, blue: sample.blue)
    }
}

private extension View {
    @ViewBuilder
    func perpGlass<S: Shape>(in shape: S) -> some View {
        if #available(iOS 26.0, *) { glassEffect(.regular, in: shape) }
        else { background(.ultraThinMaterial, in: shape) }
    }
}

/// A chain's mark: the app's own artwork for the chains it ships, else the chain's logo from
/// CoinGecko, else its first letter.
struct ChainBadge: View {
    let chainIndex: String
    var size: CGFloat = 16

    private static let artwork: [String: String] = ["501": "SOL", "1": "ETH", "143": "MON"]
    private static let remote: [String: String] = [
        "56": "https://assets.coingecko.com/coins/images/825/large/bnb-icon2_2x.png",
        "8453": "https://assets.coingecko.com/asset_platforms/images/131/large/base-network.png",
        "42161": "https://assets.coingecko.com/coins/images/16547/large/arb.jpg",
        "137": "https://assets.coingecko.com/coins/images/4713/large/polygon.png",
        "196": "https://assets.coingecko.com/coins/images/4463/large/WeChat_Image_20220118095654.png",
    ]

    var body: some View {
        Group {
            if let name = Self.artwork[chainIndex] {
                Image(name).resizable().scaledToFill()
            } else if let url = Self.remote[chainIndex].flatMap(URL.init(string:)) {
                RemoteImage(url: url, fill: true) { letter }
            } else {
                letter
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
        .padding(1.5)
        .background(Circle().fill(Color.black))
        .accessibilityLabel(ChainTable.name(chainIndex))
    }

    private var letter: some View {
        Text(String(ChainTable.name(chainIndex).prefix(1)))
            .font(.system(size: size * 0.6, weight: .heavy, design: .rounded))
            .foregroundStyle(.white)
            .frame(width: size, height: size)
            .background(Color.white.opacity(0.25))
    }
}

/// A token's picture as a rounded square, the way launchpads show coins, with the chain it is
/// on in the corner.
struct TokenTile: View {
    let symbol: String
    let artwork: URL?
    let chainIndex: String
    var size: CGFloat = 44

    var body: some View {
        Group {
            if let artwork {
                RemoteImage(url: artwork, fill: true) { MarketTokenLogo(symbol: symbol, size: size) }
            } else {
                MarketTokenLogo(symbol: symbol, size: size)
            }
        }
        .frame(width: size, height: size)
        .background(Color.white.opacity(0.06))
        .clipShape(RoundedRectangle(cornerRadius: size * 0.24, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: size * 0.24, style: .continuous).stroke(Color.white.opacity(0.08), lineWidth: 0.5))
        .overlay(alignment: .bottomTrailing) {
            ChainBadge(chainIndex: chainIndex, size: size * 0.36)
                .offset(x: size * 0.1, y: size * 0.1)
        }
        .padding(.trailing, size * 0.08)
    }
}
