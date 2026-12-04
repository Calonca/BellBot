#if BELLBOT_TEST_GUEST
import Foundation
import SwiftUI

private struct GuestJourneyKey: EnvironmentKey {
    static let defaultValue: GuestJourneyEvidence? = nil
}

extension EnvironmentValues {
    var guestJourney: GuestJourneyEvidence? {
        get { self[GuestJourneyKey.self] }
        set { self[GuestJourneyKey.self] = newValue }
    }
}

@MainActor
final class GuestJourneyEvidence {
    enum Stage: String, Codable {
        case gateOpened, rearCameraMatched, signedPortraitEnrolled, returningGuestVerified, conciergeUnlocked
        case microphoneStarted, transcriptReady, replyPlaybackFinished
    }

    private struct Event: Codable {
        let stage: Stage
        let time: Date
        let cameraAttemptID: UUID?
    }

    // Valid only during the main-actor synchronous authentication callback.
    private(set) static var authenticating: GuestJourneyEvidence?

    private var pendingScan: (attempt: UUID, guest: DemoGuestBinding)?
    private var admittedScan: (attempt: UUID, guest: DemoGuestBinding)?

    func scanned(_ attempt: UUID, matching guest: DemoGuestBinding?) {
        pendingScan = guest.map { (attempt, $0) }
    }

    func discardPendingScan() {
        pendingScan = nil
    }

    func admit(_ guest: DemoGuestBinding?) {
        admittedScan = pendingScan?.guest == guest ? pendingScan : nil
        discardPendingScan()
    }

    private let id: UUID
    private let request: URL
    private let receipt: URL
    private var events = [Event]()

    private init(id: UUID, request: URL, directory: URL) {
        self.id = id
        self.request = request
        receipt = directory.appendingPathComponent("guest-journey-\(id.uuidString).json")
    }

    static func arm(in directory: URL = URL.documentsDirectory) -> GuestJourneyEvidence? {
        let request = directory.appendingPathComponent("guest-journey-request.txt")
        guard let id = requestedID(at: request) else { return nil }
        let run = GuestJourneyEvidence(id: id, request: request, directory: directory)
        guard !FileManager.default.fileExists(atPath: run.receipt.path) else { return nil }
        run.record(.gateOpened)
        return run.events.isEmpty ? nil : run
    }

    private static func requestedID(at file: URL) -> UUID? {
        guard let text = try? String(contentsOf: file, encoding: .utf8) else { return nil }
        return UUID(uuidString: text.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    static func authenticated(_ run: GuestJourneyEvidence?, guest: DemoGuestBinding, proof: Stage, perform: () -> Void) {
        if let run, let scan = run.admittedScan, scan.guest == guest {
            run.record(.rearCameraMatched, cameraAttemptID: scan.attempt)
            run.record(proof)
            run.admittedScan = nil
            authenticating = run.events.last?.stage == proof ? run : nil
        } else {
            authenticating = nil
        }
        defer { authenticating = nil }
        perform()
    }

    func record(_ stage: Stage, cameraAttemptID: UUID? = nil) {
        guard Self.requestedID(at: request) == id else { return }
        switch (events.last?.stage, stage) {
        case (nil, .gateOpened),
             (.gateOpened, .rearCameraMatched) where cameraAttemptID != nil,
             (.rearCameraMatched, .signedPortraitEnrolled), (.rearCameraMatched, .returningGuestVerified),
             (.signedPortraitEnrolled, .conciergeUnlocked), (.returningGuestVerified, .conciergeUnlocked),
             (.conciergeUnlocked, .microphoneStarted), (.microphoneStarted, .transcriptReady),
             (.transcriptReady, .replyPlaybackFinished):
            break
        default:
            return
        }
        let updated = events + [Event(stage: stage, time: Date(), cameraAttemptID: cameraAttemptID)]
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        do {
            try encoder.encode(updated).write(to: receipt, options: .atomic)
            events = updated
        } catch {
            NSLog("BellBot could not write the guest journey test receipt")
        }
    }
}
#endif
