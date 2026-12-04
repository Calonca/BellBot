import XCTest

final class GuestCheckInTests: XCTestCase {
    @MainActor
    func testLobbyShortcutOpensDisposableAlexMorganChat() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchEnvironment["BELLBOT_FORCE_OFFLINE"] = "1"
        app.launch()

        let shortcut = app.buttons["chatAsAlexMorgan"]
        XCTAssertTrue(shortcut.waitForExistence(timeout: 20))
        shortcut.tap()
        XCTAssertTrue(app.staticTexts["sampleChatGuest"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.staticTexts["testGuestMode"].exists)
        let services = app.buttons["Guest services"]
        XCTAssertTrue(services.waitForExistence(timeout: 10))
        services.tap()
        app.buttons["View stay"].tap()
        for detail in ["Alex Morgan", "ML-2048", "River View King"] {
            let row = app.descendants(matching: .any).matching(
                NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", detail, detail)).firstMatch
            XCTAssertTrue(row.waitForExistence(timeout: 10), "Missing sample booking detail: " + detail)
        }
        app.buttons["Close"].tap()
        services.tap()
        app.buttons["End session"].tap()
        XCTAssertTrue(app.staticTexts["checkInLobby"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.staticTexts["sampleChatGuest"].exists)
    }

    @MainActor
    func testLocalAssessmentBeforeGuestAccess() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchEnvironment["BELLBOT_FORCE_OFFLINE"] = "1"
        app.launch()

        let lobby = app.staticTexts["checkInLobby"]
        XCTAssertTrue(lobby.waitForExistence(timeout: 20))
        let sceneReady = NSPredicate(format: "value == %@", "Live lobby")
        let ready = XCTNSPredicateExpectation(predicate: sceneReady, object: lobby)
        XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: 30), .completed)
        capture(app, name: "Interactive 3D lobby")
        let tablet = app.buttons["openGuestTablet"]
        tablet.tap()
        app.buttons["returnToLobby"].tap()
        tablet.tap()
        let read = app.buttons["passportRead"]
        let skip = app.buttons["skipFaceVerification"]
        let start = app.buttons["startTestCheckIn"]
        #if BELLBOT_TEST_GUEST
        XCTAssertTrue(start.waitForExistence(timeout: 20))
        let hadExistingEnrollment = app.staticTexts["Verify your stay"].exists
        start.tap()
        #endif
        let reference = app.textFields["bookingReference"]
        XCTAssertTrue(reference.waitForExistence(timeout: 20))
        capture(app, name: "Arrival lobby")
        let sampleBooking = app.buttons["skipBookingNumber"]
        XCTAssertTrue(sampleBooking.exists)
        XCTAssertTrue(sampleBooking.label.contains("ML-2048"))
        sampleBooking.tap()
        XCTAssertTrue(app.buttons["passportScan"].waitForExistence(timeout: 10))
        app.buttons["changeBooking"].tap()
        XCTAssertTrue(reference.waitForExistence(timeout: 10))
        reference.tap()
        reference.typeText("ML-2048\n")
        XCTAssertTrue(app.buttons["passportScan"].waitForExistence(timeout: 10))
        XCTAssertTrue(read.waitForExistence(timeout: 20), "Expected the guest check-in screen on the test iPad.")
        XCTAssertFalse(skip.exists)
        let picker = app.buttons["passportPicker"]
        picker.tap()
        app.buttons["Guest without a booking"].tap()
        read.tap()

        let verdict = app.staticTexts["passportVerdict"]
        XCTAssertTrue(verdict.waitForExistence(timeout: 150))
        XCTAssertEqual(verdict.label, "No matching stay")
        XCTAssertEqual(app.staticTexts["passportModelVerdict"].value as? String, "inconsistent")
        XCTAssertEqual(app.staticTexts["passportModelVerdict"].label, "Apertus found a mismatch in the guest name.")
        XCTAssertFalse(app.buttons["passportConfirm"].exists)
        XCTAssertFalse(skip.exists)
        try attachDiagnostics(app, name: "Unmatched passport")
        app.buttons["passportChooseAnother"].tap()

        picker.tap()
        app.buttons["Guest with a booking"].tap()
        read.tap()
        XCTAssertTrue(verdict.waitForExistence(timeout: 150))
        XCTAssertEqual(verdict.label, "Stay found")
        XCTAssertEqual(app.staticTexts["passportModelVerdict"].value as? String, "consistent")
        try attachDiagnostics(app, name: "Matching passport")
        capture(app, name: "Stay review")
        let confirm = app.buttons["passportConfirm"]
        XCTAssertTrue(confirm.isEnabled)
        XCTAssertFalse(skip.exists)
        confirm.tap()
        #if BELLBOT_TEST_GUEST
        XCTAssertTrue(skip.waitForExistence(timeout: 10))
        skip.tap()
        XCTAssertTrue(app.buttons["Guest services"].waitForExistence(timeout: 10))
        let endSession = app.buttons["endTestSession"]
        XCTAssertTrue(endSession.waitForExistence(timeout: 10))
        XCTAssertFalse(read.exists)
        endSession.tap()
        XCTAssertTrue(start.waitForExistence(timeout: 10))
        if hadExistingEnrollment {
            XCTAssertTrue(app.staticTexts["Verify your stay"].waitForExistence(timeout: 10))
        }
        #else
        let enroll = app.buttons["faceEnrollmentAction"]
        XCTAssertTrue(enroll.waitForExistence(timeout: 10))
        XCTAssertEqual(enroll.label, "Agree and enroll")
        XCTAssertFalse(skip.exists)
        #endif
    }

    @MainActor
    private func capture(_ app: XCUIApplication, name: String) {
        let screenshot = XCTAttachment(screenshot: app.screenshot())
        screenshot.name = name
        screenshot.lifetime = .keepAlways
        add(screenshot)
    }

    @MainActor
    private func attachDiagnostics(_ app: XCUIApplication, name: String) throws {
        app.buttons["passportDiagnostics"].tap()
        let metrics = app.descendants(matching: .any).matching(identifier: "passportMetrics").firstMatch
        XCTAssertTrue(metrics.waitForExistence(timeout: 10))
        let report = [metrics.label, metrics.value as? String].compactMap { $0 }.joined(separator: "\n")
        let attachment = XCTAttachment(string: report)
        attachment.name = name + " · on-device inference"
        attachment.lifetime = .keepAlways
        add(attachment)
        XCTAssertTrue(report.contains("33 GPU layers"), "Expected all 33 layers on Metal. Received " + report)
        app.buttons["passportDiagnosticsDone"].tap()
    }
}
