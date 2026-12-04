import SwiftUI

struct GuestFaceVisibleKey: PreferenceKey {
    static let defaultValue = false

    static func reduce(value: inout Bool, nextValue: () -> Bool) {
        value = value || nextValue()
    }
}

/// The Three.js tablet opens the actual guest session inside a native panel.
struct LobbyGuestExperience<Content: View>: View {
    @ViewBuilder var content: (Bool, @escaping () -> Void) -> Content
    @StateObject private var scene = RobotSceneController()
    @State private var opensSampleChat = false
    @State private var guestFaceVisible = false
    @State private var expanded = false
    @State private var tabletOpen = ProcessInfo.processInfo.environment["CONCIERGE_FLOW_CHECK"] != nil
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var phase
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        GeometryReader { geometry in
            // Match the physical display projected by the Three.js camera, in viewport points.
            let width = min(geometry.size.width * 0.9, geometry.size.height * 1.35, 770)
            let roomy = expanded || typeSize.isAccessibilitySize || reduceMotion || !scene.ready || geometry.size.height < 500
            ZStack {
                Image("render_lobby")
                    .resizable().scaledToFill()
                    .frame(width: geometry.size.width, height: geometry.size.height)
                    .clipped().accessibilityHidden(true)
                if !reduceMotion {
                    RobotSceneView(controller: scene, checkInHost: true)
                        .opacity(scene.ready ? 1 : 0)
                        .accessibilityHidden(true)
                }
                if tabletOpen {
                    Color.black.opacity(roomy ? 0.4 : 0.08).ignoresSafeArea()
                    VStack(spacing: 0) {
                        if !guestFaceVisible {
                            HStack {
                                Label("Guest tablet", systemImage: "ipad")
                                    .font(.headline)
                                Spacer()
                                if !typeSize.isAccessibilitySize && !reduceMotion && scene.ready {
                                    Button { expanded.toggle() } label: {
                                        Image(systemName: expanded ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right")
                                            .frame(minWidth: 44, minHeight: 44)
                                    }
                                    .accessibilityLabel(expanded ? "Fit tablet to robot" : "Expand tablet")
                                }
                                Button(action: closeTablet) {
                                    Label("Return to lobby", systemImage: "arrow.uturn.backward")
                                        .frame(minHeight: 44)
                                }
                                .accessibilityIdentifier("returnToLobby")
                            }
                            .padding(.horizontal, 16)
                            .foregroundStyle(.white)
                            .background(Color(white: 0.1))
                        }
                        content(opensSampleChat, closeTablet)
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                            .background(Color(uiColor: .systemBackground))
                    }
                    .clipShape(RoundedRectangle(cornerRadius: guestFaceVisible ? 0 : (roomy ? 14 : 4)))
                    .frame(width: guestFaceVisible ? geometry.size.width : (roomy ? geometry.size.width - 12 : width),
                           height: guestFaceVisible ? geometry.size.height : (roomy ? geometry.size.height - 12 : width * 342 / 512))
                } else {
                    VStack(alignment: .leading) {
                        Spacer()
                        VStack(alignment: .leading, spacing: 9) {
                            Text("Maison du Rhin")
                                .font(.system(.largeTitle, design: .serif))
                                .accessibilityAddTraits(.isHeader)
                                .accessibilityIdentifier("checkInLobby")
                                .accessibilityValue(!reduceMotion && scene.ready ? "Live lobby" : "Lobby image")
                            Text(reduceMotion || !scene.ready ? "Welcome to Basel. Open the guest tablet to check in." :
                                    "Explore the lobby. Tap BellBot’s tablet to check in.")
                            Button { openTablet() } label: {
                                Label("Open guest tablet", systemImage: "ipad")
                                    .font(.headline).padding(.vertical, 4)
                            }
                            .buttonStyle(.borderedProminent).controlSize(.large)
                            .tint(Color(red: 0.12, green: 0.37, blue: 0.3))
                            .accessibilityIdentifier("openGuestTablet")
                            Button { openTablet(sampleChat: true) } label: {
                                Label("Chat as Alex Morgan", systemImage: "bubble.left.and.bubble.right")
                                    .frame(minHeight: 44)
                            }
                            .accessibilityIdentifier("chatAsAlexMorgan")
                        }
                        .padding(20)
                        .foregroundStyle(.white)
                        .background(.black.opacity(0.83), in: RoundedRectangle(cornerRadius: 16))
                    }
                    .padding(20)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .ignoresSafeArea(.container, edges: guestFaceVisible ? .all : [])
        .statusBarHidden(guestFaceVisible)
        .onPreferenceChange(GuestFaceVisibleKey.self) { guestFaceVisible = $0 }
        .onAppear {
            scene.onEvent = { event in
                if event["type"] as? String == "openCheckIn", UIApplication.shared.applicationState == .active {
                    openTablet()
                }
            }
        }
        .onDisappear { scene.onEvent = nil }
        .task(id: tabletOpen) {
            guard !reduceMotion else { return }
            if tabletOpen {
                scene.focusTablet()
                try? await Task.sleep(for: .milliseconds(350))
                if !Task.isCancelled { scene.pause() }
            } else if phase == .active {
                expanded = false
                scene.leaveTablet()
                scene.resume()
            }
        }
        .onChange(of: phase) { _, next in
            if next == .background { closeTablet(); scene.pause() }
            else if next == .active && !tabletOpen { scene.resume() }
        }
    }

    private func openTablet(sampleChat: Bool = false) {
        guard !tabletOpen else { return }
        opensSampleChat = sampleChat
        tabletOpen = true
    }

    private func closeTablet() {
        tabletOpen = false
        opensSampleChat = false
    }
}
