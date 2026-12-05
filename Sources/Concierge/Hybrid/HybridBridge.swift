#if canImport(UIKit) && canImport(WebKit)
import AVFoundation
import Combine
import SwiftUI
import UIKit
@preconcurrency import WebKit

struct HybridFailure: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

/// Answers `window.bellbotNative` calls from the bundled page with the app's existing services.
/// Everything runs on the main actor. Only results, prompts and state cross into the page:
/// never face templates, depth data, camera frames, portraits, keys or tokens.
@MainActor
final class HybridBridge: NSObject, ObservableObject, @preconcurrency WKScriptMessageHandlerWithReply, @preconcurrency WKNavigationDelegate {
    enum Panel: String, Identifiable {
        case operatorSetup, modelTest, voiceModels
        var id: String { rawValue }
    }
    @Published var panel: Panel? { didSet { reconcileKioskWatch() } }
    @Published var routeDestination: BaselStop? { didSet { reconcileKioskWatch() } }
    @Published private(set) var previewRect: HybridPreviewRect?
    @Published private(set) var debugPreviewRect: HybridPreviewRect?
    @Published private(set) var debugPreviewLive = false
    @Published var alert: String?
    let scanner = DepthScanner()
    let lobby = HybridLobbyRelay()
    let engine: ApertusEngine
    private let arrival: HybridArrival
    private weak var webView: WKWebView?
    private var observers = Set<AnyCancellable>()
    private var gatePending = false
    private var reloadOnReturn = false
    private var needsPageReload = false
    private var cancelSelfie: (() -> Void)?
    private var kioskRequested = false
    private var kioskCheckIn = false
    private var kioskPageReady = false
    private var foreground = UIApplication.shared.applicationState == .active
    private var originalIdleTimer: Bool?
    private var kioskHolds = 0
    private var kioskStatus = "paused"
    private var debugStatus = "paused"
    private var debugFaces = 0
    var debugFeed: ScanPreviewFeed { kioskWatcher.preview }
    private lazy var kioskWatcher: KioskFaceWatcher = {
        let watcher = KioskFaceWatcher(onFrameState: { [weak self] state, count in
            self?.updateDebugState(state, faces: count)
        }, onDecision: { [weak self] guest in
            self?.handleVisitor(guest)
        }, onDeparture: { [weak self] in
            self?.handleDeparture()
        }, onStatus: { [weak self] state in
            // Only a watching camera can say nobody is there; otherwise the face gate stands aside.
            if state != "watching" { SpeechGate.facePresent = nil }
            self?.kioskStatus = state
            self?.updateDebugState(state == "watching" ? "starting" : state, faces: 0)
            self?.emit("kiosk.status", ["state": state])
        })
        watcher.onPresence = { [weak self] present, faces in self?.handlePresence(present, faces: faces) }
        watcher.onFaceInView = { [weak self] inView in
            guard let self, self.mayWatch else { return }
            self.emit("face.inView", ["inView": inView])
        }
        return watcher
    }()

    private var store: ReservationStore?
    private var sessionGuest: DemoGuestBinding?
    /// A visitor (not checked in, no stay) talking with BellBot before check-in: the chat and the microphone run,
    /// stay.* and keys refuse because there is no store. "I'd like to check in" moves the page into voice check-in.
    private var visitorSession = false
    private var hasSession: Bool { store != nil || visitorSession }
    /// The last session.opened payload, re-sent with restored: true when the page reloads mid-session.
    private var openedPayload: [String: Any]?
    /// Room keys issued per booking this run (newest first): the last valid one is invalidated by the next.
    private var issuedKeys = [String: [(keyId: String, room: String, reason: String, issuedAt: Date, valid: Bool)]]()
    private var disposableDirectory: URL?
    var localOnly: Bool { disposableDirectory != nil }
    private var proposals = [String: ReservationProposal]()
    private(set) var selection = BellBotModel.localDefault
    /// Set only when the operator picks a model in the web UI; until then the session follows
    /// `DefaultModels.selection`, so a finished download switches the concierge by itself.
    private var choseModel = false
    private var cancelRunning: (() -> Void)?
    private var inferenceID: UUID?
    private var voice: WayfinderVoice?
    private var voiceObserver: AnyCancellable?
    /// The check-in prompts speak through the conversation's own voice: one audio engine in the app, so two
    /// voices never fight over the session (avfaudio 'nope'). Set while a prompt is the voice's current line.
    private var arrivalPromptActive = false
    private var scanPromptTask: Task<Void, Never>?

    init(engine: ApertusEngine) {
        self.engine = engine
        arrival = HybridArrival(engine: engine)
        super.init()
        lobby.forward = { [weak self] event in self?.emit("lobby.event", event) }
        arrival.onChange = { [weak self] in self?.emitArrival() }
        DefaultModelDownloads.shared.onChange = { [weak self] in
            guard let self else { return }
            let followed = self.followDefaultModel()
            self.emit("models.downloads", self.defaultModelDownloads())
            // The page reads the selected model from here, so a switch has to reach it too.
            if followed { self.emit("models.state", self.models()) }
        }
        scanner.objectWillChange.sink { [weak self] _ in self?.scheduleGateState() }.store(in: &observers)
        // The guest voice's download is part of models.downloads ("voice downloading"). @Published sends
        // before the change, so the row is read on the next main-queue turn.
        ModelDownloader.shared.$states.receive(on: DispatchQueue.main)
            .sink { [weak self] _ in
                guard let self else { return }
                self.emit("models.downloads", self.defaultModelDownloads())
            }
            .store(in: &observers)
        WayfinderRouter.report = { [weak self] detail in
            print("[route]", detail)
            Task { @MainActor in self?.emit("debug.route", ["detail": detail]) }
        }
        MemoryDiagnostics.onReport = { [weak self] detail in
            Task { @MainActor in
                guard let self else { return }
                let summary = MemoryDiagnostics.shortSummary()
                self.emit("debug.memory", ["detail": detail, "summary": summary])
                self.emit("models.state", self.models())
            }
        }
        kioskWatcher.onLabels = { [weak self] faces in
            guard let self, self.kioskPageReady else { return }
            self.emit("face.debugLabels", ["faces": faces])
        }
        // Voice input is unavailable until Parakeet is ready. Only the few status changes are sent: a voice.state
        // marks the chat as active, so download progress stays in models.downloads.
        ParakeetSpeech.onChange = { [weak self] in
            guard let self else { return }
            self.emit("voice.state", self.voiceStatus())
        }
        scanner.load()
        // The conversation's audio engine starts now, before the local 8B takes its memory, and keeps running.
        ApertusEngine.prepareAudio = { [weak self] in _ = self?.currentVoice() }
        DispatchQueue.main.async { [weak self] in _ = self?.currentVoice() }
    }

    func attach(_ view: WKWebView) {
        webView = view
        lobby.webView = view
        loadLobby(in: view)
    }

    private func loadLobby(in view: WKWebView) {
        guard let index = HybridBundle.index else { return }
        // WebKit checks the file URL against the granted path before resolving iPadOS's /var alias.
        let root = index.deletingLastPathComponent().deletingLastPathComponent()
        needsPageReload = false
        view.loadFileURL(index, allowingReadAccessTo: root)
    }

    func webViewWebContentProcessDidTerminate(_ view: WKWebView) {
        guard view === webView else { return }
        needsPageReload = true
        releaseKioskPage()
        endSession()
        if UIApplication.shared.applicationState == .active { loadLobby(in: view) }
    }

    func shutdown() {
        releaseKioskPage()
        scanner.stop("Scan ended.")
        endSession()
    }

    private func releaseKioskPage() {
        debugPreviewRect = nil
        kioskWatcher.labelsFaces = false
        kioskRequested = false
        kioskCheckIn = false
        kioskPageReady = false
        reconcileKioskWatch()
    }

    private func updateDebugState(_ status: String, faces: Int) {
        let statusChanged = status != debugStatus
        guard statusChanged || faces != debugFaces else { return }
        debugStatus = status
        debugFaces = faces
        let showPreview = status == "live" || status == "noImage"
        if debugPreviewLive != showPreview { debugPreviewLive = showPreview }
        if kioskPageReady && (statusChanged || debugPreviewRect != nil) {
            emit("face.debugState", ["status": status, "faces": faces])
        }
    }

    private var mayWatch: Bool {
        guard kioskRequested, kioskPageReady, foreground, kioskHolds == 0, panel == nil, routeDestination == nil,
              cancelSelfie == nil, scanner.loaded, !scanner.busy, !scanner.resetting else { return false }
        return true
    }

    private func reconcileKioskWatch() {
        if kioskPageReady && foreground {
            if originalIdleTimer == nil {
                originalIdleTimer = UIApplication.shared.isIdleTimerDisabled
                UIApplication.shared.isIdleTimerDisabled = true
            }
        } else if let originalIdleTimer {
            UIApplication.shared.isIdleTimerDisabled = originalIdleTimer
            self.originalIdleTimer = nil
        }
        if mayWatch { kioskWatcher.start() } else { kioskWatcher.stop() }
    }

    private func handleVisitor(_ guest: DemoGuestBinding?) {
        guard mayWatch, UIApplication.shared.applicationState == .active else { return }
        // On the check-in screens only an enrolled guest who has not started a booking is recognized
        // (the page then shows "Hello <name>, sign back in"); an unknown face never interrupts check-in.
        if kioskCheckIn && (guest == nil || arrival.hasBooking) { return }
        if let guest, guest == sessionGuest || guest == scanner.checkedInGuest { return }
        endSession()
        // Passive recognition chooses a screen. Opening a stay still requires explicit live verification.
        let returning = guest.flatMap { try? scanner.returning($0) } ?? false
        emit("gate.state", gateState())
        emitArrival()
        kioskWatcher.setDepartureArmed(true)
        // The recognized guest's name, for the page's "Hello <name>, sign back in" sign.
        var arrival: [String: Any] = ["known": returning]
        if returning, let guest { arrival["guestName"] = guest.guestName }
        emit("kiosk.arrival", arrival)
    }

    /// Presence, not identity: a face at the kiosk arms the microphone into standby and its departure
    /// lets the standby clock close it. Nothing here ends a stay.
    private func handlePresence(_ present: Bool, faces: Int) {
        SpeechGate.facePresent = present
        guard mayWatch else { return }
        emit("presence.state", ["present": present, "faces": faces])
        guard let voice else { return }
        if present {
            // The page owes a session (a stay or a visitor chat) before the microphone opens.
            guard hasSession else { return }
            try? voice.arm()
        } else if voice.state == .standby {
            // Standby is by definition a guest who has not started a turn, so closing it here cannot cut
            // a sentence. A recording or a reply is left alone and runs out its own clock.
            voice.stop()
        }
    }

    /// A lost presence no longer ends the stay: the page closes the session itself with `session.end`.
    /// Without a stay open the check-in flow still resets exactly as before.
    private func handleDeparture() {
        guard mayWatch, UIApplication.shared.applicationState == .active else { return }
        if store == nil { endSession() }
        emit("gate.state", gateState())
        emitArrival()
        emit("kiosk.departure", [String: Any]())
    }

    // MARK: Transport

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
        guard message.webView === webView, message.frameInfo.isMainFrame,
              message.frameInfo.securityOrigin.protocol == "file",
              HybridBundle.same(message.frameInfo.request.url, HybridBundle.index),
              let body = message.body as? [String: Any], let method = body["method"] as? String else {
            replyHandler(["ok": false, "error": "This request is not allowed."], nil)
            return
        }
        let args = body["args"] as? [String: Any] ?? [:]
        Task { @MainActor in
            do {
                let result = try await self.handle(method, args) ?? NSNull()
                guard JSONSerialization.isValidJSONObject(["result": result]) else { throw HybridFailure("The iPad could not finish this step.") }
                replyHandler(["ok": true, "result": result], nil)
            } catch {
                replyHandler(["ok": false, "error": error.localizedDescription], nil)
                Self.logFailure(method, error)
            }
        }
    }

    /// Sends `window.__bellbotNativeEvent(name, payload)`; the payload goes in as a JSON string argument, never as script source.
    func emit(_ name: String, _ payload: Any) {
        guard let webView, let data = try? JSONSerialization.data(withJSONObject: ["p": payload]),
              let json = String(data: data, encoding: .utf8) else { return }
        webView.callAsyncJavaScript("if (window.__bellbotNativeEvent) window.__bellbotNativeEvent(name, JSON.parse(payload).p);",
                                    arguments: ["name": name, "payload": json], in: nil, in: .page, completionHandler: nil)
    }

    // Only the bundled files load; no remote content, no other schemes.
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        let url = navigationAction.request.url
        let allowed = HybridBundle.isBundled(url) || url?.absoluteString == "about:blank" || url?.absoluteString == "about:srcdoc"
        decisionHandler(allowed ? .allow : .cancel)
    }

    /// A check-in prompt: the conversation's voice says it and does not hold the microphone open after it.
    /// avfaudio 'nope': iOS will not start an audio engine while the 8B holds its memory. Unload the model (it
    /// reloads on the next question), then try the audio once more.
    private func withAudioRetry(_ operation: () async throws -> Void) async throws {
        do {
            try await operation()
        } catch let error as NSError where error.domain == "com.apple.coreaudio.avfaudio" && error.code == 1852797029 {
            Self.logFailure("audio.retryAfterUnload", error)
            await engine.unload()
            try await operation()
        }
    }

    private func speakArrivalPrompt(_ text: String) async throws {
        let voice = currentVoice()
        voice.nextSpeakIsPrompt = true
        arrivalPromptActive = true
        defer { if voice.state != .speaking && voice.state != .preparingSpeech { arrivalPromptActive = false } }
        try await withAudioRetry { try await voice.speak(text) }
    }

    private func stopArrivalPrompt() {
        scanPromptTask?.cancel()
        scanPromptTask = nil
        if arrivalPromptActive {
            arrivalPromptActive = false
            voice?.stop()
        }
    }

    // MARK: ID card test (operator setup): one side, Vision OCR, local Apertus 8B. Nothing leaves the iPad.

    private func idTestScan(_ args: [String: Any]) async throws -> [String: Any] {
        let outcome = await HybridDocumentCamera.capture(over: try presenter()) { _ in }
        switch outcome {
        case .cancelled: return ["status": "cancelled"]
        case let .failed(message, _): throw HybridFailure(message)
        case let .read(record, portrait):
            let passport = DemoPassport(mrz: record)
            let expectedName = (args["guestName"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let expectedEnding = (args["documentEnding"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let booking = DemoCheckInBooking(guestName: expectedName.isEmpty ? record.guestName : expectedName,
                                             documentEnding: expectedEnding.isEmpty ? record.documentEnding : expectedEnding)
            var result: [String: Any] = ["status": "read", "guestName": record.guestName, "documentEnding": record.documentEnding,
                                         "portrait": !portrait.isEmpty, "expectedName": booking.guestName,
                                         "expectedEnding": booking.documentEnding]
            emit("idtest.read", result)
            let started = ProcessInfo.processInfo.systemUptime
            do {
                let assessment = try await engine.assessCheckIn(passport: passport, booking: booking)
                result["verdict"] = assessment.verdict.rawValue
                result["issues"] = assessment.issues.map(\.rawValue)
                result["question"] = assessment.question
            } catch let failure as ApertusEngine.Failure {
                switch failure {
                case .missingEightB, .wrongEightB, .missingModel:
                    result["modelError"] = "Install the offline Apertus v1.5 8B model in Operator setup, then retry."
                default: result["modelError"] = failure.localizedDescription
                }
            } catch {
                result["modelError"] = "The on-device check could not finish. Retry."
            }
            result["seconds"] = ProcessInfo.processInfo.systemUptime - started
            return result
        }
    }

    // MARK: Methods

    private func handle(_ method: String, _ args: [String: Any]) async throws -> Any? {
        let holdsWatcher = ["face.begin", "arrival.startSelfie", "arrival.scanID", "arrival.lookup", "arrival.useDemoStay",
                            "arrival.chooseSignedID", "arrival.presentStagedID", "arrival.confirm",
                            "gate.erase", "session.openSample", "idtest.scan"].contains(method)
        if holdsWatcher { kioskHolds += 1; reconcileKioskWatch() }
        defer { if holdsWatcher { kioskHolds -= 1; reconcileKioskWatch() } }
        switch method {
        case "kiosk.watch":
            let checkIn = args["checkIn"] as? Bool == true
            if checkIn && !kioskCheckIn { kioskWatcher.setDepartureArmed(true) }
            kioskCheckIn = checkIn
            kioskPageReady = true
            kioskRequested = args["enabled"] as? Bool == true
            reconcileKioskWatch()
            emit("kiosk.status", ["state": kioskStatus])
            return ["state": kioskStatus]
        case "app.info":
            return ["backend": "native", "localOnly": false, "forcedOffline": BellBotModel.forcedOffline,
                    "version": Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "",
                    "openTablet": ProcessInfo.processInfo.environment["CONCIERGE_FLOW_CHECK"] != nil,
                    // The page opens a visitor chat (session.openVisitor) when a face arrives, so the guest can
                    // talk before check-in and say "I'd like to check in".
                    "visitorChat": true,
                    // The hosted server (live Google Maps, area answers); the page calls it through server.post.
                    "server": HotelServer.configured() != nil && !localOnly && !BellBotModel.forcedOffline] as [String: Any]
        case "server.post":
            guard !localOnly, !BellBotModel.forcedOffline, let server = HotelServer.configured() else {
                throw HybridFailure("The BellBot server is not configured on this iPad.")
            }
            return try await server.post(string(args["path"]), body: args["body"] as? [String: Any] ?? [:])
        case "gate.load": return gateState()
        case "gate.retry":
            scanner.retryGuestRecord()
            if scanner.checkedInGuest == nil { arrival.startOver() }
            return nil
        case "gate.startNewArrival": scanner.startNewArrival(); arrival.startOver(); return nil
        case "gate.erase": scanner.erase(); return nil
        case "face.begin":
            scanner.begin { [weak self] guest in self?.openStay(guest) }
            while scanner.busy { try? await Task.sleep(for: .milliseconds(200)) }
            return nil
        case "face.cancel": scanner.stop("Scan cancelled. Access stays locked."); return nil
        case "gate.retryFace":
            try scanner.retryAfterFailure()
            if scanner.checkedInGuest == nil { arrival.startOver() }
            emit("gate.state", gateState())
            return gateState()
        case "face.skip":
            guard let guest = try scanner.skipFaceCheck() else { throw HybridFailure("There is no stay to open. Start the check-in again.") }
            openStay(guest)
            emit("gate.state", gateState())
            return nil
        case "debug.guests": return debugGuests()
        case "debug.reverify":
            let reference = string(args["reference"])
            guard let booking = try AppGuestDirectory.load().lookup(reference: reference) else {
                throw HybridFailure("No booking \(reference) on this iPad.")
            }
            guard !scanner.busy else { throw HybridFailure("A face scan is running. Cancel it first.") }
            endSession()
            arrival.startOver()
            let returning = try scanner.reverify(booking.binding)
            emit("gate.state", gateState())
            emitArrival()
            guard returning else { throw HybridFailure("\(booking.guestName) has no current face enrollment on this iPad. Check them in first.") }
            return ["returning": true]
        // Open voices only: the prompt is spoken by the Kokoro guest voice once it has downloaded, never by
        // the system voice. Until then it stays on screen; the page asks again on each models.downloads.
        case "arrival.promptAvailable": return VoiceBenchWorker.hasInstalledGuestVoice
        case "arrival.speakPrompt":
            guard store == nil, !scanner.busy, UIApplication.shared.applicationState == .active,
                  VoiceBenchWorker.hasInstalledGuestVoice else { return false }
            stopArrivalPrompt()
            try await speakArrivalPrompt(string(args["text"]))
            return true
        case "arrival.stopPrompt": stopArrivalPrompt(); return nil
        // TODO: recognize the person in front of the robot (Vision face detection + SFace embedding compared
        // with the enrolled guests' stay records, preview at args["rect"]). Until then the page keeps the
        // booking reference and ID scan as the ways in.
        case "face.recognize": return ["status": "unavailable", "message": "Face recognition is not set up on this iPad yet."]
        case "face.recognizeStop": return nil
        case "face.openRecognized": throw HybridFailure("Face recognition is not set up on this iPad yet.") // TODO with face.recognize
        case "face.preview", "face.debugPreview":
            var rect: HybridPreviewRect?
            if let r = args["rect"] as? [String: Any], let x = number(r["x"]), let y = number(r["y"]),
               let w = number(r["width"]), let h = number(r["height"]), w > 0, h > 0 {
                rect = HybridPreviewRect(x: x, y: y, width: w, height: h, radius: number(r["radius"]) ?? 0)
            }
            if method == "face.debugPreview" {
                debugPreviewRect = rect
                kioskWatcher.labelsFaces = rect != nil
                let state: [String: Any] = ["status": debugStatus, "faces": debugFaces]
                if rect != nil { emit("face.debugState", state) }
                return state
            }
            previewRect = rect
            return nil
        case "arrival.startSelfie": return try await startSelfie()
        case "idtest.scan": return try await idTestScan(args)
        case "arrival.lookup": return ["returning": try arrival.lookup(string(args["reference"]), scanner: scanner)]
        case "arrival.scanID":
            let spoken = args["spokenGuidance"] as? Bool == true
            // The guest talks through the check-in: the edge guide takes the photo once the card is steady.
            let autoCapture = args["autoCapture"] as? Bool == true
            defer { stopArrivalPrompt() }
            return try await arrival.scanID(scanner: scanner, presenter: presenter(), autoCapture: autoCapture) { [weak self] text in
                guard spoken, let self else { return }
                self.stopArrivalPrompt()
                self.scanPromptTask = Task {
                    guard !Task.isCancelled else { return }
                    try? await self.speakArrivalPrompt(text)
                }
            }
        // Demo guests (js/demo-guests.js keeps them; BRIDGE.md "Demo guests").
        case "arrival.useDemoStay": return ["returning": try arrival.useDemoStay(args, scanner: scanner)]
        case "arrival.acceptDemoID": try arrival.acceptDemoID(args); return ["status": "accepted"]
        case "demo.addGuest": _ = try HybridArrival.registerDemoStay(args); return nil
        case "arrival.forgetDemoStay": try forgetDemoStay(string(args["reference"])); return nil
        case "demo.load": return (try? String(contentsOf: demoFile(), encoding: .utf8)) ?? ""
        case "demo.save":
            let state = string(args["state"])
            guard state.utf8.count <= 262_144 else { throw HybridFailure("Too many demo guests to save.") }
            do { try Data(state.utf8).write(to: demoFile(), options: [.atomic, .completeFileProtection]) }
            catch { throw HybridFailure("The demo guests could not be saved. Unlock the iPad and try again.") }
            return nil
        case "arrival.chooseSignedID": return try await arrival.chooseSignedID(presenter: presenter())
        case "arrival.presentStagedID": try arrival.importID(DemoIDImport.staged("bellbot-demo-guest.bellbotid")); return ["status": "accepted"]
        case "arrival.rescan": arrival.rescan(); return nil
        case "arrival.startOver": arrival.startOver(); return nil
        case "arrival.confirm":
            guard UIApplication.shared.applicationState == .active else { return nil }
            if let demo = arrival.confirmDemo() {
                scanner.confirmDemoStay(demo)
                arrival.rescan()
                return nil
            }
            let (binding, id, portrait) = try arrival.confirm()
            if id == nil, let portrait {
                scanner.confirmScannedID(binding, portrait: portrait) // scanned ID card: face matched to its portrait
            } else {
                scanner.confirmCheckIn(binding, id: id, portrait: portrait, mode: .enrolledGuest)
            }
            arrival.rescan()
            return nil
        case "session.openSample":
            try openDisposableStay(.sample, sampleChat: true)
            return nil
        case "session.openVisitor":
            try openVisitor()
            return nil
        case "session.end": endSession(); return nil
        // A reload in the middle of a session (the stay or visitor chat is still open here): the page reopens it.
        case "conversation.restorable":
            guard hasSession, openedPayload != nil else { return NSNull() }
            return ["id": "native", "visitor": visitorSession, "reference": sessionGuest?.bookingReference ?? ""]
        case "session.restore":
            guard hasSession, var payload = openedPayload else { return false }
            if store != nil, let snap = try? snapshot() { payload["snapshot"] = snap }
            payload["restored"] = true
            emit("session.opened", payload)
            return true
        // The bookings the voice check-in can find by name (and Operator setup lists).
        case "operator.demoGuests":
            return try AppGuestDirectory.load().all.map { r -> [String: Any] in
                ["reference": r.reference, "guestName": r.guestName, "room": r.room, "nights": r.nights, "language": "en",
                 "demo": AppGuestDirectory.demoStays[r.reference] != nil, "enrolled": false]
            }
        case "keys.issue": return try issueKey(args)
        // The ready bar: speech recognition and the Mini model ship in the app; the guest voice downloads; the
        // microphone needs permission.
        case "ready.status":
            let permission = AVAudioApplication.shared.recordPermission
            return ["speech": true, "voice": VoiceBenchWorker.hasInstalledGuestVoice, "audio": true, "model": true,
                    "mic": permission == .granted,
                    "micError": permission == .denied ? "The microphone is off for BellBot. Turn it on in Settings." : ""]
        case "stay.snapshot": return try snapshot()
        case "stay.propose": return try propose(args)
        case "stay.confirm":
            guard let store, let proposal = proposals[string(args["id"])] else { throw ReservationError.staleProposal }
            proposals.removeAll()
            try store.confirm(proposal)
            return try snapshot()
        case "models.list": return models()
        case "models.downloads": return defaultModelDownloads()
        case "models.select":
            if let model = model(string(args["id"])) {
                selection = model
                choseModel = true
            }
            return nil
        case "models.refresh":
            guard !localOnly else { return models() }
            await BellBotCatalog.shared.refresh()
            let state = models()
            emit("models.state", state)
            return state
        case "concierge.route": return try await route(args)
        case "concierge.isMaps": return try await isMaps(args)
        case "concierge.classify": return try await classify(args)
        case "concierge.cancel": cancelInference(); return nil
        case "voice.status": return voiceStatus()
        case "voice.start":
            arrivalPromptActive = false
            try await withAudioRetry { try await self.currentVoice().startRecording { [weak self] in
                self?.emit("voice.endpoint", ["state": "recorded"])
            } }
            return nil
        case "voice.finish":
            let voice = currentVoice()
            let text = try await voice.finishRecording()
            return ["text": text, "language": voice.guestLanguage.rawValue]
        case "voice.speak":
            arrivalPromptActive = false
            let voice = currentVoice()
            let text = string(args["text"])
            try await withAudioRetry { try await voice.speak(text) }
            // Resolves when the reply stops. A guest who interrupts is already in their own turn, and
            // that turn ends with its own `voice.endpoint`, so this call does not wait for it.
            var waited = 0
            while (voice.state == .preparingSpeech || voice.state == .speaking) && waited < 800 {
                try? await Task.sleep(for: .milliseconds(150))
                waited += 1
            }
            return nil
        case "voice.stop": voice?.stop(); return nil
        case "voice.setHotelSpeech":
            guard !localOnly, !BellBotModel.forcedOffline else { throw VoiceError.offlineOnly }
            currentVoice().useHotelSpeech = args["on"] as? Bool ?? false
            return voiceStatus()
        case "maps.openRoute":
            let id = args["id"] as? String
            guard store != nil, !localOnly, !BellBotModel.forcedOffline,
                  !scanner.busy, panel == nil, routeDestination == nil,
                  let stop = BaselWalkingGuide.stops.first(where: { $0.id == id }) else {
                throw HybridFailure("Google walking directions are unavailable for this stay.")
            }
            routeDestination = stop
            return nil
        case "native.present":
            guard let requested = Panel(rawValue: string(args["screen"])), panel == nil, routeDestination == nil,
                  !scanner.busy, (requested == .operatorSetup) == (store == nil) else {
                throw HybridFailure("This screen is unavailable right now.")
            }
            panel = requested
            return nil
        case "operator.setWebUI":
            HybridUISetting.shared.set(args["on"] as? Bool ?? false)
            return nil
        case "lobby.document":
            guard let scene = HybridBundle.robotScene else { throw HybridFailure("The bundled lobby is unavailable.") }
            return try String(contentsOf: scene, encoding: .utf8)
        case "lobby.call": try lobby.call(string(args["fn"]), args["args"] as? [Any] ?? []); return nil
        default:
            throw HybridFailure("Unknown method \(method).")
        }
    }

    // MARK: Gate and session

    private func scheduleGateState() {
        guard !gatePending else { return }
        gatePending = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.gatePending = false
            if !self.scanner.busy { self.previewRect = nil }
            self.reconcileKioskWatch()
            self.emit("gate.state", self.gateState())
        }
    }

    private func gateState() -> [String: Any] {
        let stage: String
        switch scanner.stage {
        case .center: stage = "center"
        case .turn: stage = "turn"
        case .returnToCenter: stage = "returnToCenter"
        case .complete: stage = "complete"
        }
        let guest: Any = scanner.checkedInGuest.map { ["guestName": $0.guestName, "bookingReference": $0.bookingReference] as Any } ?? NSNull()
        return ["loaded": scanner.loaded, "busy": scanner.busy, "enrolled": scanner.enrolled, "resetting": scanner.resetting,
                "recordUnavailable": scanner.recordUnavailable, "missingIssuer": scanner.missingIssuer, "deskRequired": scanner.deskRequired,
                "checkedInGuest": guest, "message": scanner.message, "stage": stage,
                "stepPercent": scanner.stepPercent, "progress": scanner.progress,
                "tracking": scanner.tracking, "depthVisible": scanner.depthVisible]
    }

    private func debugGuests() -> [[String: Any]] {
        guard let directory = try? AppGuestDirectory.load() else { return [] }
        return directory.all.map { r in
            let guest = r.binding
            let stay = try? SignedStayStore.current(for: guest)
            let attempts = try? SignedStayStore.attempts(for: guest)
            return ["reference": r.reference, "guestName": r.guestName, "room": r.room,
                    "enrolled": stay != nil, "hasFace": stay?.faceEmbedding != nil,
                    "blocked": attempts?.blocked ?? false, "qualityFailures": attempts?.qualityFailures ?? 0,
                    "attemptText": attempts?.guestText ?? "", "inSession": guest == sessionGuest,
                    "atGate": guest == scanner.checkedInGuest] as [String: Any]
        }
    }

    private func emitArrival() { emit("arrival.state", arrival.state()) }

    private func startSelfie() async throws -> [String: String] {
        guard cancelSelfie == nil, store == nil, scanner.checkedInGuest == nil, !scanner.busy,
              UIApplication.shared.applicationState == .active else {
            throw HybridFailure("Return to guest arrival to start a selfie.")
        }
        let parent = try presenter()
        return try await withCheckedThrowingContinuation { continuation in
            weak var host: UIViewController?
            var finished = false
            @MainActor func finish(_ guest: DemoGuestBinding?) {
                guard !finished else { return }
                finished = true
                cancelSelfie = nil
                host?.dismiss(animated: true)
                guard let guest else {
                    continuation.resume(returning: ["status": "cancelled"])
                    return
                }
                let booking = SelfieDemoStay.reservation
                guard guest == booking.binding, store == nil, UIApplication.shared.applicationState == .active else {
                    continuation.resume(throwing: HybridFailure("The selfie could not be verified for this demo stay."))
                    return
                }
                do {
                    try openDisposableStay(booking, sampleChat: false)
                    continuation.resume(returning: ["status": "verified"])
                } catch {
                    continuation.resume(throwing: error)
                }
            }
            let gate = DepthGateView(engine: engine, mode: .selfieDemo, onCancelSelfie: { finish(nil) },
                                     onAuthenticated: { finish($0) })
            let controller = UIHostingController(rootView: gate)
            controller.modalPresentationStyle = .overFullScreen
            controller.isModalInPresentation = true
            host = controller
            cancelSelfie = { finish(nil) }
            parent.present(controller, animated: true)
        }
    }

    func openDisposableStay(_ booking: GuestReservation, sampleChat: Bool) throws {
        guard store == nil, UIApplication.shared.applicationState == .active else { return }
        let prefix = sampleChat ? "BellBot-sample-" : "BellBot-demo-"
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(prefix + UUID().uuidString, isDirectory: true)
        let filename = sampleChat ? "stay.json" : booking.reference + ".json"
        do {
            let sample = try ReservationStore(fileURL: directory.appendingPathComponent(filename), reservation: booking)
            voice?.stop()
            voice?.useHotelSpeech = false
            scanner.stop("Scan ended.")
            arrival.startOver()
            disposableDirectory = directory
            try beginSession(sample, booking: booking, sampleChat: sampleChat)
        } catch {
            try? FileManager.default.removeItem(at: directory)
            store = nil
            disposableDirectory = nil
            throw HybridFailure("BellBot could not open the sample stay. Return to the lobby and try again.")
        }
    }

    /// A visitor chat: no reservation file, no guest, no key. Opening a stay later replaces it (beginSession).
    private func openVisitor() throws {
        guard store == nil else { throw HybridFailure("End this guest’s session first.") }
        guard UIApplication.shared.applicationState == .active else { return }
        visitorSession = true
        sessionGuest = nil
        kioskWatcher.setDepartureArmed(true)
        proposals.removeAll()
        choseModel = false
        selection = BellBotModel.localDefault
        let payload: [String: Any] = ["snapshot": NSNull(), "guest": NSNull(), "visitor": true, "localOnly": false, "sampleChat": false]
        openedPayload = payload
        emit("session.opened", payload)
    }

    private func beginSession(_ opened: ReservationStore, booking: GuestReservation, sampleChat: Bool = false) throws {
        visitorSession = false
        store = opened
        sessionGuest = booking.binding
        kioskWatcher.setDepartureArmed(true)
        proposals.removeAll()
        // A new visit starts from the default model, declared once in DefaultModels.
        choseModel = false
        selection = BellBotModel.localDefault
        let payload: [String: Any] = ["snapshot": try snapshot(), "sampleChat": sampleChat, "localOnly": localOnly,
                                      "demoGuest": !localOnly && AppGuestDirectory.demoStays[booking.reference] != nil,
                                      "guest": ["guestName": booking.guestName, "bookingReference": booking.reference]]
        openedPayload = payload
        emit("session.opened", payload)
    }

    // Same checks and ledger location as the native guest session, so both UIs share one stay file.
    private func openStay(_ guest: DemoGuestBinding) {
        guard store == nil, UIApplication.shared.applicationState == .active else { return }
        do {
            guard let booking = try AppGuestDirectory.load().lookup(reference: guest.bookingReference), booking.binding == guest else {
                alert = "The checked-in guest does not match this reservation."
                return
            }
            let support = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            var directory = support.appendingPathComponent("LocalGuestDemo", isDirectory: true)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                    attributes: [.protectionKey: FileProtectionType.complete])
            var properties = URLResourceValues()
            properties.isExcludedFromBackup = true
            try directory.setResourceValues(properties)
            let filename = guest == .sample ? "basel-stay.json" : booking.reference + ".json"
            try beginSession(ReservationStore(fileURL: directory.appendingPathComponent(filename), reservation: booking), booking: booking)
        } catch {
            alert = "The local reservation could not be opened. Unlock the iPad and try again."
        }
    }

    private func endSession() {
        kioskWatcher.setDepartureArmed(false)
        alert = nil
        stopArrivalPrompt()
        panel = nil
        routeDestination = nil
        cancelSelfie?()
        cancelInference()
        // The voice (and its audio engine) outlives the session: a fresh engine after the 8B loads fails ('nope').
        voice?.shutdown()
        store = nil
        sessionGuest = nil
        visitorSession = false
        openedPayload = nil
        if let disposableDirectory {
            try? FileManager.default.removeItem(at: disposableDirectory)
            self.disposableDirectory = nil
        }
        proposals.removeAll()
        previewRect = nil
        arrival.startOver()
        if scanner.busy || scanner.resetting { scanner.stop("Scan ended.") }
        scanner.load()
    }

    func scenePhaseChanged(_ phase: ScenePhase) {
        foreground = phase == .active
        reconcileKioskWatch()
        switch phase {
        case .background:
            emit("app.phase", ["phase": "background"])
            // The microphone is foreground-only: nothing may keep listening behind the kiosk page.
            voice?.shutdown()
            scanner.stop("Camera paused. Start a fresh scan.")
            reloadOnReturn = true
            endSession()
        case .inactive:
            stopArrivalPrompt()
            scanner.pauseIfCapturing()
            guard !WayfinderVoice.requestingMicrophonePermission else { return }
            voice?.shutdown()
            emit("app.phase", ["phase": "inactive"])
            if hasSession { endSession() }
        case .active:
            if needsPageReload, let webView { loadLobby(in: webView) }
            emit("app.phase", ["phase": "active"])
            if reloadOnReturn { reloadOnReturn = false; scanner.load() }
        @unknown default:
            break
        }
    }

    // MARK: Demo guests

    private func demoFile() throws -> URL {
        try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("DemoGuests.json")
    }

    /// Operator setup removed a demo guest: forget their face enrollment, attempts and stay ledger on this iPad.
    private func forgetDemoStay(_ reference: String) throws {
        guard DemoGuestBinding.validReference(reference), !AppGuestDirectory.isBundled(reference),
              reference != SelfieDemoStay.reservation.reference else { throw HybridFailure("Only added demo guests can be removed.") }
        guard sessionGuest?.bookingReference != reference else { throw HybridFailure("End this guest’s session first.") }
        guard !scanner.busy, !scanner.resetting else { throw HybridFailure("Wait for the face scan to finish.") }
        let binding = DemoGuestBinding(guestKey: DemoGuestBinding.key(for: reference), guestName: "-", bookingReference: reference)
        do {
            try SignedStayStore.erase(for: binding) // keyed by the code only
            try GuestTemplateStore.erase(for: binding)
        } catch { throw HybridFailure("The iPad could not forget this guest. Unlock it and try again.") }
        if let support = try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: false) {
            try? FileManager.default.removeItem(at: support.appendingPathComponent("LocalGuestDemo/\(reference).json"))
        }
        AppGuestDirectory.demoStays[reference] = nil
        if scanner.checkedInGuest?.bookingReference == reference { scanner.startNewArrival() }
        if arrival.bookingReference == reference { arrival.startOver() }
    }

    // MARK: Stay

    private static let isoFormatter: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()

    private func date(_ value: Any?) -> Date? {
        guard let text = value as? String else { return nil }
        if let date = Self.isoFormatter.date(from: text) { return date }
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return fractional.date(from: text)
    }

    /// A new room key for the open stay (the stay opens only after a face match): at most three an hour, and the
    /// previous valid key stops working.
    private func issueKey(_ args: [String: Any]) throws -> [String: Any] {
        let reference = string(args["reference"]).trimmingCharacters(in: .whitespaces).uppercased()
        guard store != nil, let guest = sessionGuest, guest.bookingReference.uppercased() == reference else {
            throw HybridFailure("Open your stay first.")
        }
        let reason = string(args["reason"])
        guard ["checkIn", "lost", "notWorking"].contains(reason) else { throw HybridFailure("Choose why you need a new key.") }
        let room = string(args["room"]).isEmpty ? ((try? snapshot()["stay"] as? [String: Any])?["roomName"] as? String ?? "") : string(args["room"])
        var list = issuedKeys[reference] ?? []
        let now = Date()
        if list.filter({ now.timeIntervalSince($0.issuedAt) < 3600 }).count >= 3 {
            throw HybridFailure("I’ve already printed three keys for this stay in the last hour. Please call the hotel on +41 61 000 00 00 for another one.")
        }
        let previous = list.first(where: { $0.valid })?.keyId
        list = list.map { (keyId: $0.keyId, room: $0.room, reason: $0.reason, issuedAt: $0.issuedAt, valid: false) }
        let keyId = "K-" + String(UUID().uuidString.prefix(6))
        list.insert((keyId: keyId, room: room, reason: reason, issuedAt: now, valid: true), at: 0)
        issuedKeys[reference] = list
        return ["keyId": keyId, "room": room, "issuedAt": Self.isoFormatter.string(from: now), "invalidated": previous ?? NSNull()]
    }

    private func snapshot() throws -> [String: Any] {
        guard let store else { throw HybridFailure("The guest session has ended.") }
        let s = store.snapshot
        let format = Self.isoFormatter
        let car: Any = s.car.map { ["pickup": format.string(from: $0.pickup), "destination": $0.destination, "fareCHF": $0.fareCHF] as [String: Any] as Any } ?? NSNull()
        return ["stay": ["guestName": s.stay.guestName, "hotelName": s.stay.hotelName, "roomName": s.stay.roomName,
                         "confirmationCode": s.stay.confirmationCode, "checkIn": format.string(from: s.stay.checkIn),
                         "checkOut": format.string(from: s.stay.checkOut), "nightlyRateCHF": s.stay.nightlyRateCHF] as [String: Any],
                "car": car]
    }

    private func propose(_ args: [String: Any]) throws -> [String: Any] {
        guard let store else { throw HybridFailure("The guest session has ended.") }
        let proposal: ReservationProposal
        switch string(args["kind"]) {
        case "checkout":
            guard let day = date(args["date"]) else { throw ReservationError.invalidCheckout }
            proposal = try store.proposeCheckout(day)
        case "car":
            guard let pickup = date(args["pickup"]) else { throw ReservationError.invalidPickup }
            proposal = try store.proposeCar(pickup: pickup, destination: string(args["destination"]))
        case "cancelCar":
            proposal = try store.proposeCarCancellation()
        default:
            throw HybridFailure("Unknown change.")
        }
        let id = proposal.id.uuidString
        proposals = [id: proposal]
        return ["id": id, "title": proposal.title, "detail": proposal.detail]
    }

    // MARK: Models and Apertus

    private func modelID(_ model: BellBotModel) -> String {
        switch model {
        case .local(let local): return local == .eightB ? "local:eightB" : "local:mini"
        case .cloud(let cloud): return "cloud:" + cloud.rawValue
        }
    }

    private func model(_ id: String) -> BellBotModel? {
        switch id {
        case "local:mini": return .local(.mini)
        case "local:eightB": return .local(.eightB)
        default:
            guard !localOnly, id.hasPrefix("cloud:"), let cloud = KeeraModel(rawValue: String(id.dropFirst(6))) else { return nil }
            return .cloud(cloud)
        }
    }

    private func models() -> [String: Any] {
        let catalog = BellBotCatalog.shared
        let offline = BellBotModel.forcedOffline
        var rows: [[String: Any]] = [
            ["id": "local:mini", "name": LocalApertusModel.mini.displayName, "short": LocalApertusModel.mini.shortLabel,
             "label": LocalApertusModel.mini.displayName, "cloud": false, "available": LocalApertusModel.mini.installed,
             "pickerLabel": LocalApertusModel.mini.pickerLabel, "default": LocalApertusModel.mini.isDefault],
            ["id": "local:eightB", "name": LocalApertusModel.eightB.displayName, "short": LocalApertusModel.eightB.shortLabel,
             "label": LocalApertusModel.eightB.displayName, "cloud": false, "available": LocalEightBWeights.isInstalled,
             "pickerLabel": LocalApertusModel.eightB.pickerLabel, "default": LocalApertusModel.eightB.isDefault,
             "quantization": LocalApertusModel.eightB.quantization ?? ""]
        ]
        for cloud in catalog.models where !localOnly {
            rows.append(["id": "cloud:" + cloud.rawValue, "name": cloud.label, "short": cloud.label, "label": cloud.label,
                         "cloud": true, "available": !offline,
                         "pickerLabel": cloud.label + (offline ? " · Cloud offline" : " · Keera cloud")])
        }
        return ["models": rows, "selected": modelID(selection), "refreshing": catalog.refreshing,
                "error": catalog.error.map { $0 as Any } ?? NSNull(), "forcedOffline": offline,
                "memory": MemoryDiagnostics.shortSummary()]
    }

    /// Moves the session onto the default model when it arrives and nobody chose another one.
    @discardableResult
    private func followDefaultModel() -> Bool {
        let next = DefaultModels.selection(following: selection, chosen: choseModel)
        guard next != selection else { return false }
        selection = next
        return true
    }

    /// The default models the app fetches by itself, with the progress the page shows on the
    /// welcome screen and in Operator setup.
    func defaultModelDownloads() -> [String: Any] {
        let downloads = DefaultModelDownloads.shared
        let rows: [[String: Any]] = DefaultModels.all.map { model in
            var row: [String: Any] = ["id": model.id, "title": model.title, "short": model.short,
                                      "detail": model.detail, "repo": model.file.repo, "total": model.totalBytes]
            switch downloads.state(of: model) {
            case .ready:
                row["state"] = "ready"
                row["done"] = model.totalBytes
            case .waiting:
                row["state"] = "waiting"
                row["done"] = downloads.partialBytes(model)
            case .downloading(let done, let total):
                row["state"] = "downloading"
                row["done"] = done
                row["total"] = total
            case .verifying:
                row["state"] = "verifying"
                row["done"] = downloads.partialBytes(model)
            case .failed(let message):
                row["state"] = "failed"
                row["message"] = message
                row["done"] = downloads.partialBytes(model)
            }
            return row
        }
        return ["models": rows + [
            // BellBot's open voice (Kokoro): the page shows "Preparing BellBot voice" while replies are text only.
            voiceModelDownload(VoiceModelCatalog.guestDefault, title: "BellBot voice", short: "Voice",
                               installed: VoiceBenchWorker.hasInstalledGuestVoice),
            // Parakeet, the only speech-to-text: "Preparing Speech recognition" while voice input is unavailable.
            voiceModelDownload(ParakeetSpeech.spec, title: "Speech recognition", short: "Speech",
                               installed: ParakeetSpeech.isInstalled),
        ]]
    }

    /// A model `ModelDownloader` fetches after the default models, in the same row shape.
    private func voiceModelDownload(_ spec: VoiceModelSpec, title: String, short: String, installed: Bool) -> [String: Any] {
        var row: [String: Any] = ["id": spec.id.rawValue, "title": title, "short": short,
                                  "detail": spec.name, "repo": spec.files.first?.repo ?? "", "total": spec.totalBytes]
        if installed {
            row["state"] = "ready"
            row["done"] = spec.totalBytes
            return row
        }
        switch ModelDownloader.shared.state(of: spec) {
        case .ready:
            row["state"] = "ready"
            row["done"] = spec.totalBytes
        case .missing(let left):
            row["state"] = "waiting"
            row["done"] = max(0, spec.totalBytes - left)
        case .downloading(let done, let total, _):
            row["state"] = "downloading"
            row["done"] = done
            row["total"] = total
        case .verifying:
            row["state"] = "verifying"
            row["done"] = spec.totalBytes
        case .failed(let message):
            row["state"] = "failed"
            row["message"] = message
            row["done"] = 0
        }
        return row
    }

    private func runInference<T: Sendable>(_ work: @escaping @MainActor () async throws -> T) async throws -> T {
        cancelInference()
        let id = UUID()
        let task = Task { @MainActor in try await work() }
        cancelRunning = { task.cancel() }
        inferenceID = id
        defer { if inferenceID == id { cancelRunning = nil; inferenceID = nil } }
        return try await task.value
    }

    private func cancelInference() {
        cancelRunning?()
        cancelRunning = nil
        inferenceID = nil
    }

    /// The booking the page knows, as one line for the on-device model's instructions. It stays on the iPad.
    private static func guestFacts(_ booking: [String: Any]?, guest: DemoGuestBinding?) -> String {
        let b = booking ?? [:]
        func field(_ key: String) -> String {
            if let v = b[key] as? String { return v.trimmingCharacters(in: .whitespacesAndNewlines) }
            if let v = b[key] as? NSNumber, v.doubleValue > 0 { return v.stringValue }
            return ""
        }
        let name = field("guestName").isEmpty ? (guest?.guestName ?? "") : field("guestName")
        let reference = field("reference").isEmpty ? (guest?.bookingReference ?? "") : field("reference")
        let parts: [(String, String)] = [("name", name), ("booking reference", reference), ("room", field("roomName")),
            ("room number", field("roomNumber")), ("check-in", field("checkIn")), ("check-out", field("checkOut")),
            ("nightly rate CHF", field("nightlyRateCHF"))]
        return parts.filter { !$0.1.isEmpty }.map { "\($0.0) \($0.1)" }.joined(separator: ", ")
    }

    /// The on-device model decides whether a turn is a maps or directions question (yes/no, grammar-constrained),
    /// so the page can send it to the cloud model after the guest's consent. The words never leave the iPad here.
    private func isMaps(_ args: [String: Any]) async throws -> Bool {
        guard hasSession else { return false }
        let text = string(args["text"]).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, text.count <= 600 else { return false }
        let chosen = model(string(args["model"])) ?? selection
        let localModel = (chosen.local ?? .mini).runnable
        let engine = engine
        let quoted = String(decoding: try JSONEncoder().encode(text), as: UTF8.self)
        let prompt = """
            A hotel guest in Basel said: \(quoted)
            Prefer yes. Answer yes if they want to go, travel, walk or get somewhere (any city, country, station, \
            restaurant, shop or landmark, near or far), ask where a place is, how far it is, how to get there, or want \
            places nearby. Answer no only for hotel services, their stay, small talk or general questions.
            Is this a navigation or maps question?
            """
        let answer = try await runInference {
            try await engine.reply(to: prompt, grammar: #"root ::= "yes" | "no""#, localModel: localModel)
        }
        return answer.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().hasPrefix("yes")
    }

    private func route(_ args: [String: Any]) async throws -> [String: Any] {
        guard hasSession else { throw HybridFailure("The guest session has ended.") }
        let chosen = model(string(args["model"])) ?? selection
        let text = string(args["text"])
        let history = (args["history"] as? [[String: Any]] ?? []).suffix(6).map {
            WayfinderTurn(guest: $0["guest"] as? Bool ?? false, text: $0["text"] as? String ?? "")
        }
        let engine = engine
        let localModel = (chosen.local ?? .mini).runnable
        let reference = sessionGuest?.bookingReference ?? ""
        // On by default; `defaults write <bundle id> BellBotConciergeHarness -bool NO` turns the harness off.
        let harnessOn = UserDefaults.standard.object(forKey: "BellBotConciergeHarness") as? Bool ?? true
        let turn: WayfinderRouter.HarnessTurn = { text in
            guard let action = try await ConciergeHarnessRoute.shared.route(
                text, reference: reference, engine: engine, localModel: localModel) else { return nil }
            return (kind: action.kind, value: action.value)
        }
        let harness = harnessOn ? turn : nil
        let facts = Self.guestFacts(args["booking"] as? [String: Any], guest: sessionGuest)
        let action = try await runInference {
            try await WayfinderRouter().route(text, model: chosen.cloud, engine: engine, history: Array(history),
                                              localModel: localModel, harness: harness, guestFacts: facts)
        }
        switch action {
        case .map(let v): return ["kind": "map", "value": v]
        case .navigate(let v): return ["kind": "navigate", "value": v]
        case .nearby(let v): return ["kind": "nearby", "value": v]
        case .ride(let v): return ["kind": "ride", "value": v]
        case .stay: return ["kind": "stay", "value": ""]
        case .clarify(let v): return ["kind": "clarify", "value": v]
        case .reply(let v): return ["kind": "reply", "value": v]
        }
    }

    private func classify(_ args: [String: Any]) async throws -> [String: Any] {
        guard hasSession else { throw HybridFailure("The guest session has ended.") }
        let chosen = model(string(args["model"])) ?? selection
        let text = string(args["text"])
        let engine = engine
        let action: HotelAction? = try await runInference {
            if let cloud = chosen.cloud {
                return try await KeeraClient().classify(text, model: cloud, apiKey: KeeraKeyStore.read())
            }
            return try await engine.classify(text, localModel: (chosen.local ?? .mini).runnable)
        }
        return ["action": action.map { $0.rawValue as Any } ?? NSNull()]
    }

    // MARK: Voice

    private func currentVoice() -> WayfinderVoice {
        if let voice { return voice }
        let created = WayfinderVoice()
        voice = created
        do { try created.warmAudio() } catch {
            Self.logFailure("audio.warm", error)
            // The 8B got there first: free its memory, bring the audio up, and let the model reload when asked.
            let engine = engine
            Task { @MainActor in
                await engine.unload()
                do { try created.warmAudio() } catch { Self.logFailure("audio.warmAfterUnload", error) }
            }
        }
        voiceObserver = created.objectWillChange.sink { [weak self] _ in
            DispatchQueue.main.async { if let self { self.emit("voice.state", self.voiceStatus()) } }
        }
        // The page draws the ears from this, and re-opens the microphone when the guest only paused.
        created.onLevel = { [weak self] level in
            guard let self, self.voice?.state == .recording else { return }
            self.emit("voice.level", ["level": Double(level)])
        }
        created.onSpeechLevel = { [weak self] level in self?.emit("voice.speechLevel", ["level": Double(level)]) }
        created.onResume = { [weak self] in self?.emit("voice.resumed", [String: Any]()) }
        // Live caption while the guest talks (the page shows it in the listening line).
        created.onPartial = { [weak self] text in self?.emit("voice.partial", ["text": text]) }
        // A guest can interrupt a reply before ever pressing Talk, and that turn ends like any other.
        created.turnHandler = { [weak self] in self?.emit("voice.endpoint", ["state": "recorded"]) }
        return created
    }

    private func voiceStatus() -> [String: Any] {
        let state: String
        switch voice?.state ?? .idle {
        case .idle: state = "idle"
        case .recording: state = "recording"
        case .recorded: state = "recorded"
        case .transcribing: state = "transcribing"
        case .standby: state = "standby"
        case .preparingSpeech: state = "preparingSpeech"
        case .speaking: state = "speaking"
        }
        let available = !localOnly && !BellBotModel.forcedOffline && (try? HotelSpeechService.configured()) != nil
        return ["state": state, "useHotelSpeech": voice?.useHotelSpeech ?? false, "hotelSpeechAvailable": available,
                "language": voice?.guestLanguage.rawValue ?? VoiceLanguage.en.rawValue,
                "speechRecognition": speechRecognitionStatus()]
    }

    /// On-device voice input (Parakeet): `state` is ready, loading, downloading or failed; `text` says why the
    /// microphone is off until it is ready. The download's progress is the "Speech recognition" row of models.downloads.
    private func speechRecognitionStatus() -> [String: Any] {
        switch ParakeetSpeech.status {
        case .ready:
            return ["state": "ready", "text": ""]
        case .loading:
            return ["state": "loading", "text": "Voice input is loading. You can type a message."]
        case .failed:
            return ["state": "failed", "text": "Voice input is unavailable on this iPad. You can type a message."]
        case .downloading:
            return ["state": "downloading",
                    "text": "Voice input is ready once speech recognition has downloaded. You can type a message."]
        }
    }

    // MARK: Helpers

    private func presenter() throws -> UIViewController {
        var top = webView?.window?.rootViewController
        while let next = top?.presentedViewController { top = next }
        guard let top else { throw HybridFailure("The iPad could not open this screen. Try again.") }
        return top
    }

    private func string(_ value: Any?) -> String { value as? String ?? "" }

    private func number(_ value: Any?) -> CGFloat? {
        guard let n = value as? NSNumber else { return nil }
        let d = n.doubleValue
        return d.isFinite ? CGFloat(d) : nil
    }
}

/// Relays the lobby scene frame (`robot-sim`) to the page: its `bellbot` messages become `lobby.event`,
/// and `lobby.call` runs an allow-listed `window.bellbot` function in that frame.
@MainActor
final class HybridLobbyRelay: NSObject, @preconcurrency WKScriptMessageHandler {
    weak var webView: WKWebView?
    var forward: (([String: Any]) -> Void)?
    private var frame: WKFrameInfo?
    private static let allowed: Set<String> = ["focusTablet", "leaveTablet", "pause", "resume", "face", "say", "listen", "goTo"]

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.webView === webView, !message.frameInfo.isMainFrame,
              message.frameInfo.securityOrigin.protocol == "file",
              HybridBundle.same(message.frameInfo.request.url, HybridBundle.robotScene),
              let body = message.body as? [String: Any], body["type"] is String,
              JSONSerialization.isValidJSONObject(body) else { return }
        frame = message.frameInfo
        forward?(body)
    }

    func call(_ function: String, _ arguments: [Any]) throws {
        guard Self.allowed.contains(function), arguments.count <= 4,
              JSONSerialization.isValidJSONObject(arguments) else { throw HybridFailure("This request is not allowed.") }
        guard let webView, let frame else { return }
        webView.callAsyncJavaScript("const api = window.bellbot; if (api && typeof api[fn] === 'function') { api[fn](...args); }",
                                    arguments: ["fn": function, "args": arguments], in: frame, in: .page, completionHandler: nil)
    }
}
#endif

extension HybridBridge {
    /// Every failed bridge call, with its error domain and code, in Documents/bridge-errors.log: readable over USB.
    nonisolated static func logFailure(_ method: String, _ error: Error) {
        let ns = error as NSError
        var line = "\(Date()) \(method) \(ns.domain) \(ns.code) \(ns.localizedDescription)"
        if let under = ns.userInfo[NSUnderlyingErrorKey] as? NSError { line += " | underlying \(under.domain) \(under.code)" }
        line += " | " + MemoryDiagnostics.shortSummary() + "\n"
        let url = URL.documentsDirectory.appendingPathComponent("bridge-errors.log")
        if let handle = try? FileHandle(forWritingTo: url) {
            handle.seekToEndOfFile(); handle.write(Data(line.utf8)); try? handle.close()
        } else {
            try? Data(line.utf8).write(to: url)
        }
    }
}
