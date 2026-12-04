#if canImport(UIKit) && canImport(WebKit)
import SwiftUI
import UIKit
@preconcurrency import WebKit

/// Root of the web UI: the bundled page in a web view, with the native face-scan preview laid over it.
struct HybridRootView: View {
    @StateObject private var bridge: HybridBridge
    @Environment(\.scenePhase) private var phase

    init(engine: ApertusEngine) {
        _bridge = StateObject(wrappedValue: HybridBridge(engine: engine))
    }

    var body: some View {
        ZStack(alignment: .topLeading) {
            HybridWebView(bridge: bridge)
            // Native layers cannot render inside the page: the ARKit preview sits on top, at the rect the page reports.
            if let rect = bridge.debugPreviewRect, bridge.debugPreviewLive {
                ScanPreview(feed: bridge.debugFeed, showsDetectionBoxes: true)
                    .frame(width: rect.width, height: rect.height)
                    .clipShape(RoundedRectangle(cornerRadius: rect.radius))
                    .offset(x: rect.x, y: rect.y)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
            if let rect = bridge.previewRect {
                ScanPreview(feed: bridge.scanner.feed)
                    .frame(width: rect.width, height: rect.height)
                    .clipShape(RoundedRectangle(cornerRadius: rect.radius))
                    .offset(x: rect.x, y: rect.y)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
        }
        .ignoresSafeArea()
        .statusBarHidden(true)
        .onChange(of: phase) { _, next in bridge.scenePhaseChanged(next) }
        .onDisappear { bridge.shutdown() }
        .sheet(item: $bridge.routeDestination) { stop in
            GoogleWalkingRouteSheet(stop: stop)
                .environment(\.localGuestServicesOnly, bridge.localOnly)
        }
        .sheet(item: $bridge.panel) { panel in
            switch panel {
            case .operatorSetup:
                ModelSelectionSetup(engine: bridge.engine) { bridge.panel = nil }
            case .modelTest:
                LocalModelTestView(selection: bridge.selection, engine: bridge.engine)
                    .environment(\.localGuestServicesOnly, bridge.localOnly)
            case .voiceModels:
                NavigationStack {
                    VoiceBenchView()
                        .toolbar { Button("Done") { bridge.panel = nil } }
                }
            }
        }
        .alert("BellBot", isPresented: Binding(get: { bridge.alert != nil }, set: { if !$0 { bridge.alert = nil } })) {
            Button("Close") { bridge.alert = nil }
        } message: { Text(bridge.alert ?? "") }
    }
}

struct HybridPreviewRect: Equatable {
    let x: CGFloat, y: CGFloat, width: CGFloat, height: CGFloat, radius: CGFloat
}

private struct HybridWebView: UIViewRepresentable {
    let bridge: HybridBridge

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let content = configuration.userContentController
        content.addScriptMessageHandler(bridge, contentWorld: .page, name: "bellbotNative")
        content.add(bridge.lobby, name: "bellbot")
        // The lobby scene runs in a frame of the page; give it the same embed flags RobotSceneView sets.
        let embed = "if (window !== window.top && /\\/robot-sim\\/index\\.html$/.test(location.pathname)) { window.bellbotEmbed = true; window.bellbotCheckInHost = true; }"
        content.addUserScript(WKUserScript(source: embed, injectionTime: .atDocumentStart, forMainFrameOnly: false))
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = bridge
        view.isOpaque = false
        view.backgroundColor = .black
        view.scrollView.isScrollEnabled = false
        view.scrollView.contentInsetAdjustmentBehavior = .never
        #if DEBUG
        if #available(iOS 16.4, *) { view.isInspectable = true }
        #endif
        bridge.attach(view)
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {}

    static func dismantleUIView(_ view: WKWebView, coordinator: ()) {
        view.configuration.userContentController.removeAllScriptMessageHandlers()
    }
}
#endif
