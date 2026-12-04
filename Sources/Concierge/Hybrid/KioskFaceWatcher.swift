import ARKit
import AVFoundation

@MainActor
final class KioskFaceWatcher: NSObject, @preconcurrency ARSessionDelegate {
    private enum Decision: Equatable {
        case unknown
        case returning(DemoGuestBinding)
    }

    private let onDecision: (DemoGuestBinding?) -> Void
    private let onStatus: (String) -> Void
    private var runID: UUID?
    private var capture: ARSession?
    private var interrupted = false
    private var faceID: UUID?
    private var samples = [DepthTemplate]()
    private var lastSampleTime: TimeInterval = 0
    private var pending: Decision?
    private var reported: Decision?

    init(onDecision: @escaping (DemoGuestBinding?) -> Void, onStatus: @escaping (String) -> Void) {
        self.onDecision = onDecision
        self.onStatus = onStatus
    }

    func start() {
        guard runID == nil else { return }
        let token = UUID()
        runID = token
        guard ARFaceTrackingConfiguration.isSupported,
              AVCaptureDevice.default(.builtInTrueDepthCamera, for: .video, position: .front) != nil else {
            onStatus("unavailable")
            return
        }
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            openCamera()
        case .notDetermined:
            onStatus("starting")
            Task { [weak self] in
                let allowed = await AVCaptureDevice.requestAccess(for: .video)
                guard let self, self.runID == token else { return }
                if allowed { self.openCamera() } else { self.onStatus("unavailable") }
            }
        default:
            onStatus("unavailable")
        }
    }

    func stop() {
        guard runID != nil else { return }
        runID = nil
        closeCamera()
        onStatus("paused")
    }

    private func closeCamera() {
        capture?.delegate = nil
        capture?.pause()
        capture = nil
        interrupted = false
        resetFace()
    }

    private func openCamera() {
        guard let format = ARFaceTrackingConfiguration.supportedVideoFormats.first(where: {
            $0.captureDevicePosition == .front && $0.captureDeviceType == .builtInTrueDepthCamera
        }) else {
            onStatus("unavailable")
            return
        }
        let configuration = ARFaceTrackingConfiguration()
        configuration.videoFormat = format
        configuration.maximumNumberOfTrackedFaces = ARFaceTrackingConfiguration.supportedNumberOfTrackedFaces
        let session = ARSession()
        capture = session
        session.delegateQueue = .main
        session.delegate = self
        session.run(configuration, options: [.resetTracking, .removeExistingAnchors])
        onStatus("watching")
    }

    private func resetSamples() {
        samples.removeAll()
        lastSampleTime = 0
        pending = nil
    }

    private func resetFace() {
        faceID = nil
        reported = nil
        resetSamples()
    }

    func session(_ session: ARSession, didUpdate frame: ARFrame) {
        guard capture === session, !interrupted else { return }
        let faces = frame.anchors.compactMap { $0 as? ARFaceAnchor }.filter(\.isTracked)
        guard faces.count == 1, let face = faces.first else {
            resetFace()
            return
        }
        if faceID != face.identifier {
            resetFace()
            faceID = face.identifier
        }

        let direction = simd_inverse(face.transform) * frame.camera.transform.columns.3
        guard case .normal = frame.camera.trackingState,
              abs(atan2(direction.x, direction.z)) <= 0.21,
              abs(atan2(direction.y, direction.z)) <= 0.35 else {
            resetSamples()
            return
        }

        // Color frames may arrive between depth frames. Never count the same timestamp twice.
        if frame.timestamp - lastSampleTime > 0.5 { resetSamples() }
        guard let depth = frame.capturedDepthData else { return }
        let timestamp = frame.capturedDepthDataTimestamp
        guard depth.depthDataQuality == .high, timestamp.isFinite, timestamp > 0,
              abs(frame.timestamp - timestamp) <= 0.15 else {
            resetSamples()
            return
        }
        guard timestamp > lastSampleTime + 0.10 else { return }
        guard let sample = DepthTemplate(vertices: face.geometry.vertices) else {
            resetSamples()
            return
        }
        if let first = samples.first, first.distance(to: sample) > 0.012 { resetSamples() }
        lastSampleTime = timestamp
        samples.append(sample)
        guard samples.count == 12 else { return }
        do {
            let decision = try classify()
            samples.removeAll()
            // Require two consecutive agreeing windows, including when no stay is enrolled.
            guard let decision, decision == pending else {
                pending = decision
                return
            }
            guard reported != decision else { return }
            reported = decision
            switch decision {
            case .unknown: onDecision(nil)
            case .returning(let guest): onDecision(guest)
            }
        } catch {
            closeCamera()
            onStatus("unavailable")
        }
    }

    private func classify() throws -> Decision? {
        var match: DemoGuestBinding?
        for guest in try AppGuestDirectory.load().bindings {
            guard let stay = try SignedStayStore.current(for: guest) else { continue }
            switch DepthMatch.evaluate(samples: samples, reference: stay.template) {
            case .retry:
                return nil
            case .matched:
                guard match == nil, try !SignedStayStore.attempts(for: guest).blocked else { return nil }
                match = guest
            case .mismatch:
                continue
            }
        }
        return match.map(Decision.returning) ?? .unknown
    }

    func sessionWasInterrupted(_ session: ARSession) {
        guard capture === session else { return }
        interrupted = true
        resetFace()
        onStatus("paused")
    }

    func sessionInterruptionEnded(_ session: ARSession) {
        guard capture === session, interrupted else { return }
        closeCamera()
        openCamera()
    }

    func session(_ session: ARSession, didFailWithError error: Error) {
        guard capture === session else { return }
        closeCamera()
        onStatus("unavailable")
    }
}
