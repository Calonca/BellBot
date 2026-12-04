import Foundation

enum IdentityAttemptOutcome: Codable, Equatable {
    case quality(String)
    case noMatch
    case matched
}

struct IdentityAttempts: Codable, Equatable {
    enum Failure: Error { case blocked, stale }

    private(set) var qualityFailures = 0
    private var active: UUID?
    private var completed: UUID?
    private var result: IdentityAttemptOutcome?

    var blocked: Bool { qualityFailures >= 3 || result == .noMatch }

    var guestText: String {
        switch result {
        case .noMatch:
            return "Your face did not match the guest identity. Please visit reception with your ID."
        case .quality(let cause):
            if blocked { return "\(cause) Three scans could not be completed. Please visit reception with your ID." }
            let remaining = 3 - qualityFailures
            return "\(cause) You have \(remaining) more \(remaining == 1 ? "attempt" : "attempts")."
        case .matched, nil:
            return ""
        }
    }

    mutating func begin(_ attempt: UUID) throws {
        guard !blocked else { throw Failure.blocked }
        guard completed != attempt else { throw Failure.stale }
        active = attempt
    }

    // An identical replay can confirm the preceding commit until a new scan begins.
    @discardableResult
    mutating func record(_ outcome: IdentityAttemptOutcome, attempt: UUID) throws -> Bool {
        if active == nil, completed == attempt, result == outcome { return false }
        guard active == attempt, !blocked else { throw Failure.stale }
        switch outcome {
        case .quality: qualityFailures += 1
        case .noMatch: break
        case .matched: qualityFailures = 0
        }
        active = nil
        completed = attempt
        result = outcome
        return true
    }
}
