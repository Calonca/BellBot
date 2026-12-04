import Foundation
import Testing
@testable import HotelCore

@Suite final class ReservationTests {
    private var file: URL!
    private var store: ReservationStore!
    private var instant = Date(timeIntervalSince1970: 1_800_000_000)

    init() throws {
        file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            .appendingPathComponent("guest.json")
        store = try ReservationStore(fileURL: file, now: { [unowned self] in self.instant })
    }

    deinit {
        try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
    }

    private func day(_ offset: Int) -> Date {
        ReservationStore.calendar.date(byAdding: .day, value: offset, to: store.snapshot.stay.checkIn)!
    }

    @Test func testCheckoutOnlyMutatesAfterConfirmationAndPersists() throws {
        let old = store.snapshot
        let newDate = day(5)
        let proposal = try store.proposeCheckout(newDate.addingTimeInterval(5400))
        #expect(proposal.detail.contains("CHF 1300"))
        #expect(store.snapshot == old)
        #expect(try store.confirm(proposal).stay.checkOut == newDate)
        #expect(try ReservationStore(fileURL: file).snapshot == store.snapshot)
        #expect(throws: (any Error).self) { try store.confirm(proposal) }
    }

    @Test func testCarBookingEditingAndCancellation() throws {
        let reserve = try store.proposeCar(pickup: day(1), destination: "  Airport  ")
        #expect(store.snapshot.car == nil)
        #expect(try store.confirm(reserve).car?.destination == "Airport")
        #expect(throws: (any Error).self) { try store.proposeCar(pickup: day(1), destination: "Airport") }
        let edit = try store.proposeCar(pickup: day(2), destination: "Main station")
        #expect(try store.confirm(edit).car?.fareCHF == 85)
        #expect(try ReservationStore(fileURL: file).snapshot.car?.destination == "Main station")
        let cancel = try store.proposeCarCancellation()
        #expect(store.snapshot.car != nil)
        #expect(try store.confirm(cancel).car == nil)
        #expect(throws: (any Error).self) { try store.proposeCarCancellation() }
    }

    @Test func testRejectsInvalidRequestsAndOverlappingCheckoutChange() throws {
        let old = store.snapshot
        for date in [day(-1), day(0), old.stay.checkOut, day(29)] {
            #expect(throws: (any Error).self) { try store.proposeCheckout(date) }
        }
        for target in ["", "   ", "Air\nport", String(repeating: "a", count: 101)] {
            #expect(throws: (any Error).self) { try store.proposeCar(pickup: day(2), destination: target) }
        }
        for date in [instant, day(4)] {
            #expect(throws: (any Error).self) { try store.proposeCar(pickup: date, destination: "Airport") }
        }
        #expect(store.snapshot == old)
        try store.confirm(store.proposeCar(pickup: day(3), destination: "Airport"))
        #expect(throws: (any Error).self) { try store.proposeCheckout(day(2)) }
    }

    @Test func testCompetingStoreAndDuplicateProposalsCannotOverwriteConfirmedChanges() throws {
        let other = try ReservationStore(fileURL: file, now: { self.instant })
        let edit = try other.proposeCheckout(day(5))
        let car = try store.proposeCar(pickup: day(2), destination: "Airport")
        let accepted = try store.confirm(car)
        #expect(throws: (any Error).self) { try other.confirm(edit) }
        #expect(other.snapshot == accepted)
        #expect(throws: (any Error).self) { try store.confirm(car) }
        #expect(try ReservationStore(fileURL: file).snapshot == accepted)
    }

    @Test func testExpiredPickupRevalidatedAtConfirmation() throws {
        let car = try store.proposeCar(pickup: instant.addingTimeInterval(60), destination: "Airport")
        instant.addTimeInterval(120)
        #expect(throws: (any Error).self) { try store.confirm(car) }
        #expect(store.snapshot.car == nil)
    }

    @Test func testCorruptFileIsPreserved() throws {
        let data = Data("invalid".utf8)
        try data.write(to: file)
        #expect(throws: (any Error).self) { try ReservationStore(fileURL: file) }
        #expect(try Data(contentsOf: file) == data)
    }

    @Test func testClassifierOnlyAcceptsExactSummariesFromTheRequestFamily() throws {
        let car = try #require(ActionClassifier.request(for: "Can you arrange a taxi?"))
        #expect(car.action(for: " The guest wants to book a car\n") == .bookCar)
        #expect(car.action(for: "The guest wants to see their existing car booking") == .showCar)
        #expect(car.action(for: "The guest wants to cancel their car reservation") == .cancelCar)
        let stay = try #require(ActionClassifier.request(for: "Can I stay another night?"))
        #expect(stay.action(for: "The guest wants to extend their stay") == .changeCheckout)
        #expect(stay.action(for: "The guest wants to see their hotel reservation") == .list)
        for summary in ["", "bookCar", "The guest wants to ask about something else",
                        "The guest wants to extend their stay", "The guest wants to book a car for CHF 1",
                        "The guest wants to book a car\nThe guest wants to cancel their car reservation"] {
            #expect(car.action(for: summary) == nil)
        }
        for input in ["Book a taxi and extend my stay", "Please don't cancel the car",
                      "No taxi please", "What is the weather?", "car " + String(repeating: "x", count: 1197)] {
            #expect(ActionClassifier.request(for: input) == nil)
        }
        let text = "Taxi\n\"malformed-token"
        let quoted = try #require(ActionClassifier.request(for: text))
        #expect(quoted.prompt.contains(#"Taxi\n\"malformed-token"#))
        #expect(!quoted.grammar.contains("malformed-token"))
        #expect(ActionClassifier.request(for: "car " + String(repeating: "x", count: 1196)) != nil)
    }
}
