import SwiftUI
import UIKit

@main
struct HotelConciergeApp: App {
    @Environment(\.scenePhase) private var phase
    private let bootstrapError = [KeeraKeyStore.bootstrapError, HotelSpeechService.bootstrapError, HotelServer.bootstrapError].compactMap { $0 }.first
    private static let sharedEngine = ApertusEngine()
    private let engine = HotelConciergeApp.sharedEngine
    private static let testID = ProcessInfo.processInfo.environment["BELLBOT_LOCAL_8B_TEST_ID"].flatMap(UUID.init(uuidString:))
    @State private var showingModelTest = false

    init() {
        MemoryDiagnostics.record("launch")
    }

    /// The 8B receipt for a USB test launch: the web UI covers SwiftUI sheets, so it runs here directly.
    @MainActor private static func runEightBReceipt(_ id: UUID) async {
        let audioBefore = await audioProbe()
        let start = ProcessInfo.processInfo.systemUptime
        let outcome: String
        let during = Task { @MainActor in
            try? await Task.sleep(for: .seconds(2))
            return await audioProbe()
        }
        do {
            let answer = try await engine8BReply()
            outcome = "Reply: " + answer
        } catch {
            outcome = "Error: " + error.localizedDescription
        }
        let seconds = ProcessInfo.processInfo.systemUptime - start
        let audioAfter = await audioProbe()
        let report = [LocalApertusModel.eightB.displayName, "installed: \(LocalEightBWeights.isInstalled)",
                      "memory: " + MemoryDiagnostics.shortSummary(), KeeraClient.testPrompt, outcome,
                      String(format: "%.2f seconds", seconds),
                      "audio before 8B: " + audioBefore, "audio during 8B: " + (await during.value),
                      "audio after 8B: " + audioAfter]
        let url = URL.documentsDirectory.appendingPathComponent("model-test-" + id.uuidString + ".txt")
        try? report.joined(separator: "\n").write(to: url, atomically: true, encoding: .utf8)
    }

    /// Plays a short tone through a fresh conversation plane, the reply path: "ok" or the error with its code.
    @MainActor private static let probePlane = ConversationAudioPlane()

    @MainActor private static func audioProbe() async -> String {
        let plane = probePlane
        plane.keepAlive = true // as the conversation's voice: one engine, started before the 8B, kept running
        let tone = (0..<4_800).map { Float(sin(Double($0) * 2 * .pi * 440 / 24_000) * 0.2) }
        do {
            _ = try await plane.speak(clauses: ["probe"]) { _ in (samples: tone, sampleRate: 24_000) }
            return "ok"
        } catch {
            let ns = error as NSError
            return "\(ns.domain) \(ns.code)"
        }
    }

    @MainActor private static func engine8BReply() async throws -> String {
        try await sharedEngine.reply(to: KeeraClient.testPrompt, localModel: .eightB)
    }

    var body: some Scene {
        WindowGroup {
            LobbyGuestExperience { opensSampleChat, closeTablet in
                GuestSessionView(bootstrapError: bootstrapError, engine: engine,
                                 opensSampleChat: opensSampleChat, closeTablet: closeTablet)
            }
                .task {
                    guard Self.testID == nil else { return }
                    #if BELLBOT_TEST_GUEST
                    if await SpecimenReplay.runIfRequested(engine: engine) { return }
                    #endif
                    _ = await OfflineDemoCheck.runIfRequested(engine: engine)
                }
                .sheet(isPresented: $showingModelTest) {
                    LocalModelTestView(selection: .local(.eightB), engine: engine, receiptID: Self.testID)
                }
                .hybridWebUI(engine: engine)
                // Outside the web UI switch, which replaces the native screen and its tasks.
                .task { if let testID = Self.testID { await Self.runEightBReceipt(testID) } }
                .onChange(of: phase, initial: true) { _, phase in
                    guard phase == .active else { return }
                    DefaultModelDownloads.shared.start()
                    GuestVoiceDefault.start()
                    ParakeetSpeech.start()
                    KeeraKeyTransfer.startIfRequested()
                }
        }
    }
}

private struct GuestSessionView: View {
    let bootstrapError: String?
    let engine: ApertusEngine
    let opensSampleChat: Bool
    let closeTablet: () -> Void
    @State private var sampleDirectory: URL?
    @State private var showingSetup = false
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.colorScheme) private var colorScheme
    @State private var store: ReservationStore?
    @State private var error: String?
    @State private var gateMode = GuestGateMode.enrolledGuest
    @State private var demoDirectory: URL?
    #if BELLBOT_TEST_GUEST
    @State private var journey: GuestJourneyEvidence?
    #endif

    var body: some View {
        Group {
            if let store {
                ConciergeView(store: store, engine: engine, onLock: lockGuestSession)
                    #if BELLBOT_TEST_GUEST
                    .environment(\.guestJourney, journey)
                    #endif
                    .privacySensitive()
            } else if opensSampleChat {
                ProgressView().onAppear(perform: openSampleChat)
            } else if showingSetup {
                ModelSelectionSetup(engine: engine) { showingSetup = false }
            } else {
                VStack {
                    gate
                    if gateMode == .enrolledGuest {
                        Button("Chat as Alex Morgan", action: openSampleChat)
                            .frame(minHeight: 44)
                            .accessibilityIdentifier("chatAsAlexMorgan")
                        #if BELLBOT_TEST_GUEST
                        Button("Start test guest check-in") { gateMode = .testGuest }
                            .buttonStyle(.bordered)
                            .accessibilityIdentifier("startTestCheckIn")
                        #endif
                        Button { showingSetup = true } label: {
                            Text("Operator setup").frame(minHeight: 44)
                        }
                        .accessibilityIdentifier("operatorSetup")
                        DefaultModelProgressLine(alignment: .center)
                            .padding(.bottom)
                    }
                }
            }
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            if sampleDirectory != nil {
                Text("Demo guest · Alex Morgan")
                    .font(.caption.weight(.semibold))
                    .padding(.vertical, 3)
                    .frame(maxWidth: .infinity)
                    .background(.bar)
                    .accessibilityIdentifier("sampleChatGuest")
            }
        }
        .environment(\.localGuestServicesOnly, gateMode != .enrolledGuest || sampleDirectory != nil)
        #if BELLBOT_TEST_GUEST
        .safeAreaInset(edge: .top, spacing: 0) {
            if gateMode == .testGuest {
                HStack {
                    Text("Test guest mode").font(.headline)
                        .accessibilityIdentifier("testGuestMode")
                    Spacer()
                    Button("End test session", action: endSession)
                        .frame(minHeight: 44)
                        .accessibilityIdentifier("endTestSession")
                }
                .padding(.horizontal)
                .background(.bar)
                .onAppear { UIApplication.shared.isIdleTimerDisabled = true }
                .onDisappear { UIApplication.shared.isIdleTimerDisabled = false }
            }
        }
        #endif
        .onDisappear { endSession() }
        .onAppear {
            if !opensSampleChat, let bootstrapError { error = bootstrapError }
        }
        .tint(colorScheme == .dark ? .accentColor : Color(red: 0.13, green: 0.37, blue: 0.31))
        .onChange(of: scenePhase) { _, phase in
            if phase == .background || (phase == .inactive && store != nil && !WayfinderVoice.requestingMicrophonePermission) { lockGuestSession() }
            if phase == .background { showingSetup = false }
        }
        .alert("BellBot", isPresented: Binding(get: { error != nil },
            set: { if !$0 { error = nil } })) {
            Button("Close") { error = nil }
        } message: { Text(error ?? "") }
    }

    private func openSampleChat() {
        guard store == nil else { return }
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("BellBot-sample-" + UUID().uuidString, isDirectory: true)
        do {
            store = try ReservationStore(fileURL: directory.appendingPathComponent("stay.json"), reservation: .sample)
            sampleDirectory = directory
        } catch {
            try? FileManager.default.removeItem(at: directory)
            self.error = "BellBot could not open the sample stay. Return to the lobby and try again."
        }
    }

    private func lockGuestSession() {
        if sampleDirectory != nil { closeTablet() }
        endSession()
    }

    private func endSession() {
        if let sampleDirectory {
            try? FileManager.default.removeItem(at: sampleDirectory)
            self.sampleDirectory = nil
        }
        store = nil
        #if BELLBOT_TEST_GUEST
        journey = nil
        #endif
        gateMode = .enrolledGuest
        if let demoDirectory {
            try? FileManager.default.removeItem(at: demoDirectory)
            self.demoDirectory = nil
        }
    }

    private var gate: some View {
        let mode = gateMode
        return DepthGateView(engine: engine, mode: mode, onStartSelfie: { gateMode = .selfieDemo },
                             onCancelSelfie: endSession) { guest in
            guard mode == gateMode, !showingSetup, scenePhase == .active,
                  UIApplication.shared.applicationState == .active else { return }
            do {
                let booking = mode == .selfieDemo ? SelfieDemoStay.reservation
                    : try AppGuestDirectory.load().lookup(reference: guest.bookingReference)
                guard let booking, booking.binding == guest else {
                    error = "The checked-in guest does not match this reservation."
                    return
                }
                let directory = try reservationDirectory(for: mode)
                // Preserve the original demo guest's saved ledger across upgrades.
                let filename = guest == .sample ? "basel-stay.json" : booking.reference + ".json"
                store = try ReservationStore(fileURL: directory.appendingPathComponent(filename), reservation: booking)
                #if BELLBOT_TEST_GUEST
                journey = mode == .enrolledGuest ? GuestJourneyEvidence.authenticating : nil
                journey?.record(.conciergeUnlocked)
                #endif
                if UIAccessibility.isVoiceOverRunning {
                    AccessibilityNotification.Announcement("The hotel concierge is open.").post()
                }
            } catch {
                self.error = "The local reservation could not be opened. Unlock the iPad and try again."
            }
        }
        .id(mode)
    }

    private func reservationDirectory(for mode: GuestGateMode) throws -> URL {
        if mode != .enrolledGuest {
            let directory = demoDirectory ?? FileManager.default.temporaryDirectory
                .appendingPathComponent("BellBot-demo-" + UUID().uuidString, isDirectory: true)
            demoDirectory = directory
            return directory
        }
        let support = try FileManager.default.url(for: .applicationSupportDirectory,
            in: .userDomainMask, appropriateFor: nil, create: true)
        var directory = support.appendingPathComponent("LocalGuestDemo", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
            attributes: [.protectionKey: FileProtectionType.complete])
        var properties = URLResourceValues()
        properties.isExcludedFromBackup = true
        try directory.setResourceValues(properties)
        return directory
    }
}

#if BELLBOT_TEST_GUEST
import ImageIO

@MainActor
private enum SpecimenReplay {
    private struct Request: Decodable {
        let id: UUID
        let reference: String
        let alternateReference: String?
    }

    private struct ResultRow: Encodable {
        let role: String
        var status = "booking_not_found"
        var nameMatches: Bool?
        var endingMatches: Bool?
        var reservationMatches: Bool?
        var eligible: Bool?
        var verdict: String?
        var issues: [String]?
        var gpuLayers: Int?
        var elapsedSeconds: Double?
        var prefilledTokens: Int?
        var outputTokens: Int?
    }

    private struct Receipt: Encodable {
        let id: UUID
        let source = "staged_png"
        let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String
        var status = "reading_image"
        var assessments = [ResultRow]()
    }

    private static var running = false

    static func runIfRequested(engine: ApertusEngine) async -> Bool {
        guard !running else { return true }
        let directory = URL.documentsDirectory
        let input = directory.appendingPathComponent("bellbot-specimen-test.json")
        guard let data = try? Data(contentsOf: input),
              let request = try? JSONDecoder().decode(Request.self, from: data) else { return false }
        let base = "bellbot-specimen-" + request.id.uuidString
        let claim = directory.appendingPathComponent(base + ".running")
        let output = directory.appendingPathComponent(base + ".json")
        let files = FileManager.default
        guard (try? files.moveItem(at: input, to: claim)) != nil else { return false }
        running = true
        defer {
            running = false
            try? files.removeItem(at: claim)
        }
        var receipt = Receipt(id: request.id)
        func save() throws {
            try JSONEncoder().encode(receipt).write(to: output, options: [.atomic, .completeFileProtection])
        }
        do {
            try save()
            let imageURL = directory.appendingPathComponent("bellbot-specimen-test.png")
            let record = try await Task.detached(priority: .userInitiated) {
                guard let source = CGImageSourceCreateWithURL(imageURL as CFURL, nil),
                      let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
                    throw CocoaError(.fileReadCorruptFile)
                }
                return try SpecimenPassportOCR.read(image)
            }.value
            let passport = DemoPassport(mrz: record)
            receipt.status = "loading_directory"
            let bookings = try AppGuestDirectory.load()
            var references = [("requested", request.reference)]
            if let alternate = request.alternateReference { references.append(("alternate", alternate)) }
            receipt.status = "assessing"
            try save()
            for (role, reference) in references {
                receipt.assessments.append(try await assess(role: role, passport: passport,
                    booking: bookings.lookup(reference: reference), engine: engine))
                try save()
            }
            receipt.status = "completed"
        } catch {
            receipt.status = Task.isCancelled ? "cancelled" : receipt.status + "_failed"
        }
        try? save()
        return true
    }

    private static func assess(role: String, passport: DemoPassport, booking: GuestReservation?,
                               engine: ApertusEngine) async throws -> ResultRow {
        var row = ResultRow(role: role)
        guard let booking else { return row }
        row.nameMatches = booking.guestName.caseInsensitiveCompare(passport.guestName) == .orderedSame
        row.endingMatches = booking.documentEnding == passport.documentEnding
        row.reservationMatches = booking.matches(passport)
        let session = PassportAssessmentSession()
        defer { session.reset() }
        session.read(passport, reservation: booking, engine: engine)
        while case .reading = session.state { try await Task.sleep(for: .milliseconds(200)) }
        row.eligible = session.confirmableBinding(for: passport) != nil
        if case let .assessed(_, assessment) = session.state {
            row.status = "assessed"
            row.verdict = assessment.verdict.rawValue
            row.issues = assessment.issues.map(\.rawValue)
        } else {
            row.status = "assessment_failed"
        }
        row.gpuLayers = session.metrics?.gpuLayers
        row.elapsedSeconds = session.metrics?.elapsedSeconds
        row.prefilledTokens = session.metrics?.prefilledTokens
        row.outputTokens = session.metrics?.outputTokens
        return row
    }
}
#endif
