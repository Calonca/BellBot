import XCTest
@testable import HotelCore

final class IdentityAttemptsTests: XCTestCase {
    private func reload(_ state: IdentityAttempts) throws -> IdentityAttempts {
        try JSONDecoder().decode(IdentityAttempts.self, from: JSONEncoder().encode(state))
    }

    func testThirdQualityFailurePersistsAndExplainsDeskReferral() throws {
        var state = IdentityAttempts()
        for count in 1...3 {
            let attempt = UUID()
            try state.begin(attempt)
            XCTAssertTrue(try state.record(.quality("Face the camera."), attempt: attempt))
            state = try reload(state)
            XCTAssertFalse(try state.record(.quality("Face the camera."), attempt: attempt))
            XCTAssertEqual(state.qualityFailures, count)
            XCTAssertEqual(state.blocked, count == 3)
        }
        XCTAssertTrue(state.guestText.contains("Face the camera."))
        XCTAssertTrue(state.guestText.contains("reception"))
        XCTAssertThrowsError(try state.begin(UUID()))
    }

    func testMatchOnThirdAttemptResetsBudgetForReturn() throws {
        var state = IdentityAttempts()
        for outcome in [IdentityAttemptOutcome.quality("Hold still."), .quality("Hold still."), .matched] {
            let attempt = UUID()
            try state.begin(attempt)
            try state.record(outcome, attempt: attempt)
            state = try reload(state)
        }
        XCTAssertFalse(state.blocked)
        XCTAssertEqual(state.qualityFailures, 0)
        try state.begin(UUID())
    }

    func testNoMatchImmediatelyRequiresReceptionAndRejectsNewOutcomes() throws {
        var state = IdentityAttempts()
        let attempt = UUID()
        try state.begin(attempt)
        try state.record(.noMatch, attempt: attempt)
        state = try reload(state)
        XCTAssertTrue(state.blocked)
        XCTAssertEqual(state.qualityFailures, 0)
        XCTAssertThrowsError(try state.record(.matched, attempt: attempt))
        XCTAssertThrowsError(try state.begin(UUID()))
        XCTAssertTrue(state.guestText.contains("did not match"))
    }

    func testAbandonedScanAndStaleCallbacksDoNotConsumeAttempts() throws {
        let abandoned = UUID(), current = UUID()
        var state = IdentityAttempts()
        try state.begin(abandoned)
        state = try reload(state)
        try state.begin(current)
        XCTAssertThrowsError(try state.record(.quality("Turn slowly."), attempt: abandoned))
        XCTAssertEqual(state.qualityFailures, 0)
        try state.record(.quality("Hold still."), attempt: current)
        try state.begin(UUID())
        XCTAssertThrowsError(try state.record(.quality("Hold still."), attempt: current))
        var reset = IdentityAttempts()
        XCTAssertThrowsError(try reset.record(.matched, attempt: current))
    }
}
