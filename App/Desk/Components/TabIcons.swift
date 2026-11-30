import SwiftUI
import UIKit

/// Desk's own tab glyphs (drawn by tools/tab-icons.py): outline at rest, solid when selected.
enum TabGlyph: String {
    case home = "TabHome"
    case markets = "TabMarkets"
    case signals = "TabSignals"
    case search = "TabSearch"
    case person = "TabPerson"

    func name(selected: Bool) -> String { selected ? rawValue + "Fill" : rawValue }
}

/// The Profile tab wears the wallet's own face, the same one shown on its posts and profile.
@MainActor
enum ProfileTabFace {
    private static var cache: [String: UIImage] = [:]

    static func image(address: String, photo: UIImage?, selected: Bool) -> UIImage? {
        guard !address.isEmpty else { return nil }
        let key = "\(address)#\(photo == nil ? "persona" : "photo")#\(selected)"
        if let cached = cache[key] { return cached }
        let renderer = ImageRenderer(content: Face(address: address, photo: photo, selected: selected))
        renderer.scale = 3
        guard let image = renderer.uiImage?.withRenderingMode(.alwaysOriginal) else { return nil }
        cache[key] = image
        return image
    }

    private struct Face: View {
        let address: String
        let photo: UIImage?
        let selected: Bool

        var body: some View {
            let size: CGFloat = selected ? 22 : 26
            ZStack {
                if let photo {
                    Image(uiImage: photo).resizable().scaledToFill()
                } else {
                    let (first, second) = Persona.hues(address)
                    LinearGradient(colors: [Color(hue: first, saturation: 0.55, brightness: 0.62),
                                            Color(hue: second, saturation: 0.6, brightness: 0.38)],
                                   startPoint: .topLeading, endPoint: .bottomTrailing)
                    Text(Persona.emoji(address)).font(.system(size: size * 0.56))
                }
            }
            .frame(width: size, height: size)
            .clipShape(Circle())
            .frame(width: 30, height: 30)
            .overlay { if selected { Circle().strokeBorder(.white, lineWidth: 2) } }
        }
    }
}
