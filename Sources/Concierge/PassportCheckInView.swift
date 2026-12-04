import SwiftUI
import UniformTypeIdentifiers

private let arrivalInk = Color(red: 0.10, green: 0.18, blue: 0.16)
private let arrivalPine = Color(red: 0.09, green: 0.29, blue: 0.23)
private let arrivalPaper = Color(red: 0.98, green: 0.97, blue: 0.94)

struct PassportCheckInView: View {
    let engine: ApertusEngine
    let onConfirm: (DemoGuestBinding, VerifiedHotelID?, Data?) -> Void
    let onReturn: (DemoGuestBinding) throws -> Bool
    var testFixturesAllowed = false
    var onStartSelfie: () -> Void = {}

    private struct Capture: Identifiable {
        let id = UUID()
        #if BELLBOT_TEST_GUEST
        var saveDiagnosticPage = false
        #endif
    }
    @State private var reference = ""
    @State private var reservation: GuestReservation?
    @State private var capture: Capture?
    @State private var signedID: VerifiedHotelID?
    @State private var scannedDocument: (passport: DemoPassport, portrait: Data)?
    @State private var importingID = false
    @State private var importingBooking: DemoGuestBinding?
    @State private var note = ""
    @State private var showingHelp = false
    @State private var diagnostics = false
    #if BELLBOT_TEST_GUEST
    @Environment(\.guestJourney) private var journey
    @State private var matchingSpecimen = true
    @State private var fixtureRequest: UUID?
    @State private var diagnosticCaptureNotice = ""
    #endif
    @StateObject private var session = PassportAssessmentSession()
    @Environment(\.scenePhase) private var phase
    @FocusState private var typing: Bool
    @AccessibilityFocusState private var headingFocused: Bool

    private var step: Int {
        if reservation == nil { return 1 }
        if case .assessed = session.state { return 3 }
        return 2
    }

    var body: some View {
        GeometryReader { geo in
            ScrollView {
                form.padding(24)
                    .frame(maxWidth: 650, alignment: .leading)
                    .frame(maxWidth: .infinity, minHeight: geo.size.height)
            }.scrollDismissesKeyboard(.interactively)
        }
        .background(arrivalPaper)
        .preferredColorScheme(.light)
        .foregroundStyle(arrivalInk)
        .tint(arrivalPine)
        .fileImporter(isPresented: $importingID, allowedContentTypes: [.data], onCompletion: importID)
        .sheet(item: $capture) { attempt in
            if !testFixturesAllowed {
                FrontDocumentCamera(onRead: { record, portrait in
                    guard capture?.id == attempt.id, phase == .active else { return }
                    capture = nil
                    readScannedPassport(DemoPassport(mrz: record), attempt: attempt.id, portrait: portrait)
                }, onCancel: {
                    if capture?.id == attempt.id { capture = nil }
                }, onFailure: { message, qualityFailure in
                    guard capture?.id == attempt.id, phase == .active else { return }
                    capture = nil
                    guard qualityFailure, let stay = reservation else { announce(message); return }
                    do {
                        let result = try SignedStayStore.record(for: stay.binding, attempt: attempt.id, outcome: .quality(message))
                        if result.blocked, try onReturn(stay.binding) { return }
                        announce(result.guestText)
                    } catch { announce("The scan result could not be saved. Please visit reception.") }
                })
                .interactiveDismissDisabled()
            } else {
                PassportDocumentScanner(onRead: { result in
                    guard capture?.id == attempt.id else { return }
                    capture = nil
                    guard phase == .active else { return }
                    readScannedPassport(DemoPassport(mrz: result), attempt: attempt.id)
                }, onCancel: {
                    guard capture?.id == attempt.id else { return }
                    capture = nil
                }, onFailure: { message in
                    guard capture?.id == attempt.id else { return }
                    capture = nil
                    #if BELLBOT_TEST_GUEST
                    recordCameraAttempt(attempt.id, bookingMatch: nil, failureReason: CameraFailureReason(message))
                    #endif
                    announce(message)
                })
                #if BELLBOT_TEST_GUEST
                .diagnosticCapture(enabled: attempt.saveDiagnosticPage) { saved in
                    guard capture?.id == attempt.id else { return }
                    diagnosticCaptureNotice = saved
                        ? "The fictional card image was saved locally on this iPad for the operator."
                        : "The iPad could not save the diagnostic image."
                }
                #endif
                .interactiveDismissDisabled()
            }
        }
        .alert("Front desk assistance", isPresented: $showingHelp) {
            Button("Return to check-in", role: .cancel) { }
        } message: {
            Text("Please bring your booking reference and fictional specimen card to reception. A member of the hotel team can help you check in.")
        }
        .onChange(of: phase) { _, next in
            if next == .background { startOver() }
        }
        #if BELLBOT_TEST_GUEST
        .task(id: fixtureRequest) {
            guard testFixturesAllowed, let id = fixtureRequest, let stay = reservation else { return }
            let matching = matchingSpecimen
            do {
                let image = try testImage(for: stay.reference, matching: matching)
                let record = try await Task.detached(priority: .userInitiated) {
                    try SpecimenPassportOCR.read(image)
                }.value
                guard !Task.isCancelled, fixtureRequest == id, phase == .active else { return }
                fixtureRequest = nil
                session.read(DemoPassport(mrz: record), reservation: stay, engine: engine)
            } catch {
                guard !Task.isCancelled, fixtureRequest == id else { return }
                fixtureRequest = nil
                announce("Vision could not read this test specimen. Scan a printed specimen or try again.")
            }
        }
        #endif
        .onDisappear { rescan() }
    }

    private var form: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack(spacing: 6) {
                ForEach(1...3, id: \.self) { index in
                    Capsule().fill(index <= step ? arrivalPine : arrivalInk.opacity(0.14)).frame(height: 3)
                }
            }.accessibilityHidden(true)
            Text("Guest arrival  ·  Step \(step) of 3").font(.subheadline.weight(.semibold))
                .foregroundStyle(arrivalPine)
            if let reservation {
                switch session.state {
                case .idle: scanStep(reservation)
                case .reading:
                    title("Checking your details")
                    Text("Keep this screen open while Apertus compares the specimen with your booking on this iPad.")
                    ProgressView(progressText).accessibilityIdentifier("passportProgress")
                    Button("Cancel check", action: rescan).accessibilityIdentifier("passportCancel")
                    technicalDetails
                case let .failed(message):
                    title("Check unavailable", result: true)
                    Text(message)
                    primary("Scan again", icon: "arrow.clockwise", id: "passportRetry", action: rescan)
                    restart
                    technicalDetails
                case let .assessed(passport, assessment):
                    review(passport, assessment, reservation)
                }
            } else {
                title("Welcome to Basel.")
                if !testFixturesAllowed {
                    Text("Take a selfie to create your specimen ID on this iPad.")
                    primary("Take a selfie", icon: "camera", id: "startSelfieID", action: onStartSelfie)
                    Divider()
                }
                Text("For an existing booking, enter your reference or scan your ID to find your stay.")
                VStack(alignment: .leading, spacing: 7) {
                    Text("Booking reference").font(.headline)
                    TextField("e.g. ML-2048", text: $reference)
                        .textInputAutocapitalization(.characters).autocorrectionDisabled()
                        .font(.body.monospaced()).focused($typing)
                        .submitLabel(.go).onSubmit { lookup(reference) }
                        .padding(14).background(.white, in: RoundedRectangle(cornerRadius: 10))
                        .overlay(RoundedRectangle(cornerRadius: 10).stroke(arrivalInk.opacity(0.35)))
                        .accessibilityLabel("Booking reference").accessibilityIdentifier("bookingReference")
                }
                primary("Find my booking", icon: "arrow.right", id: "bookingLookup") { lookup(reference) }
                    .disabled(reference.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                Button("Scan ID to find my booking") {
                    typing = false
                    rescan()
                    capture = Capture()
                }
                .frame(minHeight: 44)
                .accessibilityIdentifier("scanToFindBooking")
                Button("Skip typing and use \(DemoGuestBinding.sample.bookingReference)") {
                    lookup(DemoGuestBinding.sample.bookingReference)
                }
                .frame(minHeight: 44)
                .accessibilityIdentifier("skipBookingNumber")
                #if BELLBOT_TEST_GUEST
                if testFixturesAllowed { diagnosticCamera }
                #endif
            }
            #if BELLBOT_TEST_GUEST
            if !diagnosticCaptureNotice.isEmpty { Text(diagnosticCaptureNotice).font(.callout) }
            #endif
            if !note.isEmpty {
                Label(note, systemImage: "exclamationmark.circle")
                    .font(.callout).accessibilityIdentifier("checkInNotice")
            }
            // The default models arrive while the guest registers, so the concierge opens ready.
            DefaultModelProgressLine()
            Divider().padding(.top, 4)
            Button { showingHelp = true } label: {
                Label("Front desk assistance", systemImage: "bell")
                    .frame(minHeight: 44)
            }
            .font(.callout.weight(.semibold)).accessibilityIdentifier("checkInHelp")
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    private func scanStep(_ stay: GuestReservation) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            title(testFixturesAllowed ? "Scan your specimen" : "Present your hotel demo ID")
            if !testFixturesAllowed {
                Text("Choose the signed ID for booking \(stay.reference). The iPad will compare its photo with your face.")
                primary("Choose signed demo ID", icon: "person.text.rectangle", id: "signedIDImport") { chooseID(stay) }
                stagedID(stay)
            }
            Text(testFixturesAllowed ? "Frame the whole specimen, capture one page and tap Save." : "Hold the photo side up to the front camera. For a passport, show the photo page. Keep the portrait, printed details and all four corners visible.")
            primary("Open camera", icon: "viewfinder", id: "passportScan") {
                rescan()
                let next = Capture()
                do {
                    if !testFixturesAllowed {
                        if try onReturn(stay.binding) { return }
                        try SignedStayStore.beginAttempt(for: stay.binding, attempt: next.id)
                    }
                    capture = next
                } catch { announce("The iPad could not open this stay. Please visit reception.") }
            }
            #if BELLBOT_TEST_GUEST
            if testFixturesAllowed {
                diagnosticCamera
                VStack(alignment: .leading, spacing: 8) {
                    Text("Device test fixtures").font(.caption.weight(.semibold))
                    Picker("Specimen", selection: $matchingSpecimen) {
                        Text("Guest with a booking").tag(true)
                        Text("Guest without a booking").tag(false)
                    }.pickerStyle(.menu).accessibilityIdentifier("passportPicker")
                    .disabled(fixtureRequest != nil)
                    if fixtureRequest != nil {
                        ProgressView("Reading test specimen with Vision…")
                        Button("Cancel reading", action: rescan).accessibilityIdentifier("passportCancel")
                    } else {
                        Button("Read test specimen") {
                            guard phase == .active else { return }
                            note = ""
                            fixtureRequest = UUID()
                        }.accessibilityIdentifier("passportRead")
                    }
                }
            }
            #endif
            restart
        }
    }

    #if BELLBOT_TEST_GUEST
    private var diagnosticCamera: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button("Save next fictional card for debugging") {
                typing = false
                rescan()
                capture = Capture(saveDiagnosticPage: true)
            }.accessibilityIdentifier("passportSaveDiagnosticCard")
            Text("Opens the camera once and stores one fictional card image locally on this iPad for the operator.")
                .font(.caption)
        }
    }
    #endif

    @ViewBuilder private func review(_ passport: DemoPassport, _ assessment: CheckInAssessment, _ stay: GuestReservation) -> some View {
        let binding = session.confirmableBinding(for: passport)
        title(binding == nil ? "No matching stay" : "Stay found", result: true)
        if let binding {
            VStack(alignment: .leading, spacing: 8) {
                Text(binding.guestName).font(.title2.weight(.medium))
                Text("Booking \(stay.reference)").font(.body.monospaced())
                Text("\(stay.room)  ·  \(stay.nights) \(stay.nights == 1 ? "night" : "nights")")
            }
            .padding(18).frame(maxWidth: .infinity, alignment: .leading)
            .background(.white, in: RoundedRectangle(cornerRadius: 12))
        } else {
            Text("Check that your specimen belongs to this booking, or ask the front desk for help.")
        }
        Text(modelSummary(assessment)).font(.callout)
            .accessibilityValue(assessment.verdict.rawValue).accessibilityIdentifier("passportModelVerdict")
        if binding != nil && (testFixturesAllowed || (signedID?.passport == passport && signedID?.binding == stay.binding)) {
            primary("Confirm and continue", icon: "checkmark", id: "passportConfirm") {
                guard phase == .active, UIApplication.shared.applicationState == .active,
                      let confirmed = session.confirm(passport) else { return }
                onConfirm(confirmed, signedID, scannedDocument?.portrait)
            }
        } else if binding != nil {
            Text("Add your hotel-signed portrait to continue to face verification.")
            primary("Choose signed demo ID", icon: "person.text.rectangle", id: "signedIDImport") { chooseID(stay) }
            stagedID(stay)
        }
        Button("Scan another specimen", action: rescan).accessibilityIdentifier("passportChooseAnother")
        restart
        technicalDetails
    }

    private func title(_ text: String, result: Bool = false) -> some View {
        Text(text).font(.system(.largeTitle, design: .serif).weight(.medium))
            .accessibilityAddTraits(.isHeader).accessibilityFocused($headingFocused)
            .accessibilityIdentifier(result ? "passportVerdict" : "checkInHeading")
            .onAppear { headingFocused = true }
    }

    private func primary(_ label: String, icon: String, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack {
                Text(label).font(.headline)
                Spacer()
                Image(systemName: icon).accessibilityHidden(true)
            }.padding(.vertical, 8)
                .foregroundStyle(.white)
        }.buttonStyle(.borderedProminent).controlSize(.large).accessibilityIdentifier(id)
    }

    private var restart: some View {
        Button("Change booking", action: startOver).accessibilityIdentifier("changeBooking")
    }

    private var progressText: String {
        guard let metrics = session.metrics else { return "Preparing the on-device model…" }
        switch metrics.stage {
        case .loading: return "Preparing the on-device model…"
        case .prefill: return "Reading booking details…"
        case .generating: return "Comparing the specimen…"
        case .completed: return "Finishing the check…"
        }
    }

    private func modelSummary(_ assessment: CheckInAssessment) -> String {
        switch assessment.verdict {
        case .consistent:
            return "Apertus found the name and document ending consistent."
        case .needsReview, .inconsistent:
            let fields = assessment.issues.map { $0 == .nameMismatch ? "guest name" : "document ending" }
            let issues = fields.joined(separator: " and ")
            return assessment.verdict == .needsReview ? "Apertus flagged the \(issues) for review." : "Apertus found a mismatch in the \(issues)."
        }
    }

    @ViewBuilder private var technicalDetails: some View {
        #if BELLBOT_TEST_GUEST
        Button(diagnostics ? "Hide diagnostics" : "Assessment diagnostics") { diagnostics.toggle() }
            .accessibilityIdentifier(diagnostics ? "passportDiagnosticsDone" : "passportDiagnostics")
        if diagnostics {
            Text(session.diagnostics).font(.footnote.monospacedDigit()).accessibilityIdentifier("passportMetrics")
        }
        #endif
    }

    private func lookup(_ bookingReference: String) {
        typing = false
        reference = bookingReference
        do {
            guard let found = try AppGuestDirectory.load().lookup(reference: bookingReference) else {
                announce("We couldn’t find that reference. Check your confirmation and try again.")
                return
            }
            note = ""
            if !testFixturesAllowed, try onReturn(found.binding) { return }
            reservation = found
        } catch { announce("Your booking or enrollment could not be opened. Please ask reception for help.") }
    }

    private func readScannedPassport(_ passport: DemoPassport, attempt: UUID, portrait: Data? = nil) {
        do {
            let stay = try reservation ?? AppGuestDirectory.load().uniqueReservation(matching: passport)
            #if BELLBOT_TEST_GUEST
            if testFixturesAllowed { recordCameraAttempt(attempt, bookingMatch: stay?.matches(passport) ?? false) }
            journey?.scanned(attempt, matching: stay.flatMap { $0.matches(passport) ? $0.binding : nil })
            #endif
            guard let stay else {
                announce("We couldn’t identify a single booking from this ID. Enter your booking reference or ask the front desk.")
                return
            }
            if reservation == nil {
                if !testFixturesAllowed {
                    if try onReturn(stay.binding) { return }
                    try SignedStayStore.beginAttempt(for: stay.binding, attempt: attempt)
                }
                reservation = stay
            }
            if let portrait {
                scannedDocument = (passport, portrait)
                let staged = DemoIDImport.staged("bellbot-demo-guest.bellbotid")
                if let credential = try? verifiedID(at: staged, for: stay), credential.passport == passport {
                    signedID = credential
                }
            }
            session.read(passport, reservation: stay, engine: engine)
        } catch {
            announce("Your booking or enrollment could not be opened. Please ask reception for help.")
        }
    }

    private func chooseID(_ stay: GuestReservation) {
        importingBooking = stay.binding
        importingID = true
    }

    @ViewBuilder private func stagedID(_ stay: GuestReservation) -> some View {
        let url = DemoIDImport.staged("bellbot-demo-guest.bellbotid")
        if FileManager.default.fileExists(atPath: url.path) {
            Button("Present demo ID from this iPad") {
                importingBooking = stay.binding
                importID(.success(url))
            }.accessibilityIdentifier("signedIDFromUSB")
        }
    }

    private func importID(_ selection: Result<URL, Error>) {
        defer { importingBooking = nil }
        guard case let .success(url) = selection, let stay = reservation, stay.binding == importingBooking else { return }
        signedID = nil
        do {
            let verified = try verifiedID(at: url, for: stay)
            guard scannedDocument == nil || scannedDocument?.passport == verified.passport else {
                announce("The scanned document details differ from the signed ID. Please visit reception.")
                return
            }
            signedID = verified
            note = ""
            if case let .assessed(passport, _) = session.state, passport == verified.passport { return }
            #if BELLBOT_TEST_GUEST
            switch session.state {
            case let .assessed(read, _) where session.confirmableBinding(for: read) == stay.binding:
                break
            default:
                journey?.discardPendingScan()
            }
            #endif
            session.read(verified.passport, reservation: stay, engine: engine)
        } catch let error as SignedStayStore.Failure { announce(error.localizedDescription) }
        catch { announce("This ID could not be verified for this booking. Choose a current hotel-signed ID or ask reception.") }
    }

    private func verifiedID(at url: URL, for stay: GuestReservation) throws -> VerifiedHotelID {
        let verified = try SignedHotelID.verify(DemoIDImport.read(url, maximumBytes: SignedHotelID.maximumFileBytes),
                                                issuerPublicKey: SignedStayStore.issuer(), directory: AppGuestDirectory.load())
        guard verified.binding == stay.binding else { throw SignedArrivalError.invalidCredential }
        return verified
    }

    private func announce(_ message: String) {
        note = message
        AccessibilityNotification.Announcement(message).post()
    }

    #if BELLBOT_TEST_GUEST
    private enum CameraFailureReason: String, Encodable {
        case permissionDenied = "permission_denied"
        case unsupported
        case multiplePages = "multiple_pages"
        case invalidDates = "invalid_dates"
        case specimenWatermark = "specimen_watermark"
        case ocr
        case cameraError = "camera_error"
        case unknown

        init(_ message: String) {
            switch message {
            case "Allow camera access in Settings to scan the specimen.": self = .permissionDenied
            case "Document scanning is unavailable on this device.": self = .unsupported
            case "Scan exactly one specimen card and try again.": self = .multiplePages
            case "The specimen dates are invalid or expired.": self = .invalidDates
            case "Scan a fictional hotel card with the SPECIMEN label visible.": self = .specimenWatermark
            case "The image was unreadable. Please scan the specimen again.",
                 "The printed details could not be verified. Include the entire card and try again.": self = .ocr
            case "The camera could not complete the scan. Please try again.": self = .cameraError
            default: self = .unknown
            }
        }
    }

    private func recordCameraAttempt(_ attempt: UUID, bookingMatch: Bool?, failureReason: CameraFailureReason? = nil) {
        struct Receipt: Encodable {
            let source = "rear_camera"
            let status: String
            let date: Date
            let bookingMatch: Bool?
            let failureReason: CameraFailureReason?
        }
        let receipt = Receipt(status: bookingMatch == nil ? "scan_failed" : "read",
                              date: Date(), bookingMatch: bookingMatch, failureReason: failureReason)
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        do {
            let documents = try FileManager.default.url(for: .documentDirectory, in: .userDomainMask,
                                                        appropriateFor: nil, create: true)
            let file = documents.appendingPathComponent("rear-camera-\(attempt.uuidString).json")
            try encoder.encode(receipt).write(to: file, options: .atomic)
        } catch {
            NSLog("BellBot rear-camera test receipt could not be written")
        }
    }

    // Render independent specimen pixels so device tests cross the same Vision and MRZ boundary as the camera.
    private func testImage(for reference: String, matching: Bool) throws -> CGImage {
        let name: String
        let header: String
        let data: String
        switch (matching, reference) {
        case (true, "ML-2048"):
            name = "Alex Morgan"
            header = "P<UTOMORGAN<<ALEX"
            data = "TST0020488CHE9003152<3204197<<<<<<<<<<<<<<04"
        case (true, "ML-3176"):
            name = "Noa Keller"
            header = "P<UTOKELLER<<NOA"
            data = "TST0073163CHE9003152<3204197<<<<<<<<<<<<<<04"
        case (false, _):
            name = "Sam River"
            header = "P<UTORIVER<<SAM"
            data = "TST0020488CHE9003152<3204197<<<<<<<<<<<<<<04"
        default: throw PassportMRZ.ReadError.unreadable
        }
        let rows = ["SPECIMEN", "BellBot Hotel", name,
                    header.padding(toLength: 44, withPad: "<", startingAt: 0), data]
        let format = UIGraphicsImageRendererFormat()
        format.opaque = true
        format.scale = 1
        let size = CGSize(width: 2100, height: 1050)
        let renderer = UIGraphicsImageRenderer(size: size, format: format)
        let font = UIFont(name: "Menlo", size: 68) ?? UIFont.monospacedSystemFont(ofSize: 68, weight: .regular)
        let image = renderer.image { context in
            UIColor.white.setFill()
            context.fill(CGRect(origin: .zero, size: size))
            for (index, row) in rows.enumerated() {
                (row as NSString).draw(at: CGPoint(x: 60, y: 60 + index * 170),
                                       withAttributes: [.font: font, .foregroundColor: UIColor.black])
            }
        }
        guard let result = image.cgImage else { throw PassportMRZ.ReadError.unreadable }
        return result
    }
    #endif

    private func rescan() {
        #if BELLBOT_TEST_GUEST
        journey?.discardPendingScan()
        fixtureRequest = nil
        diagnosticCaptureNotice = ""
        #endif
        capture = nil
        signedID = nil
        scannedDocument = nil
        importingID = false
        importingBooking = nil
        diagnostics = false
        note = ""
        session.reset()
    }

    private func startOver() {
        rescan()
        reference = ""
        reservation = nil
        showingHelp = false
        typing = false
    }
}
