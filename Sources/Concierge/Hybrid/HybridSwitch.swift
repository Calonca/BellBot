#if canImport(UIKit) && canImport(WebKit)
import SwiftUI

/// Operator preferences and launch arguments take priority over the build's initial UI.
final class HybridUISetting: ObservableObject {
    static let shared = HybridUISetting()
    static let key = "BellBotWebUI"
    @Published private(set) var enabled: Bool

    private init() {
        let defaultUI = Bundle.main.object(forInfoDictionaryKey: "BellBotWebUIDefault") as? String
        UserDefaults.standard.register(defaults: [Self.key: defaultUI == "YES"])
        enabled = UserDefaults.standard.bool(forKey: Self.key)
    }

    func set(_ on: Bool) {
        UserDefaults.standard.set(on, forKey: Self.key)
        enabled = on
    }
}

/// The bundled web UI files. The page also reads `../robot-sim/` and `../render_lobby.png`.
enum HybridBundle {
    static var root: URL? { Bundle.main.resourceURL?.resolvingSymlinksInPath() }
    static var index: URL? { Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "web-app") }
    static var robotScene: URL? { Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "robot-sim") }

    static func isBundled(_ url: URL?) -> Bool {
        guard let url, url.isFileURL, let root else { return false }
        return url.resolvingSymlinksInPath().path.hasPrefix(root.path + "/")
    }

    static func same(_ a: URL?, _ b: URL?) -> Bool {
        guard let a, let b, a.isFileURL, b.isFileURL else { return false }
        return a.resolvingSymlinksInPath().path == b.resolvingSymlinksInPath().path
    }
}

struct HybridWebUISwitch: ViewModifier {
    let engine: ApertusEngine
    @ObservedObject private var setting = HybridUISetting.shared

    @ViewBuilder
    func body(content: Content) -> some View {
        if setting.enabled, HybridBundle.index != nil {
            HybridRootView(engine: engine)
        } else {
            content
        }
    }
}

extension View {
    /// Shows the bundled web UI instead of this view when the operator enabled it.
    func hybridWebUI(engine: ApertusEngine) -> some View { modifier(HybridWebUISwitch(engine: engine)) }
}
#endif
