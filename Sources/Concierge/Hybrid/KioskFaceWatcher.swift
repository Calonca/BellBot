import ARKit
import AVFoundation
import UIKit
import Vision

@MainActor
final class KioskFaceWatcher: NSObject, @preconcurrency ARSessionDelegate {
    private enum Decision: Equatable {
        case unknown
        case returning(DemoGuestBinding)
    }

    let preview = ScanPreviewFeed()
    private let onFrameState: (String, Int) -> Void
    private let onDecision: (DemoGuestBinding?) -> Void
    private let onDeparture: () -> Void
    private let onStatus: (String) -> Void
    /// A face at the kiosk is presence. Identity stays with `onDecision`.
    var onPresence: ((_ present: Bool, _ faces: Int) -> Void)?
    /// Fast and edge-triggered, for BellBot's face only: false once no face has been tracked for 0.4 s,
    /// true on the first frame a face is back. Departure (8 s of empty scene) stays with `onDeparture`.
    var onFaceInView: ((Bool) -> Void)?
    private var faceInView: Bool?
    private var faceMissingSince: TimeInterval?
    private var runID: UUID?
    private var capture: ARSession?
    private var interrupted = false
    private var faceID: UUID?
    private var samples = [DepthTemplate]()
    private var lastSampleTime: TimeInterval = 0
    private var pending: Decision?
    private var reported: Decision?

    private var lastImageCheck: TimeInterval?
    private var blankSince: TimeInterval?
    private var noImage = false

    /// Name every face in the debug preview (set while the page shows the camera debug panel).
    var labelsFaces = false {
        didSet { if !labelsFaces { preview.labels = [:] } }
    }
    /// Debug: each labelled face, for the page's debug panel (name, reference, score, matched).
    var onLabels: (([[String: Any]]) -> Void)?
    private let labeler = FaceLabeler()
    private var labeling = false
    private var lastLabelTime: TimeInterval = -.infinity
    private var knownFaces = [(guest: DemoGuestBinding, embedding: [Double])]()
    /// The enrolled guest the face model last saw at the kiosk, and how many reads in a row agreed.
    private var appearance: DemoGuestBinding?
    private var appearanceStreak = 0
    private var knownFacesLoadedAt: TimeInterval = -.infinity

    private var lastPresence: Bool?
    private var departureArmed = false
    private var emptySince: TimeInterval?
    private var lastEmptyCheck: TimeInterval?
    private var lastFrameTime: TimeInterval?
    private var emptyCheckID: UUID?

    init(onFrameState: @escaping (String, Int) -> Void, onDecision: @escaping (DemoGuestBinding?) -> Void, onDeparture: @escaping () -> Void, onStatus: @escaping (String) -> Void) {
        self.onFrameState = onFrameState
        self.onDeparture = onDeparture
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
        faceInView = nil
        faceMissingSince = nil
        // No camera, no presence: the microphone must not wait for a face nobody can see.
        reportPresence(false, faces: 0)
        onStatus("paused")
    }

    /// Presence is edge-triggered: an unchanged frame says nothing new, and a watcher that is already
    /// waiting for someone has nothing to add.
    private func reportPresence(_ present: Bool, faces: Int) {
        guard lastPresence != present else { return }
        lastPresence = present
        onPresence?(present, faces)
    }

    private func closeCamera() {
        capture?.delegate = nil
        capture?.pause()
        capture = nil
        preview.labels = [:]
        lastLabelTime = -.infinity
        preview.clear()
        resetImageEvidence()
        interrupted = false
        resetEmptyEvidence()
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
        appearance = nil
        appearanceStreak = 0
        resetSamples()
    }

    func setDepartureArmed(_ armed: Bool) {
        departureArmed = armed
        resetEmptyEvidence()
    }

    private func resetEmptyEvidence() {
        emptySince = nil
        lastEmptyCheck = nil
        lastFrameTime = nil
        emptyCheckID = nil
    }

    private func checkForDeparture(_ frame: ARFrame) {
        guard departureArmed, case .normal = frame.camera.trackingState,
              (frame.lightEstimate?.ambientIntensity ?? 1000) >= 20 else {
            resetEmptyEvidence()
            return
        }
        let now = frame.timestamp
        if let lastFrameTime, now - lastFrameTime > 0.5 { resetEmptyEvidence() }
        lastFrameTime = now
        guard emptyCheckID == nil, now - (lastEmptyCheck ?? -.infinity) >= 0.75,
              let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
                .first(where: { $0.activationState == .foregroundActive }),
              scene.interfaceOrientation != .unknown else { return }

        // A turned head may lose its TrueDepth anchor. Count only frames where local Vision
        // also sees no person, with a fresh run of observations after any interruption.
        let display = frame.displayTransform(for: scene.interfaceOrientation, viewportSize: scene.coordinateSpace.bounds.size)
        let x = display.a * display.d - display.b * display.c < 0 ? -display.a : display.a
        let orientation: CGImagePropertyOrientation = abs(x) > abs(display.b)
            ? (x > 0 ? .up : .down) : (display.b > 0 ? .right : .left)
        let pixels = frame.capturedImage
        let id = UUID()
        emptyCheckID = id
        if let lastEmptyCheck, now - lastEmptyCheck > 1.75 { emptySince = nil }
        lastEmptyCheck = now
        Task { [weak self] in
            let empty = await Task.detached(priority: .utility) {
                let people = VNDetectHumanRectanglesRequest()
                people.upperBodyOnly = true
                let faces = VNDetectFaceRectanglesRequest()
                let handler = VNImageRequestHandler(cvPixelBuffer: pixels, orientation: orientation)
                do {
                    try handler.perform([people, faces])
                    return people.results?.isEmpty == true && faces.results?.isEmpty == true
                } catch { return false }
            }.value
            guard let self, self.emptyCheckID == id else { return }
            self.emptyCheckID = nil
            guard empty, (self.lastFrameTime ?? now) - now <= 1.5,
                  ProcessInfo.processInfo.systemUptime - now <= 1.5 else {
                self.emptySince = nil
                return
            }
            let start = self.emptySince ?? now
            self.emptySince = start
            guard now - start >= 8 else { return }
            self.setDepartureArmed(false)
            self.reportPresence(false, faces: 0)
            self.onDeparture()
        }
    }

    private func resetImageEvidence() {
        lastImageCheck = nil
        blankSince = nil
        noImage = false
    }

    // Only inspect the 8-bit luma plane of known bi-planar formats. Sample the
    // centers of a 16 by 12 grid, respecting padding at the end of each row.
    private func isBlank(_ image: CVPixelBuffer) -> Bool? {
        let format = CVPixelBufferGetPixelFormatType(image)
        guard format == kCVPixelFormatType_420YpCbCr8BiPlanarFullRange ||
              format == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
              CVPixelBufferGetPlaneCount(image) >= 1,
              CVPixelBufferLockBaseAddress(image, .readOnly) == kCVReturnSuccess else { return nil }
        defer { CVPixelBufferUnlockBaseAddress(image, .readOnly) }
        guard let address = CVPixelBufferGetBaseAddressOfPlane(image, 0) else { return nil }
        let width = CVPixelBufferGetWidthOfPlane(image, 0)
        let height = CVPixelBufferGetHeightOfPlane(image, 0)
        let stride = CVPixelBufferGetBytesPerRowOfPlane(image, 0)
        guard width > 0, height > 0, stride >= width else { return nil }
        let pixels = address.assumingMemoryBound(to: UInt8.self)
        var low = UInt8.max
        var high = UInt8.min
        for row in 0..<12 {
            let offset = ((2 * row + 1) * height / 24) * stride
            for column in 0..<16 {
                let y = pixels[offset + (2 * column + 1) * width / 32]
                low = min(low, y)
                high = max(high, y)
                if high > 24 || high - low > 3 { return false }
            }
        }
        return true
    }

    private func observeEmptyFrame(_ frame: ARFrame) {
        let now = frame.timestamp
        if let previous = lastImageCheck {
            guard now - previous >= 0.25 else { return }
            if now - previous > 0.5 {
                blankSince = nil
                resetEmptyEvidence()
            }
        }
        lastImageCheck = now
        guard let blank = isBlank(frame.capturedImage) else {
            blankSince = nil
            noImage = false
            onFrameState("live", 0)
            checkForDeparture(frame)
            return
        }
        if blank {
            resetEmptyEvidence()
            let start = blankSince ?? now
            blankSince = start
            if now - start >= 1 { noImage = true }
            if noImage {
                onFrameState("noImage", 0)
                reportPresence(false, faces: 0)
            }
        } else {
            blankSince = nil
            noImage = false
            onFrameState("live", 0)
            checkForDeparture(frame)
        }
    }

    func session(_ session: ARSession, didUpdate frame: ARFrame) {
        guard capture === session, !interrupted else { return }
        let faces = frame.anchors.compactMap { $0 as? ARFaceAnchor }.filter(\.isTracked)
        preview.update(frame: frame, faces: faces)
        if faces.isEmpty {
            let since = faceMissingSince ?? frame.timestamp
            faceMissingSince = since
            if frame.timestamp - since >= 0.4, faceInView == true { faceInView = false; onFaceInView?(false) }
        } else {
            faceMissingSince = nil
            if faceInView != true { faceInView = true; onFaceInView?(true) }
        }
        if faces.isEmpty {
            observeEmptyFrame(frame)
        } else {
            resetImageEvidence()
            onFrameState("live", faces.count)
            setDepartureArmed(true)
            reportPresence(true, faces: faces.count)
            labelFaces(frame, faces)
        }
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
            var decision = try classify()
            // Depth from across the lobby is strict; the face model already recognised this guest.
            if decision == .unknown, let appearance { decision = .returning(appearance) }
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

    // MARK: Debug labels

    /// About every 0.6 s, embeds each tracked face and names the closest enrolled guest, as the browser does:
    /// "Name · 0.83" at or above the portrait threshold, otherwise "Unknown (closest Name · 0.41)".
    private func labelFaces(_ frame: ARFrame, _ faces: [ARFaceAnchor]) {
        guard !labeling, frame.timestamp - lastLabelTime >= 0.6, let token = runID,
              let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
                .first(where: { $0.activationState == .foregroundActive }),
              scene.interfaceOrientation != .unknown else { return }
        lastLabelTime = frame.timestamp
        if frame.timestamp - knownFacesLoadedAt > 5 {
            knownFaces = SignedStayStore.knownFaces()
            knownFacesLoadedAt = frame.timestamp
        }
        let interface = scene.interfaceOrientation
        let size = scene.coordinateSpace.bounds.size
        let display = frame.displayTransform(for: interface, viewportSize: size)
        let x = display.a * display.d - display.b * display.c < 0 ? -display.a : display.a
        let orientation: CGImagePropertyOrientation = abs(x) > abs(display.b)
            ? (x > 0 ? .up : .down) : (display.b > 0 ? .right : .left)
        // Each anchor's center in the unrotated buffer (top-left normalized), as ScanPreviewFeed.projection does.
        let centers = faces.map { face -> CGPoint in
            let p = face.transform.columns.3
            let s = frame.camera.projectPoint(SIMD3(p.x, p.y, p.z), orientation: interface, viewportSize: size)
            return CGPoint(x: s.x / size.width, y: s.y / size.height).applying(display.inverted())
        }
        let ids = faces.map(\.identifier)
        let known = knownFaces
        let pixels = frame.capturedImage
        let labeler = labeler
        labeling = true
        Task { [weak self] in
            let vectors = await labeler.embeddings(pixels, orientation: orientation, centers: centers)
            guard let self else { return }
            self.labeling = false
            guard self.runID == token, !self.interrupted else { return }
            if self.labelsFaces {
                var labels = [UUID: String]()
                for (id, vector) in zip(ids, vectors) { labels[id] = Self.label(vector, known: known) }
                self.preview.labels = labels
                self.onLabels?(vectors.map { Self.debugEntry($0, known: known) })
            }
            if vectors.count == 1, let vector = vectors[0] { self.noteAppearance(vector, known: known) }
        }
    }

    private static func closest(_ vector: [Double], known: [(guest: DemoGuestBinding, embedding: [Double])])
        -> (guest: DemoGuestBinding, score: Double)? {
        known.map { ($0.guest, zip($0.embedding, vector).reduce(0.0) { $0 + $1.0 * $1.1 }) }.max { $0.1 < $1.1 }
    }

    private static func debugEntry(_ vector: [Double]?, known: [(guest: DemoGuestBinding, embedding: [Double])]) -> [String: Any] {
        guard let vector else { return ["label": "Face not clear", "matched": false] }
        guard let best = closest(vector, known: known) else { return ["label": "Unknown", "matched": false, "enrolledFaces": known.count] }
        let matched = best.score >= PortraitFaceMatcher.Result.threshold
        return ["label": label(vector, known: known), "matched": matched, "guestName": best.guest.guestName,
                "reference": best.guest.bookingReference, "score": best.score,
                "threshold": PortraitFaceMatcher.Result.threshold, "enrolledFaces": known.count]
    }

    private static func label(_ vector: [Double]?, known: [(guest: DemoGuestBinding, embedding: [Double])]) -> String {
        guard let vector else { return "Face not clear" }
        guard let best = closest(vector, known: known) else { return "Unknown" }
        let name = best.guest.guestName, score = String(format: "%.2f", best.score)
        return best.score >= PortraitFaceMatcher.Result.threshold ? "\(name) · \(score)" : "Unknown (closest \(name) · \(score))"
    }

    /// Two agreeing reads of one face name a returning guest, so the page offers their stay instead of check-in.
    /// Opening the stay still needs the live TrueDepth verification.
    private func noteAppearance(_ vector: [Double], known: [(guest: DemoGuestBinding, embedding: [Double])]) {
        guard let best = Self.closest(vector, known: known), best.score >= PortraitFaceMatcher.Result.threshold else {
            appearance = nil
            appearanceStreak = 0
            return
        }
        appearanceStreak = appearance == best.guest ? appearanceStreak + 1 : 1
        appearance = best.guest
        guard appearanceStreak >= 2, reported != .returning(best.guest),
              (try? SignedStayStore.attempts(for: best.guest).blocked) == false else { return }
        reported = .returning(best.guest)
        pending = nil
        onDecision(best.guest)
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
        preview.clear()
        resetImageEvidence()
        resetEmptyEvidence()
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

/// Runs the face model off the main thread, one frame at a time, and keeps it loaded between frames.
private actor FaceLabeler {
    private var matcher: PortraitFaceMatcher?

    func embeddings(_ pixels: CVPixelBuffer, orientation: CGImagePropertyOrientation, centers: [CGPoint]) -> [[Double]?] {
        if matcher == nil { matcher = try? PortraitFaceMatcher() }
        guard let matcher,
              let vectors = try? matcher.embeddings(livePixelBuffer: pixels, orientation: orientation, rawCenters: centers)
        else { return centers.map { _ in nil } }
        return vectors
    }
}
