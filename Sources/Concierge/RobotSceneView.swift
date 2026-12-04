#if canImport(UIKit) && canImport(WebKit)
import SwiftUI
import WebKit

/// Drives the 3D lobby scene. Keep one per guest session (`@StateObject`) and call it on app events.
/// Calls made before the page has loaded are queued and sent once it reports `ready`.
@MainActor
final class RobotSceneController: NSObject, ObservableObject, WKScriptMessageHandler {
    @Published fileprivate(set) var ready = false
    fileprivate weak var webView: WKWebView?
    private var pending: [String] = []

    /// Events from the scene, e.g. `["type": "arrived", "place": "gym"]`.
    /// Types: ready, departed, arrived, sayDone, demoStep, demoDone, error.
    var onEvent: (([String: Any]) -> Void)?

    /// Places: dock, reception, entrance, lounge, lifts, breakfast, gym, room214.
    func goTo(_ place: String) { call("goTo", place) }
    /// idle, listen, speak, think, happy, sorry, sleep, scan (or a `BellBotAvatar.Mood` raw value).
    func face(_ mode: String) { call("face", mode) }
    func say(_ text: String, seconds: Double? = nil) { call("say", text, seconds ?? NSNull()) }
    func listen(_ on: Bool) { call("listen", on) }
    func tilt(_ degrees: Double?) { call("tilt", degrees ?? NSNull()) }
    func lookAtGuest() { call("lookAtGuest") }
    /// nightKey, wayfinding ("gym" or "breakfast"), fallback.
    func runDemo(_ name: String, _ argument: String? = nil) { call("runDemo", name, argument ?? NSNull()) }
    func stopDemo() { call("stopDemo") }
    func focusTablet() { call("focusTablet") }
    func leaveTablet() { call("leaveTablet") }
    func pause() { call("pause") }
    func resume() { call("resume") }

    /// Same states as the existing avatar.
    func show(_ mood: BellBotAvatar.Mood) {
        listen(mood == .listening)
        face(mood.rawValue)
    }

    private func call(_ function: String, _ arguments: Any...) {
        guard let data = try? JSONSerialization.data(withJSONObject: arguments),
              let json = String(data: data, encoding: .utf8) else { return }
        let script = "window.bellbot && window.bellbot.\(function)(...\(json)); void 0"
        if ready, let webView {
            webView.evaluateJavaScript(script, completionHandler: nil)
        } else {
            pending.append(script)
        }
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, message.webView === webView, let body = message.body as? [String: Any] else { return }
        if body["type"] as? String == "ready" {
            ready = true
            let queued = pending
            pending.removeAll()
            for script in queued { webView?.evaluateJavaScript(script, completionHandler: nil) }
        }
        onEvent?(body)
    }
}

/// The robot in the hotel lobby: the bundled `robot-sim` web folder in a web view.
struct RobotSceneView: UIViewRepresentable {
    @ObservedObject var controller: RobotSceneController
    var checkInHost = false

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let content = configuration.userContentController
        content.add(controller, name: "bellbot")
        content.addUserScript(WKUserScript(source: "window.bellbotEmbed = true; window.bellbotCheckInHost = " + (checkInHost ? "true;" : "false;"),
                                           injectionTime: .atDocumentStart, forMainFrameOnly: true))
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.isOpaque = false
        view.backgroundColor = .clear
        view.scrollView.isScrollEnabled = false
        view.scrollView.contentInsetAdjustmentBehavior = .never
        view.accessibilityLabel = "BellBot in the hotel lobby"
        controller.webView = view
        controller.ready = false
        if let index = Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "robot-sim") {
            view.loadFileURL(index, allowingReadAccessTo: index.deletingLastPathComponent())
        }
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {}

    static func dismantleUIView(_ view: WKWebView, coordinator: ()) {
        view.configuration.userContentController.removeScriptMessageHandler(forName: "bellbot")
    }
}
#endif
