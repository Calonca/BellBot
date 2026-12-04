import XCTest
@testable import HotelCore

final class BaselWalkingGuideTests: XCTestCase {
    func testDemoQueriesResolveLocally() {
        XCTAssertEqual(BaselWalkingGuide.results(for: "Basel SBB").map(\.name), ["Basel SBB"])
        XCTAssertEqual(BaselWalkingGuide.results(for: "Kunstmuseum").map(\.name), ["Kunstmuseum Basel"])
        XCTAssertEqual(BaselWalkingGuide.results(for: "nearby cafés").map(\.name), ["Confiserie Schiesser", "Confiserie Bachmann"])
        XCTAssertEqual(BaselWalkingGuide.results(for: "pharmacies").map(\.name), ["Coop Vitality Apotheke Am Marktplatz"])
        XCTAssertTrue(BaselWalkingGuide.results(for: "Basel Airport").isEmpty)
    }

    func testEveryListedDestinationHasWalkingDirectionsFromTheHotel() {
        let stops = BaselWalkingGuide.results(for: "")
        XCTAssertGreaterThanOrEqual(stops.count, 10)
        for stop in stops {
            XCTAssertEqual(stop.path.first, BaselWalkingGuide.hotel)
            XCTAssertNotEqual(stop.path.last, BaselWalkingGuide.hotel)
            XCTAssertGreaterThan(stop.minutes, 0)
            XCTAssertFalse(stop.directions.isEmpty)
        }
    }
}
