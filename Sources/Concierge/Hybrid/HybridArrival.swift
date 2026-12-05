#if canImport(UIKit) && canImport(WebKit)
import Combine
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// PassportCheckInView's arrival logic (enrolled-guest path) without its SwiftUI screen.
/// It reuses PassportAssessmentSession, AppGuestDirectory, SignedHotelID and SignedStayStore unchanged.
@MainActor
final class HybridArrival {
    var onChange: (() -> Void)?
    private let engine: ApertusEngine
    private let session = PassportAssessmentSession()
    private var observer: Any?
    private var reservation: GuestReservation?
    var hasBooking: Bool { reservation != nil }
    var bookingReference: String? { reservation?.reference }
    /// The reservation is a demo stay from the web UI; `demoIDAccepted` once the page checked its demo ID.
    private var demoStay = false
    private var demoIDAccepted = false
    private var signedID: VerifiedHotelID?
    private var scannedDocument: (passport: DemoPassport, portrait: Data)?

    init(engine: ApertusEngine) {
        self.engine = engine
        observer = session.objectWillChange.sink { [weak self] _ in
            DispatchQueue.main.async { self?.onChange?() }
        }
    }

    // MARK: State for the page (no portraits, no document numbers)

    func state() -> [String: Any] {
        var check: [String: Any] = ["state": "idle"]
        var assessedPassport: DemoPassport?
        switch session.state {
        case .idle: break
        case .reading:
            check = ["state": "reading", "progressText": progressText]
        case .failed(let message):
            check = ["state": "failed", "message": message]
        case let .assessed(passport, assessment):
            assessedPassport = passport
            let binding = session.confirmableBinding(for: passport)
            check = ["state": "assessed", "verdict": assessment.verdict.rawValue,
                     "issues": assessment.issues.map(\.rawValue), "eligible": binding != nil,
                     "guestName": binding?.guestName ?? ""]
        }
        let room: Any = reservation.map { ["reference": $0.reference, "guestName": $0.guestName, "room": $0.room, "nights": $0.nights] as [String: Any] as Any } ?? NSNull()
        var holdsID = reservation != nil && signedID?.binding == reservation?.binding
            && (assessedPassport == nil || signedID?.passport == assessedPassport)
        // A scanned ID card with a printed portrait stands in for the hotel-signed ID: the face is matched to it.
        let portraitFromID = signedID == nil && scannedPortrait(for: assessedPassport) != nil
        if portraitFromID { holdsID = true }
        if demoStay && demoIDAccepted, let stay = reservation {
            // The page checked the demo ID; no document was read and no portrait is held.
            check = ["state": "assessed", "verdict": "consistent", "issues": [String](), "eligible": true, "guestName": stay.guestName]
            holdsID = true
        }
        let demo: Any = demoStay ? (["guestName": reservation?.guestName ?? ""] as Any) : (NSNull() as Any)
        return ["reservation": room, "check": check, "signedID": holdsID, "demoGuest": demo,
                "photoSideRead": scannedDocument != nil, "portraitFromID": portraitFromID,
                "stagedIDAvailable": !demoStay && FileManager.default.fileExists(atPath: DemoIDImport.staged("bellbot-demo-guest.bellbotid").path)]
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

    // MARK: Steps

    func lookup(_ reference: String, scanner: DepthScanner) throws -> Bool {
        let found: GuestReservation?
        do { found = try AppGuestDirectory.load().lookup(reference: reference) }
        catch { throw HybridFailure("Your booking or enrollment could not be opened. Please ask reception for help.") }
        guard let found else { throw HybridFailure("We couldn’t find that reference. Check your confirmation and try again.") }
        do {
            if try scanner.returning(found.binding) { return true }
        } catch { throw HybridFailure("Your booking or enrollment could not be opened. Please ask reception for help.") }
        reservation = found
        demoStay = AppGuestDirectory.demoStays[found.reference] != nil
        demoIDAccepted = false
        onChange?()
        return false
    }

    /// Registers a demo guest from the web UI (Operator setup or Add guest) without starting a check-in.
    static func registerDemoStay(_ args: [String: Any]) throws -> GuestReservation {
        let reference = (args["reference"] as? String ?? "").uppercased()
        let name = args["guestName"] as? String ?? ""
        let room = args["room"] as? String ?? ""
        let nights = (args["nights"] as? NSNumber)?.intValue ?? 0
        guard DemoGuestBinding.validReference(reference), !AppGuestDirectory.isBundled(reference),
              reference != SelfieDemoStay.reservation.reference, (1...81).contains(name.count), (1...40).contains(room.count),
              (1...28).contains(nights), name == name.trimmingCharacters(in: .whitespacesAndNewlines),
              name.rangeOfCharacter(from: .controlCharacters) == nil, room.rangeOfCharacter(from: .controlCharacters) == nil else {
            throw HybridFailure("This demo guest could not be added. Check the name and booking code.")
        }
        let stay = GuestReservation(reference: reference, guestName: name, documentEnding: "0000", room: room,
                                    nights: nights, nightlyRateCHF: SelfieDemoStay.reservation.nightlyRateCHF)
        AppGuestDirectory.demoStays[reference] = stay
        return stay
    }

    /// A demo guest from the web UI's Operator setup: the page sends the stay, never a bundled booking's code.
    func useDemoStay(_ args: [String: Any], scanner: DepthScanner) throws -> Bool {
        let stay: GuestReservation
        do { stay = try Self.registerDemoStay(args) }
        catch { throw HybridFailure("This demo guest could not be checked in. Check them in Operator setup.") }
        do {
            if try scanner.returning(stay.binding) { return true }
        } catch { throw HybridFailure("Your booking or enrollment could not be opened. Please ask reception for help.") }
        startOver()
        reservation = stay
        demoStay = true
        onChange?()
        return false
    }

    /// The page checked this demo stay's demo ID (js/demo-guests.js). Nothing here verifies it: it is a demo.
    func acceptDemoID(_ args: [String: Any]) throws {
        guard demoStay, let stay = reservation, args["reference"] as? String == stay.reference,
              args["guestName"] as? String == stay.guestName else {
            throw HybridFailure("This demo ID belongs to another booking. Change the booking or ask the front desk.")
        }
        session.reset()
        demoIDAccepted = true
        onChange?()
    }

    /// The demo stay to enroll once its demo ID was accepted; nil for every other booking.
    func confirmDemo() -> DemoGuestBinding? {
        guard demoStay, demoIDAccepted, let stay = reservation else { return nil }
        return stay.binding
    }

    /// Shows FrontDocumentCamera natively over the page and waits for it.
    func scanID(scanner: DepthScanner, presenter: UIViewController, autoCapture: Bool = false, onPrompt: @escaping (String) -> Void) async throws -> [String: Any] {
        rescan()
        let attempt = UUID()
        if let stay = reservation {
            do {
                if try scanner.returning(stay.binding) { return ["status": "returning"] }
                try SignedStayStore.beginAttempt(for: stay.binding, attempt: attempt)
            } catch { throw HybridFailure("The iPad could not open this stay. Please visit reception.") }
        }
        let outcome = await HybridDocumentCamera.capture(over: presenter, autoCapture: autoCapture, onPrompt: onPrompt)
        guard UIApplication.shared.applicationState == .active else { return ["status": "cancelled"] }
        switch outcome {
        case .cancelled:
            return ["status": "cancelled"]
        case let .failed(message, quality):
            guard quality, let stay = reservation else { throw HybridFailure(message) }
            do {
                let result = try SignedStayStore.record(for: stay.binding, attempt: attempt, outcome: .quality(message))
                if result.blocked, try scanner.returning(stay.binding) { return ["status": "returning"] }
                throw HybridFailure(result.guestText)
            } catch let failure as HybridFailure { throw failure }
            catch { throw HybridFailure("The scan result could not be saved. Please visit reception.") }
        case let .read(record, portrait):
            return ["status": try readScannedPassport(DemoPassport(mrz: record), attempt: attempt, portrait: portrait, scanner: scanner)]
        }
    }

    private func readScannedPassport(_ passport: DemoPassport, attempt: UUID, portrait: Data, scanner: DepthScanner) throws -> String {
        do {
            guard let stay = try reservation ?? AppGuestDirectory.load().uniqueReservation(matching: passport) else {
                throw HybridFailure("We couldn’t identify a single booking from this ID. Enter your booking reference or ask the front desk.")
            }
            if reservation == nil {
                if try scanner.returning(stay.binding) { return "returning" }
                try SignedStayStore.beginAttempt(for: stay.binding, attempt: attempt)
                reservation = stay
            }
            scannedDocument = (passport, portrait)
            let staged = DemoIDImport.staged("bellbot-demo-guest.bellbotid")
            if let credential = try? verifiedID(at: staged, for: stay), credential.passport == passport {
                signedID = credential
            }
            session.read(passport, reservation: assessmentReservation(stay, passport), engine: engine)
            onChange?()
            return "read"
        } catch let failure as HybridFailure { throw failure }
        catch { throw HybridFailure("Your booking or enrollment could not be opened. Please ask reception for help.") }
    }

    /// A demo stay has no real document number: its scanned (mock) card is checked by name only.
    private func assessmentReservation(_ stay: GuestReservation, _ passport: DemoPassport) -> GuestReservation {
        guard demoStay, let ending = passport.documentEnding else { return stay }
        return GuestReservation(reference: stay.reference, guestName: stay.guestName, documentEnding: ending,
                                room: stay.room, nights: stay.nights, nightlyRateCHF: stay.nightlyRateCHF)
    }

    private func scannedPortrait(for passport: DemoPassport?) -> Data? {
        guard let passport, let scannedDocument, scannedDocument.passport == passport, !scannedDocument.portrait.isEmpty else { return nil }
        return scannedDocument.portrait
    }

    func chooseSignedID(presenter: UIViewController) async throws -> [String: Any] {
        guard reservation != nil else { throw HybridFailure("Find your booking first.") }
        guard let url = await HybridDocumentPicker.pick(over: presenter) else { return ["status": "cancelled"] }
        try importID(url)
        return ["status": "accepted"]
    }

    func importID(_ url: URL) throws {
        guard let stay = reservation else { throw HybridFailure("Find your booking first.") }
        signedID = nil
        defer { onChange?() }
        let verified: VerifiedHotelID
        do { verified = try verifiedID(at: url, for: stay) }
        catch let error as SignedStayStore.Failure { throw HybridFailure(error.localizedDescription) }
        catch { throw HybridFailure("This ID could not be verified for this booking. Choose a current hotel-signed ID or ask reception.") }
        guard scannedDocument == nil || scannedDocument?.passport == verified.passport else {
            throw HybridFailure("The scanned document details differ from the signed ID. Please visit reception.")
        }
        signedID = verified
        if case let .assessed(passport, _) = session.state, passport == verified.passport { return }
        session.read(verified.passport, reservation: stay, engine: engine)
    }

    private func verifiedID(at url: URL, for stay: GuestReservation) throws -> VerifiedHotelID {
        let verified = try SignedHotelID.verify(DemoIDImport.read(url, maximumBytes: SignedHotelID.maximumFileBytes),
                                                issuerPublicKey: SignedStayStore.issuer(), directory: AppGuestDirectory.load())
        guard verified.binding == stay.binding else { throw SignedArrivalError.invalidCredential }
        return verified
    }

    /// Returns what DepthScanner.confirmCheckIn needs. The portrait stays native.
    func confirm() throws -> (DemoGuestBinding, VerifiedHotelID?, Data?) {
        guard let stay = reservation, case let .assessed(passport, _) = session.state,
              (signedID?.passport == passport && signedID?.binding == stay.binding)
                || (signedID == nil && scannedPortrait(for: passport) != nil),
              let binding = session.confirm(passport) else {
            throw HybridFailure("Add your hotel-signed portrait to continue to face verification.")
        }
        return (binding, signedID, scannedDocument?.portrait)
    }

    func rescan() {
        demoIDAccepted = false
        signedID = nil
        scannedDocument = nil
        session.reset()
        onChange?()
    }

    func startOver() {
        reservation = nil
        demoStay = false
        rescan()
    }
}

/// FrontDocumentCamera presented over the web view; resolves once with what it read.
@MainActor
enum HybridDocumentCamera {
    enum Outcome {
        case read(PassportMRZ, Data)
        case cancelled
        case failed(String, Bool)
    }

    static func capture(over presenter: UIViewController, autoCapture: Bool = false, onPrompt: @escaping (String) -> Void) async -> Outcome {
        await withCheckedContinuation { (continuation: CheckedContinuation<Outcome, Never>) in
            var done = false
            weak var host: UIViewController?
            @MainActor func finish(_ outcome: Outcome) {
                guard !done else { return }
                done = true
                host?.dismiss(animated: true)
                continuation.resume(returning: outcome)
            }
            let camera = FrontDocumentCamera(onRead: { record, portrait in finish(.read(record, portrait)) },
                                             onCancel: { finish(.cancelled) },
                                             onFailure: { message, quality in finish(.failed(message, quality)) },
                                             onPrompt: onPrompt,
                                             autoCapture: autoCapture)
            let controller = UIHostingController(rootView: camera)
            controller.isModalInPresentation = true
            host = controller
            presenter.present(controller, animated: true)
        }
    }
}

/// UIDocumentPickerViewController, which reports cancellation (SwiftUI's fileImporter does not).
@MainActor
final class HybridDocumentPicker: NSObject, UIDocumentPickerDelegate {
    private var continuation: CheckedContinuation<URL?, Never>?
    private var keepAlive: HybridDocumentPicker?

    static func pick(over presenter: UIViewController) async -> URL? {
        let picker = HybridDocumentPicker()
        return await withCheckedContinuation { (continuation: CheckedContinuation<URL?, Never>) in
            picker.continuation = continuation
            picker.keepAlive = picker
            let controller = UIDocumentPickerViewController(forOpeningContentTypes: [.data], asCopy: false)
            controller.allowsMultipleSelection = false
            controller.delegate = picker
            presenter.present(controller, animated: true)
        }
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) { finish(urls.first) }
    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { finish(nil) }

    private func finish(_ url: URL?) {
        continuation?.resume(returning: url)
        continuation = nil
        keepAlive = nil
    }
}
#endif
