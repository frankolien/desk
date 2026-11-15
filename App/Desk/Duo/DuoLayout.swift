import SwiftUI

/// iPhone Duo: two pages either side of a fold. Open flat, a screen gets a page each side;
/// half-folded and set down ("Seated"), the fold runs across and the top page faces the person
/// while the bottom lies flat, which suits a chart above and controls below. Closed, or on any
/// other iPhone, there is one page and the compact layout is used.
///
/// The fold comes from iOS 27.1's reserved regions (`.division`) and the hinge from
/// `onHingeChange`; both are read where available and ignored elsewhere.
enum DuoPosture: Equatable {
    case single
    case open
    case seated
}

private struct DuoPostureKey: EnvironmentKey {
    static let defaultValue: DuoPosture = .single
}

extension EnvironmentValues {
    var duoPosture: DuoPosture {
        get { self[DuoPostureKey.self] }
        set { self[DuoPostureKey.self] = newValue }
    }
}

/// How a container divides around the fold.
enum DuoSplit: Equatable {
    case none
    /// Pages side by side: the first page's width, the fold's width, the second page's width.
    case sideBySide(first: CGFloat, fold: CGFloat, second: CGFloat)
    /// Pages one above the other: the top page's height, the fold's height, the bottom's.
    case stacked(top: CGFloat, fold: CGFloat, bottom: CGFloat)

    static func of(_ proxy: GeometryProxy, posture: DuoPosture) -> DuoSplit {
        let size = proxy.size
        #if DEBUG
        if DuoDebug.forcedSeated { return .stacked(top: size.height / 2 - 6, fold: 12, bottom: size.height / 2 - 6) }
        if DuoDebug.forcedOpen, size.width > size.height { return .sideBySide(first: size.width / 2 - 8, fold: 16, second: size.width / 2 - 8) }
        #endif
        if #available(iOS 27.1, *) {
            // Flat open, the fold is reported but inactive (content may cross it); pages still
            // keep clear of the crease. Bent, it's active.
            let folds = proxy.reservedRegions(kind: .division, options: .includeInactive)
            let chosen = folds.first(where: \.isActive) ?? (posture != .single || size.width >= 700 ? folds.first : nil)
            if let fold = chosen?.frame, !fold.isEmpty {
                if fold.height >= fold.width {
                    let first = max(0, fold.minX)
                    return .sideBySide(first: first, fold: fold.width, second: max(0, size.width - fold.maxX))
                }
                let top = max(0, fold.minY)
                return .stacked(top: top, fold: fold.height, bottom: max(0, size.height - fold.maxY))
            }
        }
        // A screen this wide is the open inner display even when no fold is reported.
        if posture != .single || size.width >= 900, size.width > size.height * 1.1 {
            return .sideBySide(first: size.width / 2, fold: 0, second: size.width / 2)
        }
        return .none
    }
}

/// Two pages around the fold, or the compact layout when there's only one page.
struct DuoPages<First: View, Second: View, Compact: View>: View {
    @ViewBuilder var first: () -> First
    @ViewBuilder var second: () -> Second
    @ViewBuilder var compact: () -> Compact

    @Environment(\.duoPosture) private var posture

    var body: some View {
        GeometryReader { proxy in
            switch DuoSplit.of(proxy, posture: posture) {
            case .none:
                compact()
            case let .sideBySide(firstWidth, fold, secondWidth):
                HStack(spacing: fold) {
                    first().frame(width: firstWidth)
                    second().frame(width: secondWidth)
                }
                .environment(\.duoPage, .side)
            case let .stacked(top, fold, bottom):
                VStack(spacing: fold) {
                    first().frame(height: top)
                    second().frame(height: bottom)
                }
                .environment(\.duoPage, .stacked)
            }
        }
    }
}

/// Which arrangement a page is drawn in, so it can size itself for it.
enum DuoPage { case single, side, stacked }

private struct DuoPageKey: EnvironmentKey { static let defaultValue: DuoPage = .single }

extension EnvironmentValues {
    var duoPage: DuoPage {
        get { self[DuoPageKey.self] }
        set { self[DuoPageKey.self] = newValue }
    }
}

/// Reads the hinge once at the root and publishes the posture to every screen.
struct DuoPostureReader: ViewModifier {
    @State private var posture: DuoPosture = .single

    func body(content: Content) -> some View {
        Group {
            if #available(iOS 27.1, *) {
                content.onHingeChange { _, new in
                    posture = Self.posture(new.hinge)
                    #if DEBUG
                    if DuoDebug.probe { print("duo hinge \(String(describing: new.hinge?.status)) angle \(new.hinge?.angle.degrees ?? -1)") }
                    #endif
                }
            } else {
                content
            }
        }
        .environment(\.duoPosture, effective)
    }

    private var effective: DuoPosture {
        #if DEBUG
        if DuoDebug.forcedSeated { return .seated }
        if DuoDebug.forcedOpen { return .open }
        #endif
        return posture
    }

    @available(iOS 27.1, *)
    private static func posture(_ hinge: DeviceHinge?) -> DuoPosture {
        guard let hinge else { return .single }
        switch hinge.status {
        case .fullyOpen: return .open
        case .partiallyOpen: return .seated
        default: return .single
        }
    }
}

extension View {
    func duoPosture() -> some View { modifier(DuoPostureReader()) }
}

#if DEBUG
enum DuoDebug {
    static var probe: Bool { ProcessInfo.processInfo.arguments.contains("-duo-probe") }
    static var forcedSeated: Bool { posture == "seated" }
    static var forcedOpen: Bool { posture == "open" }
    private static var posture: String? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "-duo-posture"), index + 1 < arguments.count else { return nil }
        return arguments[index + 1]
    }
}

/// Logs the container size and every fold the system reports, for finding the fold in the
/// simulator.
struct DuoProbe: View {
    var body: some View {
        GeometryReader { proxy in
            Color.clear.task {
                guard DuoDebug.probe else { return }
                try? await Task.sleep(for: .seconds(3))
                print("duo size \(proxy.size)")
                if #available(iOS 27.1, *) {
                    for region in proxy.reservedRegions(kind: .division, options: .includeInactive) {
                        print("duo division \(region.frame) active \(region.isActive) margins \(region.margins)")
                    }
                    for region in proxy.reservedRegions(kind: .occlusion, options: .includeInactive) {
                        print("duo occlusion \(region.frame) active \(region.isActive)")
                    }
                }
            }
        }
    }
}
#endif
