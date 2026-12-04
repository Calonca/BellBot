import Foundation
import XCTest
@testable import HotelCore

final class PassportMRZTests: XCTestCase {
    private let header = "P<UTOMORGAN<<ALEX".padding(toLength: 44, withPad: "<", startingAt: 0)
    private let data = "TST0020488CHE9003152<3204197<<<<<<<<<<<<<<04"
    private let now = ISO8601DateFormatter().date(from: "2026-12-04T12:00:00Z")!

    func testPrintedSpecimens() throws {
        let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("docs/specimen-passports.html")
        let html = try String(contentsOf: file, encoding: .utf8)
        let cards = html.components(separatedBy: "<article ").dropFirst()
        XCTAssertEqual(cards.count, 2)
        for (card, expected) in zip(cards, [("Alex Morgan", "2048"), ("Noa Keller", "7316")]) {
            XCTAssertTrue(card.contains("<h2>SPECIMEN</h2>"))
            let pre = try XCTUnwrap(card.components(separatedBy: "<pre ").last?.components(separatedBy: "</pre>").first)
            let body = try XCTUnwrap(pre.split(separator: ">", maxSplits: 1).last)
            let rows = body.replacingOccurrences(of: "&lt;", with: "<").components(separatedBy: "\n")
            let passport = try PassportMRZ.parse(lines: ["SPECIMEN"] + rows, now: now)
            XCTAssertEqual(passport.guestName, expected.0)
            XCTAssertEqual(passport.documentEnding, expected.1)
        }
    }

    func testRejectsAmbiguousOrNonSpecimenScans() {
        for lines in [[header, data], ["SPECIMEN", header, data, header, data], ["SPECIMEN", header, data, data],
                      ["SPECIMEN", header.replacingOccurrences(of: "UTO", with: "CHE"), data],
                      ["SPECIMEN", header, String(data.dropLast())]] {
            XCTAssertThrowsError(try PassportMRZ.parse(lines: lines, now: now))
        }
    }

    func testAllCheckDigitsAreEnforced() {
        for index in [9, 19, 27, 42, 43] {
            var changed = Array(data)
            changed[index] = "9"
            XCTAssertThrowsError(try PassportMRZ.parse(lines: ["SPECIMEN", header, String(changed)], now: now))
        }
    }

    func testCheckedButImpossibleDatesAndFutureBirthAreRejected() {
        for row in ["TST0020488CHE9002317<3204197<<<<<<<<<<<<<<00",
                    "TST0020488CHE2612317<3204197<<<<<<<<<<<<<<02",
                    "TST0020488CHE9003152<3204315<<<<<<<<<<<<<<02"] {
            XCTAssertThrowsError(try PassportMRZ.parse(lines: ["SPECIMEN", header, row], now: now)) {
                XCTAssertEqual($0 as? PassportMRZ.ReadError, .invalidDates)
            }
        }
    }

    func testDocumentExpiresAtEndOfPrintedDay() throws {
        let formatter = ISO8601DateFormatter()
        _ = try PassportMRZ.parse(lines: ["SPECIMEN", header, data], now: XCTUnwrap(formatter.date(from: "2032-04-19T23:59:59Z")))
        XCTAssertThrowsError(try PassportMRZ.parse(lines: ["SPECIMEN", header, data], now: XCTUnwrap(formatter.date(from: "2032-04-20T00:00:00Z"))))
    }
}
