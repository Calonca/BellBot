import Foundation
import XCTest
@testable import HotelCore

final class HelblingSpecimenTests: XCTestCase {
    private func read(marker: String = "NO REAL ID · SPECIMEN", name: String = "ALEX",
                      number: String = "TST002048", birth: String = "15.03.1990",
                      expiry: String = "16 09 2034") throws -> PassportMRZ {
        try HelblingSpecimen.parse(watermark: marker, surname: "MORGAN", givenName: name, number: number,
                                   birth: birth, expiry: expiry, now: Date(timeIntervalSince1970: 1_798_800_000))
    }

    func testReturnsPrintedFieldsIndependentlyOfTheBooking() throws {
        let scan = try read(name: "KIM", number: "TST003176")
        XCTAssertEqual(scan.guestName, "Kim Morgan")
        XCTAssertEqual(scan.documentEnding, "3176")
    }

    func testRequiresCompleteSpecimenWatermarkAndLegibleFields() {
        XCTAssertThrowsError(try read(marker: "SPECIMEN"))
        XCTAssertThrowsError(try read(marker: ""))
        XCTAssertThrowsError(try read(number: "TST00Z048"))
        XCTAssertThrowsError(try read(name: ""))
        XCTAssertThrowsError(try read(name: "AL3X"))
    }

    func testRequiresValidBirthAndUnexpiredCard() {
        XCTAssertThrowsError(try read(expiry: "16 09 2020"))
        XCTAssertThrowsError(try read(expiry: "16 09 20?4"))
        XCTAssertThrowsError(try read(birth: "31.02.1990"))
        XCTAssertThrowsError(try read(birth: "15.03.2030"))
    }
}
