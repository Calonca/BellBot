import ARKit
import AVFoundation
import LocalAuthentication
import SwiftUI

@MainActor
private final class DepthScanner: NSObject, ObservableObject, @preconcurrency ARSessionDelegate {
    @Published private(set) var message = "Register the demo guest to begin."
    @Published private(set) var enrolled = false
    @Published private(set) var busy = false
    @Published private(set) var resetting = false
    @Published private(set) var recordUnavailable = false
    private var ownerContext: LAContext?
    @Published private(set) var progress = 0
    private var reference: DepthTemplate?
    private var session: ARSession?
    private var attempt = UUID()
    private var deadline: Task<Void, Never>?
    private var authenticate: (() -> Void)?
    private var samples = [DepthTemplate]()
    private var faceID: UUID?
    private var lastTimestamp: TimeInterval = 0
    private enum Blink { case eyesOpen, closeEyes, reopenEyes, ready }
    private var blink = Blink.eyesOpen

    func load() {
        do {
            reference = try GuestTemplateStore.read()
            recordUnavailable = false
            enrolled = reference != nil
            message = enrolled ? "Ready to verify the enrolled guest." : "Register the demo guest to begin."
        } catch {
            recordUnavailable = true
            enrolled = false
            reference = nil
            message = "Guest record unavailable. Unlock the device or clear the demo enrollment."
        }
    }

    func begin(onAuthenticated: @escaping () -> Void) {
        guard !busy, !resetting, !recordUnavailable else { return }
        guard ARFaceTrackingConfiguration.isSupported,
              AVCaptureDevice.default(.builtInTrueDepthCamera, for: .video, position: .front) != nil else {
            message = "This experience requires an iPhone or iPad with a front TrueDepth camera."
            return
        }
        let verifying = enrolled
        do {
            reference = try GuestTemplateStore.read()
            guard verifying == (reference != nil) else { load(); return }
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
        let capture = ARSession()
        session = capture
        capture.delegateQueue = .main
        capture.delegate = self
        let configuration = ARFaceTrackingConfiguration()
        configuration.maximumNumberOfTrackedFaces = ARFaceTrackingConfiguration.supportedNumberOfTrackedFaces
        capture.run(configuration, options: [.resetTracking, .removeExistingAnchors])
        message = "Look straight at the front camera with both eyes open."
        deadline = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 24_000_000_000)
            guard !Task.isCancelled, let self, self.attempt == token else { return }
            self.stop("Scan timed out. Face the camera and try again.")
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
        authenticate = nil
        faceID = nil
        blink = .eyesOpen
        samples.removeAll()
        progress = 0
        lastTimestamp = 0
        busy = false
        message = outcome
    }

    func pauseIfCapturing() {
        if session != nil { stop("Camera paused. Start a fresh scan.") }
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
                try GuestTemplateStore.erase()
                self.load()
            } catch {
                self.message = "Could not clear the guest record. Unlock the device and try again."
            }
        }
    }

    func session(_ session: ARSession, didUpdate frame: ARFrame) {
        guard session === self.session, busy else { return }
        let faces = frame.anchors.compactMap { $0 as? ARFaceAnchor }.filter { $0.isTracked }
        guard faces.count == 1, let face = faces.first else {
            if faceID != nil { stop("Face tracking changed. Start a fresh scan.") }
            return
        }
        guard faceID == nil || faceID == face.identifier else {
            stop("Face tracking changed. Start a fresh scan.")
            return
        }
        guard frame.capturedDepthData != nil,
              frame.capturedDepthDataTimestamp > lastTimestamp + 0.10 else { return }
        lastTimestamp = frame.capturedDepthDataTimestamp
        faceID = face.identifier
        guard let left = face.blendShapes[.eyeBlinkLeft]?.floatValue,
              let right = face.blendShapes[.eyeBlinkRight]?.floatValue else { return }
        switch blink {
        case .eyesOpen:
            if max(left, right) < 0.25 {
                blink = .closeEyes
                message = "Close both eyes briefly."
            }
        case .closeEyes:
            if min(left, right) > 0.55 {
                blink = .reopenEyes
                message = "Open your eyes and relax your face."
            }
        case .reopenEyes:
            if max(left, right) < 0.25 {
                blink = .ready
                message = "Hold still with a relaxed expression."
            }
        case .ready:
            guard max(left, right) < 0.25, let sample = DepthTemplate(vertices: face.geometry.vertices) else { return }
            if let first = samples.first, first.distance(to: sample) > 0.012 {
                samples.removeAll()
                progress = 0
                message = "Hold still with a relaxed expression."
            }
            samples.append(sample)
            progress = samples.count
            if samples.count == 12 { finish() }
        }
    }

    private func finish() {
        guard let template = DepthTemplate(averaging: samples) else { stop("Incomplete scan. Try again."); return }
        if let reference {
            // Prototype thresholds in normalized coordinates, pending hardware calibration.
            guard samples.allSatisfy({ $0.distance(to: reference) < 0.019 }),
                  template.distance(to: reference) < 0.017 else {
                stop("Face did not match the enrolled guest. Access stays locked.")
                return
            }
            guard let current = try? GuestTemplateStore.read(), current.coordinates == reference.coordinates else {
                stop("Guest enrollment changed. Start a fresh scan.")
                load()
                return
            }
            let completion = authenticate
            stop("Guest verified.")
            completion?()
        } else {
            do {
                try GuestTemplateStore.enroll(template)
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
    let onAuthenticated: () -> Void
    @StateObject private var scanner = DepthScanner()
    @State private var confirmingReset = false
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                Image(systemName: "faceid")
                    .font(.system(size: 56, weight: .light))
                    .foregroundStyle(Color.accentColor)
                    .accessibilityHidden(true)
                Text(scanner.recordUnavailable ? "Guest record unavailable" : (scanner.enrolled ? "Verify your stay" : "Guest enrollment"))
                    .font(.system(.largeTitle, design: .serif))
                if !scanner.recordUnavailable {
                    Text(scanner.enrolled
                     ? "Verify your face to open the hotel concierge."
                     : "For this demo, the guest at check-in can register one face on this device.")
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
                } else if scanner.busy {
                    ProgressView(value: Double(scanner.progress), total: 12)
                        .accessibilityLabel("Depth capture progress")
                    Button("Cancel scan") { scanner.stop("Scan cancelled. Access stays locked.") }
                } else {
                    Button {
                        scanner.begin(onAuthenticated: onAuthenticated)
                    } label: {
                        Label(scanner.enrolled ? "Verify guest" : "Agree and enroll", systemImage: "faceid")
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 5)
                    }
                    .buttonStyle(.borderedProminent)
                }
                Text("TrueDepth measures your face shape. Only the shape template is saved in this device’s Keychain. Enrollment and verification images stay in memory. The device owner can authenticate to delete the template.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                Text("Demo matching can accept another person or reject the guest. It opens a sample stay on this device.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                if scanner.enrolled || scanner.recordUnavailable {
                    Button("Clear demo enrollment", role: .destructive) { confirmingReset = true }
                        .font(.footnote)
                        .disabled(scanner.busy || scanner.resetting)
                }
            }
            .frame(maxWidth: 460, alignment: .leading)
            .padding(28)
            .frame(maxWidth: .infinity)
        }
        .onAppear { scanner.load() }
        .onDisappear { scanner.stop("Scan ended.") }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { scanner.stop("Camera paused. Start a fresh scan.") }
            if phase == .inactive { scanner.pauseIfCapturing() }
        }
        .confirmationDialog("Delete the enrolled guest’s face template?", isPresented: $confirmingReset) {
            Button("Delete enrollment", role: .destructive) { scanner.erase() }
            Button("Cancel", role: .cancel) {}
        }
    }
}
