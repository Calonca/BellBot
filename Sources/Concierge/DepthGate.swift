import ARKit
import AVFoundation
import LocalAuthentication
import SwiftUI

enum GuestGateMode: Hashable {
    case enrolledGuest
    #if BELLBOT_TEST_GUEST
    case testGuest
    #endif

    var allowsTestFixtures: Bool {
        #if BELLBOT_TEST_GUEST
        self == .testGuest
        #else
        false
        #endif
    }
}

@MainActor
private final class DepthScanner: NSObject, ObservableObject, @preconcurrency ARSessionDelegate {
    @Published private(set) var message = "Register the demo guest to begin."
    @Published private(set) var enrolled = false
    @Published private(set) var busy = false
    @Published private(set) var resetting = false
    @Published private(set) var recordUnavailable = false
    @Published private(set) var checkedInGuest: DemoGuestBinding?
    @Published private(set) var loaded = false
    private var selectedAccount = DemoGuestBinding.sample
    private var ownerContext: LAContext?
    @Published private(set) var progress = 0
    @Published private(set) var stage = HeadTurnGuide.Stage.center
    @Published private(set) var stepPercent = 0
    @Published private(set) var tracking = false
    @Published private(set) var depthVisible = false
    let feed = ScanPreviewFeed()
    private var guide = HeadTurnGuide()
    private var latestDepthFrame: TimeInterval?
    private var reference: DepthTemplate?
    private var session: ARSession?
    private var attempt = UUID()
    private var deadline: Task<Void, Never>?
    private var authenticate: ((DemoGuestBinding) -> Void)?
    private var samples = [DepthTemplate]()
    private var faceID: UUID?
    private var lastTimestamp: TimeInterval = 0

    func load(_ mode: GuestGateMode = .enrolledGuest) {
        defer { loaded = true }
        selectedAccount = .sample
        #if BELLBOT_TEST_GUEST
        if mode == .testGuest {
            checkedInGuest = nil
            reference = nil
            enrolled = false
            recordUnavailable = false
            message = "Register the test guest to begin."
            return
        }
        #endif
        do {
            let record = try GuestTemplateStore.read()
            reference = record?.template
            checkedInGuest = record?.guest
            recordUnavailable = false
            enrolled = reference != nil
            message = enrolled ? "Ready to verify the enrolled guest." : "Register the demo guest to begin."
        } catch {
            recordUnavailable = true
            enrolled = false
            reference = nil
            checkedInGuest = nil
            message = "Guest record unavailable. Unlock the device or clear the demo enrollment."
        }
    }

    func startNewArrival() {
        guard loaded, !busy, !resetting else { return }
        checkedInGuest = nil
        reference = nil
        enrolled = false
        recordUnavailable = false
    }

    func confirmCheckIn(_ guest: DemoGuestBinding, mode: GuestGateMode) {
        guard loaded, !busy, !resetting, !recordUnavailable, checkedInGuest == nil,
              (try? AppGuestDirectory.load().lookup(reference: guest.bookingReference)?.binding) == guest else { return }
        selectedAccount = guest
        do {
            let usesKeychain = mode == .enrolledGuest
            let record = usesKeychain ? try GuestTemplateStore.read(for: guest) : nil
            reference = record?.template
            enrolled = reference != nil
            checkedInGuest = guest
            message = enrolled ? "Verify your enrolled face to open your stay."
                               : "Your stay is ready for face enrollment."
        } catch {
            recordUnavailable = true
            message = "Your enrollment could not be opened. Ask the front desk for help."
        }
    }

    func begin(onAuthenticated: @escaping (DemoGuestBinding) -> Void) {
        guard !busy, !resetting, !recordUnavailable, let guest = checkedInGuest else { return }
        guard ARFaceTrackingConfiguration.isSupported,
              AVCaptureDevice.default(.builtInTrueDepthCamera, for: .video, position: .front) != nil else {
            message = "This experience requires an iPhone or iPad with a front TrueDepth camera."
            return
        }
        do {
            let current = try GuestTemplateStore.read(for: guest)
            guard current?.template.coordinates == reference?.coordinates,
                  current?.guest == nil || current?.guest == guest else { load(); return }
        } catch {
            recordUnavailable = true
            message = "Guest record unavailable. Unlock the device or clear the demo enrollment."
            return
        }
        busy = true
        let token = UUID()
        attempt = token
        authenticate = onAuthenticated
        message = "Waiting for camera permission."
        Task { [weak self] in
            let allowed = await AVCaptureDevice.requestAccess(for: .video)
            guard let self, self.busy, self.attempt == token else { return }
            guard allowed else {
                self.stop("Camera access is required. You can enable it in Settings.")
                return
            }
            self.startSession(token: token)
        }
    }

    private func startSession(token: UUID) {
        guard let format = ARFaceTrackingConfiguration.supportedVideoFormats.first(where: {
            $0.captureDevicePosition == .front && $0.captureDeviceType == .builtInTrueDepthCamera
        }) else {
            stop("ARKit could not open a front TrueDepth format on this device.")
            return
        }
        let configuration = ARFaceTrackingConfiguration()
        configuration.videoFormat = format
        configuration.maximumNumberOfTrackedFaces = ARFaceTrackingConfiguration.supportedNumberOfTrackedFaces
        let capture = ARSession()
        session = capture
        capture.delegateQueue = .main
        capture.delegate = self
        capture.run(configuration, options: [.resetTracking, .removeExistingAnchors])
        message = "Opening the front camera…"
        startDeadline(token: token)
    }

    private func startDeadline(token: UUID) {
        deadline?.cancel()
        deadline = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 35_000_000_000)
            guard !Task.isCancelled, let self, self.attempt == token else { return }
            let lastInstruction = self.message
            self.stop("Scan timed out. Last step: " + lastInstruction)
        }
    }

    func stop(_ outcome: String) {
        attempt = UUID()
        ownerContext?.invalidate()
        ownerContext = nil
        resetting = false
        deadline?.cancel()
        deadline = nil
        session?.delegate = nil
        session?.pause()
        session = nil
        feed.clear()
        authenticate = nil
        resetTracking()
        busy = false
        message = outcome
    }

    func pauseIfCapturing() {
        if session != nil { stop("Camera paused. Start a fresh scan.") }
    }

    private func resetTracking() {
        faceID = nil
        guide = HeadTurnGuide()
        stage = .center
        stepPercent = 0
        samples.removeAll()
        progress = 0
        lastTimestamp = 0
        latestDepthFrame = nil
        tracking = false
        depthVisible = false
    }

    private func instruct(_ instruction: String) {
        if message != instruction { message = instruction }
    }

    func erase() {
        guard !busy, !resetting else { return }
        let context = LAContext()
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) else {
            message = "Set up device-owner authentication before clearing enrollment."
            return
        }
        ownerContext = context
        resetting = true
        message = "The device owner must authenticate to clear enrollment."
        Task { [weak self] in
            let authorized = (try? await context.evaluatePolicy(
                .deviceOwnerAuthentication,
                localizedReason: "Delete the hotel demo guest’s face template from this device."
            )) == true
            guard let self, self.ownerContext === context else { return }
            self.stop("Enrollment reset cancelled. Access stays locked.")
            guard authorized else { return }
            do {
                try GuestTemplateStore.erase(for: self.selectedAccount)
                self.load()
            } catch {
                self.message = "Could not clear the guest record. Unlock the device and try again."
            }
        }
    }

    func session(_ session: ARSession, didUpdate frame: ARFrame) {
        guard session === self.session, busy else { return }
        let faces = frame.anchors.compactMap { $0 as? ARFaceAnchor }.filter { $0.isTracked }
        feed.update(frame: frame, face: faces.count == 1 ? faces.first : nil)
        guard faces.count == 1, let face = faces.first else {
            if faceID != nil { resetTracking() }
            instruct(faces.isEmpty ? "Face the iPad’s front camera and move slowly until it detects your face." : "Only one face should be in the frame.")
            return
        }
        if let faceID, faceID != face.identifier { resetTracking() }
        faceID = face.identifier
        if !tracking { tracking = true }
        let hasDepth = frame.capturedDepthData != nil && frame.capturedDepthDataTimestamp > 0
        if hasDepth { latestDepthFrame = frame.timestamp }
        let recentDepth = latestDepthFrame.map { frame.timestamp - $0 < 0.8 } ?? false
        if depthVisible != recentDepth { depthVisible = recentDepth }

        // Express the direction to the camera in the face's own axes so left/right
        // stays relative to the guest in portrait and either landscape orientation.
        let cameraInFace = simd_inverse(face.transform) * frame.camera.transform.columns.3
        let yaw = atan2(cameraInFace.x, cameraInFace.z)
        guide.update(yaw: yaw, timestamp: frame.timestamp)
        if stage != guide.stage {
            stage = guide.stage
            startDeadline(token: attempt)
        }
        let percent = Int(100 * guide.progress)
        if stepPercent != percent { stepPercent = percent }
        switch stage {
        case .center: instruct("Face the camera and hold still for a moment.")
        case .turn: instruct("Slowly turn your head a little to either side.")
        case .returnToCenter: instruct("Turn back to face the camera.")
        case .complete:
            guard guide.isCentered(yaw: yaw) else {
                if !samples.isEmpty { samples.removeAll(); progress = 0 }
                instruct("Face the camera again to capture your depth samples.")
                return
            }
            guard recentDepth else { instruct("Face tracked. Waiting for TrueDepth. Keep the front sensor clear."); return }
            instruct("Hold still with a relaxed expression while the depth samples fill in.")
            guard hasDepth, frame.capturedDepthDataTimestamp > lastTimestamp + 0.10,
                  let sample = DepthTemplate(vertices: face.geometry.vertices) else { return }
            lastTimestamp = frame.capturedDepthDataTimestamp
            if let first = samples.first, first.distance(to: sample) > 0.012 { samples.removeAll() }
            samples.append(sample)
            progress = samples.count
            if samples.count == 12 { finish() }
        }
    }

    private func finish() {
        guard let guest = checkedInGuest else { stop("Complete guest check-in first."); return }
        if let reference {
            switch DepthMatch.evaluate(samples: samples, reference: reference) {
            case .matched: break
            case .retry:
                stop("The samples gave inconsistent results. Tap Verify guest and hold still with a relaxed expression after the turn.")
                return
            case .mismatch:
                stop("The scan did not match the saved face. Access stays locked. Tap Verify guest to try again.")
                return
            }
            do {
                try GuestTemplateStore.verifyBinding(for: reference, guest: guest)
            } catch {
                stop("Guest enrollment could not be verified.")
                load()
                if !recordUnavailable { message = "Guest enrollment changed. Start a fresh scan." }
                return
            }
            let completion = authenticate
            stop("Guest verified.")
            completion?(guest)
        } else {
            guard let template = DepthTemplate(averaging: samples) else { stop("Incomplete scan. Try again."); return }
            do {
                try GuestTemplateStore.enroll(template, guest: guest)
                stop("Guest enrolled. Start a new scan to verify.")
                enrolled = true
                reference = template
            } catch {
                stop("Enrollment could not be saved. Access stays locked.")
            }
        }
    }

    func sessionWasInterrupted(_ session: ARSession) {
        if session === self.session { stop("Camera interrupted. Start a fresh scan.") }
    }

    func session(_ session: ARSession, didFailWithError error: Error) {
        if session === self.session { stop("Camera tracking failed. Start a fresh scan.") }
    }
}

struct DepthGateView: View {
    let engine: ApertusEngine
    var mode: GuestGateMode = .enrolledGuest
    let onAuthenticated: (DemoGuestBinding) -> Void
    @StateObject private var scanner = DepthScanner()
    @State private var confirmingReset = false
    @State private var reloadOnReturn = false
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOverEnabled

    var body: some View {
        VStack {
            if !scanner.loaded || reloadOnReturn {
                ProgressView("Loading check-in")
            } else if scanner.busy {
                scanningView
            } else if !scanner.recordUnavailable && scanner.checkedInGuest == nil {
                PassportCheckInView(engine: engine, onConfirm: { scanner.confirmCheckIn($0, mode: mode) }, testFixturesAllowed: mode.allowsTestFixtures)
            } else {
                welcomeView
            }
        }
        .onAppear { scanner.load(mode) }
        .onDisappear { scanner.stop("Scan ended.") }
        .task(id: scanner.message) {
            guard voiceOverEnabled, scenePhase == .active,
                  scanner.checkedInGuest != nil || scanner.recordUnavailable else { return }
            // Brief tracking changes can arrive every camera frame. Speak the current instruction once it settles.
            do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
            guard scenePhase == .active else { return }
            AccessibilityNotification.Announcement(scanner.message).post()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background {
                scanner.stop("Camera paused. Start a fresh scan.")
                reloadOnReturn = true
            }
            if phase == .active && reloadOnReturn {
                scanner.load(mode)
                reloadOnReturn = false
            }
            if phase == .inactive { scanner.pauseIfCapturing() }
        }
        .confirmationDialog("Delete the enrolled guest’s face template?", isPresented: $confirmingReset) {
            Button("Delete enrollment", role: .destructive) { scanner.erase() }
            Button("Cancel", role: .cancel) {}
        }
    }

    private var welcomeView: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                Image(systemName: "faceid")
                    .font(.system(size: 56, weight: .light))
                    .foregroundStyle(Color.accentColor)
                    .accessibilityHidden(true)
                Text(scanner.recordUnavailable ? "Guest record unavailable" : (scanner.enrolled ? "Verify your stay" : "Guest enrollment"))
                    .font(.system(.largeTitle, design: .serif))
                    .accessibilityAddTraits(.isHeader)
                switch mode {
                #if BELLBOT_TEST_GUEST
                case .testGuest:
                    if let guest = scanner.checkedInGuest {
                        Text("Confirmed test stay for \(guest.guestName) · \(guest.bookingReference)")
                        Text("Continue with a temporary reservation. Changes are discarded when this session ends.")
                        Button("Skip face verification") { onAuthenticated(guest) }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.large)
                            .accessibilityIdentifier("skipFaceVerification")
                    }
                #endif
                case .enrolledGuest:
                    enrollmentControls
                }
            }
            .frame(maxWidth: typeSize.isAccessibilitySize ? 720 : 460, alignment: .leading)
            .padding(28)
            .frame(maxWidth: .infinity)
        }
    }

    @ViewBuilder
    private var enrollmentControls: some View {
        if !scanner.recordUnavailable, let guest = scanner.checkedInGuest {
            Text(scanner.enrolled
             ? "Verify your face to open the hotel concierge."
             : "Enroll your face for \(guest.guestName)’s demo stay, booking \(guest.bookingReference).")
                .font(.body)
        }
        Divider()
        Text(scanner.message)
            .font(.headline)
            .accessibilityIdentifier("depthStatus")
        if scanner.resetting {
            ProgressView("Verifying device owner")
        } else if scanner.recordUnavailable {
            Button("Retry guest record") { scanner.load() }
        } else {
            Button {
                scanner.begin(onAuthenticated: onAuthenticated)
            } label: {
                Label(scanner.enrolled ? "Verify guest" : "Agree and enroll", systemImage: "faceid")
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 5)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .accessibilityIdentifier("faceEnrollmentAction")
        }
        Text("TrueDepth measures your face shape. The template and its link to your demo stay are saved in this device’s Keychain. Camera images stay in memory. The device owner can delete the enrollment.")
            .font(.footnote)
            .foregroundStyle(.primary)
        Text("Demo matching can accept another person or reject the guest. It opens a sample stay on this device.")
            .font(.footnote)
            .foregroundStyle(.primary)
        Button("Check in another guest") { scanner.startNewArrival() }
            .buttonStyle(.bordered)
            .disabled(scanner.busy || scanner.resetting)
        if scanner.enrolled || scanner.recordUnavailable {
            Button(role: .destructive) { confirmingReset = true } label: {
                Text("Clear demo enrollment").frame(minHeight: 44)
            }
                .font(.footnote)
                .disabled(scanner.busy || scanner.resetting)
        }
    }

    private var scanningView: some View {
        GeometryReader { bounds in
            let wide = bounds.size.width > 700 && bounds.size.width > bounds.size.height && !typeSize.isAccessibilitySize
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    Text(scanner.enrolled ? "Verify your face" : "Enroll your face")
                        .font(.system(.largeTitle, design: .serif))
                        .accessibilityAddTraits(.isHeader)
                    let layout = wide ? AnyLayout(HStackLayout(alignment: .center, spacing: 24))
                                      : AnyLayout(VStackLayout(alignment: .leading, spacing: 18))
                    layout {
                        ScanPreview(feed: scanner.feed)
                            .frame(maxWidth: .infinity)
                            .frame(height: max(175, min(wide ? 460 : 430, bounds.size.height * (wide ? 0.73 : 0.48))))
                            .clipShape(RoundedRectangle(cornerRadius: 18))
                            .accessibilityHidden(true)
                        scanFeedback
                            .frame(maxWidth: wide ? 320 : .infinity, alignment: .leading)
                    }
                }
                .padding(22)
                .frame(maxWidth: wide ? 1050 : 620)
                .frame(maxWidth: .infinity)
            }
        }
    }

    private var scanFeedback: some View {
        VStack(alignment: .leading, spacing: 16) {
            Label(stageTitle, systemImage: stageIcon)
                .font(.title3.weight(.semibold))
                .accessibilityAddTraits(.isHeader)
            Text(scanner.message)
                .font(.headline)
                .accessibilityIdentifier("depthStatus")
            ProgressView(value: 0.65 * Double(scanner.stepPercent) / 100 + 0.35 * Double(scanner.progress) / 12)
                .accessibilityLabel("Face scan progress")
            if scanner.stage == .complete {
                Text("\(scanner.progress) of 12 depth samples").monospacedDigit()
            }
            VStack(alignment: .leading, spacing: 6) {
                Label(scanner.tracking ? "Face tracked" : "Looking for one face",
                      systemImage: scanner.tracking ? "checkmark.circle.fill" : "viewfinder")
                Label(scanner.depthVisible ? "Depth detected" : "Waiting for depth",
                      systemImage: scanner.depthVisible ? "checkmark.circle.fill" : "sensor")
            }
            .font(.callout)
            .foregroundStyle(.secondary)
            Button("Cancel scan") { scanner.stop("Scan cancelled. Access stays locked.") }
                .buttonStyle(.bordered)
                .controlSize(.large)
        }
    }

    private var stageTitle: String {
        switch scanner.stage {
        case .center: return "Center your face"
        case .turn: return "Turn to either side"
        case .returnToCenter: return "Return to center"
        case .complete: return "Capture depth"
        }
    }

    private var stageIcon: String {
        switch scanner.stage {
        case .center: return "viewfinder"
        case .turn: return "arrow.left.and.right"
        case .returnToCenter: return "arrow.uturn.backward"
        case .complete: return "camera.metering.center.weighted"
        }
    }
}
