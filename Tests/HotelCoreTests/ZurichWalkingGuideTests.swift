import XCTest
@testable import HotelCore

final class ZurichWalkingGuideTests: XCTestCase {
    func testDemoQueriesResolveLocally() {
        XCTAssertEqual(ZurichWalkingGuide.results(for: "Zurich HB").map(\.name), ["Zürich HB"])
        XCTAssertEqual(ZurichWalkingGuide.results(for: "Kunsthaus").map(\.name), ["Kunsthaus Zürich"])
        XCTAssertEqual(ZurichWalkingGuide.results(for: "nearby cafés").map(\.name), ["Café Henrici", "Café Schober"])
        XCTAssertEqual(ZurichWalkingGuide.results(for: "pharmacies").map(\.name), ["Bahnhof Apotheke"])
        XCTAssertTrue(ZurichWalkingGuide.results(for: "Zürich Airport").isEmpty)
    }

    func testEveryListedDestinationHasWalkingDirectionsFromTheHotel() {
        let stops = ZurichWalkingGuide.results(for: "")
        XCTAssertGreaterThanOrEqual(stops.count, 10)
        for stop in stops {
            XCTAssertEqual(stop.path.first, ZurichWalkingGuide.hotel)
            XCTAssertNotEqual(stop.path.last, ZurichWalkingGuide.hotel)
            XCTAssertGreaterThan(stop.minutes, 0)
            XCTAssertFalse(stop.directions.isEmpty)
        }
    }
}
