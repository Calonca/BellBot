import ARKit
import AVFoundation
import ImageIO
import LocalAuthentication
import SwiftUI

enum GuestGateMode: Hashable {
    case enrolledGuest
    case selfieDemo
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
final class DepthScanner: NSObject, ObservableObject, @preconcurrency ARSessionDelegate {
    @Published private(set) var message = "Register the demo guest to begin."
    @Published private(set) var enrolled = false
    @Published private(set) var busy = false
    @Published private(set) var resetting = false
    @Published private(set) var recordUnavailable = false
    @Published private(set) var missingIssuer = false
    @Published private(set) var deskRequired = false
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
    private var record: SignedStayEnrollment?
    private var selfiePortrait: Data?
    private var selfieAttempts = IdentityAttempts()
    private var signedID: VerifiedHotelID?
    /// A demo stay from the web UI's Operator setup: the first scan enrolls the face with no ID portrait to compare.
    private var demoStay = false
    private var documentPortrait: Data?
    /// The portrait read from a scanned ID card (no hotel-signed ID): the live face is matched against it.
    private var scannedIDPortrait: Data?
    private var comparingPortrait = false
    private var session: ARSession?
    private var attempt = UUID()
    private var deadline: Task<Void, Never>?
    private var authenticate: ((DemoGuestBinding) -> Void)?
    private var samples = [DepthTemplate]()
    private var faceID: UUID?
    private var lastTimestamp: TimeInterval = 0

    #if BELLBOT_TEST_GUEST
    fileprivate var journey: GuestJourneyEvidence?
    #endif

    func load(_ mode: GuestGateMode = .enrolledGuest) {
        #if BELLBOT_TEST_GUEST
        journey = mode == .enrolledGuest ? GuestJourneyEvidence.arm() : nil
        #endif
        defer { loaded = true }
        startArrival()
    }

    private func startArrival() {
        #if BELLBOT_TEST_GUEST
        journey?.admit(nil)
        #endif
        checkedInGuest = nil
        selfiePortrait = nil
        selfieAttempts = IdentityAttempts()
        signedID = nil
        demoStay = false
        documentPortrait = nil
        scannedIDPortrait = nil
        record = nil
        enrolled = false
        deskRequired = false
        recordUnavailable = false
        missingIssuer = false
        message = "Find your booking to begin."
    }

    func startNewArrival() {
        guard loaded, !busy, !resetting else { return }
        startArrival()
    }

    func returning(_ guest: DemoGuestBinding) throws -> Bool {
        guard loaded, !busy, !resetting, checkedInGuest == nil else { return false }
        let attempts = try SignedStayStore.attempts(for: guest)
        if attempts.blocked {
            selectedAccount = guest
            checkedInGuest = guest
            deskRequired = true
            message = attempts.guestText
            return true
        }
        guard let active = try SignedStayStore.current(for: guest) else { return false }
        #if BELLBOT_TEST_GUEST
        journey?.admit(guest)
        #endif
        selectedAccount = guest
        checkedInGuest = guest
        record = active
        enrolled = true
        message = "Verify your enrolled face to open your stay."
        return true
    }

    /// "Try again" after a failed face match: clears the stay's attempts and reopens the verify step.
    func retryAfterFailure() throws {
        guard loaded, !busy, !resetting, let guest = checkedInGuest else { return }
        if selfiePortrait != nil {
            selfieAttempts = IdentityAttempts()
        } else {
            try SignedStayStore.clearAttempts(for: guest)
        }
        deskRequired = false
        recordUnavailable = false
        if selfiePortrait == nil, let active = try SignedStayStore.current(for: guest) {
            record = active
            enrolled = true
            message = "Let’s try again. Look straight at the iPad."
        } else if selfiePortrait != nil || demoStay || signedID != nil || scannedIDPortrait != nil {
            message = "Let’s try again. Look straight at the iPad."
        } else {
            startArrival()
        }
    }

    /// "Skip face check" after a failed match (demo): clears the stay's attempts and opens it without a face enrollment.
    func skipFaceCheck() throws -> DemoGuestBinding? {
        guard loaded, !busy, !resetting, let guest = checkedInGuest else { return nil }
        if selfiePortrait != nil {
            selfieAttempts = IdentityAttempts()
        } else {
            try SignedStayStore.clearAttempts(for: guest)
        }
        deskRequired = false
        recordUnavailable = false
        selfiePortrait = nil
        stop("Face check skipped.")
        return guest
    }

    /// Debug: start a fresh returning-guest verification for one enrolled guest, clearing their attempts first.
    func reverify(_ guest: DemoGuestBinding) throws -> Bool {
        guard loaded, !busy, !resetting else { return false }
        startArrival()
        try SignedStayStore.clearAttempts(for: guest)
        return try returning(guest)
    }

    func confirmSelfieDemo(portrait: Data) {
        guard loaded, !busy, checkedInGuest == nil, !portrait.isEmpty else { return }
        selfiePortrait = portrait
        checkedInGuest = SelfieDemoStay.reservation.binding
        message = "Follow the head turn to compare your live face with your selfie."
    }

    func confirmCheckIn(_ guest: DemoGuestBinding, id: VerifiedHotelID?, portrait: Data?, mode: GuestGateMode) {
        guard loaded, !busy, !resetting, !recordUnavailable, checkedInGuest == nil,
              (try? AppGuestDirectory.load().lookup(reference: guest.bookingReference)?.binding) == guest else { return }
        if mode == .enrolledGuest {
            guard let id, id.binding == guest, id.expiresAt > Date(),
                  id.issuerPublicKey == (try? SignedStayStore.issuer()) else { startArrival(); return }
            signedID = id
            documentPortrait = portrait
        }
        #if BELLBOT_TEST_GUEST
        journey?.admit(guest)
        #endif
        selectedAccount = guest
        checkedInGuest = guest
        message = "Match your live face to the signed portrait to enroll for this stay."
    }

    /// A booking checked with a scanned ID card (Apertus found it consistent) and no hotel-signed ID:
    /// enrollment matches the live face against the card's printed portrait.
    func confirmScannedID(_ guest: DemoGuestBinding, portrait: Data) {
        guard loaded, !busy, !resetting, !recordUnavailable, checkedInGuest == nil, !portrait.isEmpty,
              (try? AppGuestDirectory.load().lookup(reference: guest.bookingReference)?.binding) == guest else { return }
        scannedIDPortrait = portrait
        selectedAccount = guest
        checkedInGuest = guest
        message = "Match your live face to the portrait on your ID to enroll for this stay."
    }

    func confirmDemoStay(_ guest: DemoGuestBinding) {
        guard loaded, !busy, !resetting, !recordUnavailable, checkedInGuest == nil,
              AppGuestDirectory.demoStays[guest.bookingReference]?.binding == guest,
              (try? AppGuestDirectory.load().lookup(reference: guest.bookingReference)?.binding) == guest else { return }
        demoStay = true
        selectedAccount = guest
        checkedInGuest = guest
        message = "Demo stay: follow the head turn to enroll your face. No ID portrait is compared."
    }

    private func stayReady(for guest: DemoGuestBinding) throws -> Bool {
        let attempts = try SignedStayStore.attempts(for: guest)
        if attempts.blocked {
            deskRequired = true
            message = attempts.guestText
            return false
        }
        let key = try SignedStayStore.issuer()
        guard try SignedStayStore.current(for: guest)?.identifier == record?.identifier,
              record != nil || demoStay || scannedIDPortrait != nil || (signedID?.issuerPublicKey == key && signedID?.binding == guest &&
                                            (signedID?.expiresAt ?? .distantPast) > Date()) else {
            throw SignedStayStore.Failure.changed
        }
        return true
    }

    private func showRecordError(_ error: Error) {
        let failure = (error as? SignedStayStore.Failure) ?? .unavailable
        recordUnavailable = true
        missingIssuer = failure == .missingIssuer
        message = failure.localizedDescription
    }

    func retryGuestRecord() {
        guard !busy, !resetting else { return }
        guard missingIssuer, let guest = checkedInGuest else { startArrival(); return }
        do {
            let ready = try stayReady(for: guest)
            recordUnavailable = false
            missingIssuer = false
            if ready { message = "Hotel key ready. Start the face check when you are ready." }
        } catch {
            showRecordError(error)
        }
    }

    func begin(onAuthenticated: @escaping (DemoGuestBinding) -> Void) {
        guard !busy, !resetting, !recordUnavailable, !deskRequired, let guest = checkedInGuest else { return }
        guard ARFaceTrackingConfiguration.isSupported,
              AVCaptureDevice.default(.builtInTrueDepthCamera, for: .video, position: .front) != nil else {
            message = "This experience requires an iPhone or iPad with a front TrueDepth camera."
            return
        }
        let token = UUID()
        do {
            if selfiePortrait != nil {
                guard guest == SelfieDemoStay.reservation.binding else { return }
                try selfieAttempts.begin(token)
            } else {
                guard try stayReady(for: guest) else { return }
                try SignedStayStore.beginAttempt(for: guest, attempt: token)
            }
        } catch {
            showRecordError(error)
            return
        }
        busy = true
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
        resetTracking()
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
            self.finishFailedAttempt(.quality(lastInstruction))
        }
    }

    func stop(_ outcome: String) {
        attempt = UUID()
        comparingPortrait = false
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

    private func finishFailedAttempt(_ outcome: IdentityAttemptOutcome) {
        guard busy, let guest = checkedInGuest else { return }
        do {
            let result: IdentityAttempts
            if selfiePortrait != nil {
                try selfieAttempts.record(outcome, attempt: attempt)
                result = selfieAttempts
            } else {
                result = try SignedStayStore.record(for: guest, attempt: attempt, outcome: outcome)
            }
            deskRequired = result.blocked
            stop(result.guestText)
        } catch {
            recordUnavailable = true
            stop("The iPad could not save this scan. Unlock it or ask reception for help.")
        }
    }

    func pauseIfCapturing() {
        if session != nil { stop("Camera paused. Start a fresh scan.") }
    }

    private func resetTracking() {
        faceID = nil
        // A returning guest's TrueDepth check skips the head turn and goes straight to the depth samples.
        guide = HeadTurnGuide(skipTurn: record != nil)
        stage = guide.stage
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
                try SignedStayStore.erase(for: self.selectedAccount)
                try GuestTemplateStore.erase(for: self.selectedAccount)
                self.load()
            } catch {
                self.message = "Could not clear the guest record. Unlock the device and try again."
            }
        }
    }

    func session(_ session: ARSession, didUpdate frame: ARFrame) {
        guard session === self.session, busy, !comparingPortrait else { return }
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
            if samples.count == 12 { finish(frame: frame, face: face) }
        }
    }

    private func finish(frame: ARFrame, face: ARFaceAnchor) {
        guard let guest = checkedInGuest else { stop("Complete guest check-in first."); return }
        if let record {
            do {
                guard let current = try SignedStayStore.current(for: guest), current.identifier == record.identifier else {
                    throw SignedStayStore.Failure.changed
                }
                try current.verifyReturn(samples: samples, guest: guest, trustedKey: SignedStayStore.issuer())
                try SignedStayStore.record(for: guest, attempt: attempt, outcome: .matched)
                rememberAppearance(of: guest, frame: frame, face: face)
                let completion = authenticate
                stop("Guest verified.")
                #if BELLBOT_TEST_GUEST
                GuestJourneyEvidence.authenticated(journey, guest: guest, proof: .returningGuestVerified) { completion?(guest) }
                #else
                completion?(guest)
                #endif
            } catch SignedArrivalError.depthMismatch {
                finishFailedAttempt(.noMatch)
            } catch SignedArrivalError.inconsistentDepth {
                finishFailedAttempt(.quality("Hold still so the depth samples agree."))
            } catch {
                stop("The stay could not be verified. Start a fresh check-in.")
            }
            return
        }

        if demoStay, record == nil, signedID == nil, selfiePortrait == nil, scannedIDPortrait == nil {
            do {
                let stay = try SignedArrivalProof.enrollDemo(guest: guest, samples: samples, trustedKey: SignedStayStore.issuer())
                try SignedStayStore.record(for: guest, attempt: attempt, outcome: .matched, enrolling: stay)
                rememberAppearance(of: guest, frame: frame, face: face)
                let completion = authenticate
                stop("Demo guest enrolled. Guest checked in.")
                demoStay = false
                enrolled = true
                record = stay
                completion?(guest)
            } catch SignedArrivalError.inconsistentDepth {
                finishFailedAttempt(.quality("Hold still after the head turn so the depth samples agree."))
            } catch {
                stop("The demo stay could not be enrolled. Start a fresh check-in.")
            }
            return
        }

        let id = signedID
        guard let portrait = id?.portraitJPEG ?? selfiePortrait ?? scannedIDPortrait, let projection = feed.projection(frame: frame, face: face) else {
            stop("The signed portrait or camera view is unavailable. Start a fresh scan.")
            return
        }
        let token = attempt
        comparingPortrait = true
        deadline?.cancel()
        session?.delegate = nil
        session?.pause()
        message = "Comparing your live face with the ID portrait on this iPad…"
        let image = frame.capturedImage
        let captured = samples
        let scannedPortrait = documentPortrait
        Task { [weak self] in
            do {
                let result = try await Task.detached(priority: .userInitiated) {
                    try PortraitFaceMatcher().compare(portraitData: portrait, livePixelBuffer: image,
                                                      orientation: projection.orientation, expectedRawFaceCenter: projection.center,
                                                      documentPortrait: scannedPortrait)
                }.value
                guard let self, self.attempt == token, self.busy else { return }
                guard result.isMatch else {
                    self.finishFailedAttempt(result.isMismatch ? .noMatch : .quality("The photos were too close to call. Face the camera in even light."))
                    return
                }
                if id == nil, self.scannedIDPortrait != nil {
                    let stay = try SignedArrivalProof.enrollDemo(guest: guest, samples: captured, trustedKey: SignedStayStore.issuer())
                    try SignedStayStore.record(for: guest, attempt: token, outcome: .matched, enrolling: stay)
                    self.rememberAppearance(of: guest, image: image, projection: projection)
                    let completion = self.authenticate
                    self.stop("ID portrait matched. Guest checked in.")
                    self.scannedIDPortrait = nil
                    self.demoStay = false
                    self.enrolled = true
                    self.record = stay
                    completion?(guest)
                    return
                }
                guard let id else {
                    guard guest == SelfieDemoStay.reservation.binding, self.selfiePortrait != nil else { return }
                    try self.selfieAttempts.record(.matched, attempt: token)
                    let completion = self.authenticate
                    self.stop("Selfie matched. Your demo stay is open.")
                    self.selfiePortrait = nil
                    completion?(guest)
                    return
                }
                let stay = try SignedArrivalProof.enroll(id: id, guest: guest, samples: captured,
                                                        portraitMatch: result.isMatch, trustedKey: SignedStayStore.issuer())
                try SignedStayStore.record(for: guest, attempt: token, outcome: .matched, enrolling: stay)
                self.rememberAppearance(of: guest, image: image, projection: projection)
                let completion = self.authenticate
                self.stop("Signed portrait matched. Guest checked in.")
                self.signedID = nil
                self.documentPortrait = nil
                self.enrolled = true
                self.record = stay
                #if BELLBOT_TEST_GUEST
                GuestJourneyEvidence.authenticated(self.journey, guest: guest, proof: .signedPortraitEnrolled) { completion?(guest) }
                #else
                completion?(guest)
                #endif
            } catch {
                guard let self, self.attempt == token, self.busy else { return }
                if let issue = error as? PortraitFaceMatcher.Failure, issue.isQualityFailure {
                    self.finishFailedAttempt(.quality(issue.localizedDescription))
                } else if error as? SignedArrivalError == .inconsistentDepth {
                    self.finishFailedAttempt(.quality("Hold still after the head turn so the depth samples agree."))
                } else {
                    self.stop("Face verification could not finish. Try a fresh scan or ask reception for help.")
                }
            }
        }
    }

    /// After a verified scan, keep what the guest looks like so the lobby camera's debug view can name them.
    private func rememberAppearance(of guest: DemoGuestBinding, frame: ARFrame, face: ARFaceAnchor) {
        guard let projection = feed.projection(frame: frame, face: face) else { return }
        rememberAppearance(of: guest, image: frame.capturedImage, projection: projection)
    }

    private func rememberAppearance(of guest: DemoGuestBinding, image: CVPixelBuffer,
                                    projection: (orientation: CGImagePropertyOrientation, center: CGPoint)) {
        Task {
            let vector = await Task.detached(priority: .utility) {
                try? PortraitFaceMatcher().liveEmbedding(livePixelBuffer: image, orientation: projection.orientation,
                                                         expectedRawFaceCenter: projection.center)
            }.value
            guard let vector else { return }
            try? SignedStayStore.rememberAppearance(vector, for: guest)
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
    var onStartSelfie: () -> Void = {}
    var onCancelSelfie: () -> Void = {}
    let onAuthenticated: (DemoGuestBinding) -> Void
    @StateObject private var scanner = DepthScanner()
    @State private var showingHotelSetup = false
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
            } else if mode == .selfieDemo && scanner.checkedInGuest == nil {
                SelfieSpecimenArrivalView(engine: engine, onConfirm: scanner.confirmSelfieDemo, onCancel: onCancelSelfie)
            } else if !scanner.recordUnavailable && scanner.checkedInGuest == nil {
                PassportCheckInView(engine: engine, onConfirm: { scanner.confirmCheckIn($0, id: $1, portrait: $2, mode: mode) },
                                    onReturn: scanner.returning, testFixturesAllowed: mode.allowsTestFixtures, onStartSelfie: onStartSelfie)
                    #if BELLBOT_TEST_GUEST
                    .environment(\.guestJourney, scanner.journey)
                    #endif
            } else {
                welcomeView
            }
        }
        .sheet(isPresented: $showingHotelSetup) {
            ModelSelectionSetup(engine: engine) { showingHotelSetup = false }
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
                Text(mode == .selfieDemo ? "Demo face check" : scanner.deskRequired ? "Please visit reception" : scanner.missingIssuer ? "Hotel key required" : scanner.recordUnavailable ? "Guest record unavailable" : (scanner.enrolled ? "Verify your stay" : "Guest enrollment"))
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
                case .selfieDemo:
                    Text(scanner.message)
                    if !scanner.deskRequired && !scanner.recordUnavailable {
                        Button("Start face check") { scanner.begin(onAuthenticated: onAuthenticated) }
                            .buttonStyle(.borderedProminent).accessibilityIdentifier("selfieFaceCheck")
                    }
                    Button("End demo", action: onCancelSelfie)
                case .enrolledGuest:
                    enrollmentControls
                }
                DefaultModelProgressLine()
            }
            .frame(maxWidth: typeSize.isAccessibilitySize ? 720 : 460, alignment: .leading)
            .padding(28)
            .frame(maxWidth: .infinity)
        }
    }

    @ViewBuilder
    private var enrollmentControls: some View {
        if !scanner.recordUnavailable, !scanner.deskRequired, let guest = scanner.checkedInGuest {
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
            if scanner.missingIssuer {
                Button("Open hotel key setup") { showingHotelSetup = true }
            }
            Button("Retry guest record") { scanner.retryGuestRecord() }
        } else if !scanner.deskRequired {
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
        Text("The first scan matches your face to the signed ID photo. For return visits, the iPad checks a face-shape template in its Keychain. Access expires with the ID. Camera images stay in memory. The device owner can clear the enrollment.")
            .font(.footnote)
            .foregroundStyle(.primary)
        Text("Demo matching can accept another person or reject the guest. It opens a sample stay on this device.")
            .font(.footnote)
            .foregroundStyle(.primary)
        Button("Check in another guest") { scanner.startNewArrival() }
            .buttonStyle(.bordered)
            .disabled(scanner.busy || scanner.resetting)
        if scanner.enrolled || scanner.recordUnavailable || scanner.deskRequired {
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
                    Text(mode == .selfieDemo || scanner.enrolled ? "Verify your face" : "Enroll your face")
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
