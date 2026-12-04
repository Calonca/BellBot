import Foundation
#if canImport(HotelCore)
import HotelCore
#endif

/// End-to-end diagnostic using the production model and a disposable reservation file.
enum ApertusFlowCheck {
    static func run(engine: ApertusEngine) async throws -> String {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent("reservations.json")
        let store = try ReservationStore(fileURL: file)
        let calendar = ReservationStore.calendar
        let checkout = calendar.date(byAdding: .day, value: 1, to: store.snapshot.stay.checkOut)!
        let pickup = calendar.date(byAdding: .day, value: 1, to: store.snapshot.stay.checkIn)!
        let destination = "EuroAirport Basel"
        let cases: [(String, HotelAction?)] = [
            ("I’d like to extend my stay", .changeCheckout),
            ("Book a car to EuroAirport Basel", .bookCar),
            ("What car have I booked?", .showCar),
            ("Please cancel my car reservation", .cancelCar),
            ("Show my hotel reservation", .list),
            ("What is the capital of Spain?", nil),
            ("Can I move my departure to Friday?", .changeCheckout),
            ("I need a ride to the station", .bookCar),
            ("What time is my driver coming?", .showCar),
            ("Extend my stay and book a cab", nil)
        ]
        for (index, test) in cases.enumerated() {
            let (message, expected) = test
            let action = try await engine.classify(message)
            guard action == expected else {
                throw CheckFailure("“\(message)” returned \(action?.rawValue ?? "unknown"), expected \(expected?.rawValue ?? "unknown").")
            }
            guard index < 2 else { continue }
            let before = store.snapshot
            let proposal: ReservationProposal
            switch action {
            case .changeCheckout: proposal = try store.proposeCheckout(checkout)
            case .bookCar: proposal = try store.proposeCar(pickup: pickup, destination: destination)
            default: continue
            }
            let persisted = try ReservationStore(fileURL: file).snapshot
            guard store.snapshot == before && persisted == before else {
                throw CheckFailure("A proposal changed the reservation before confirmation.")
            }
            try store.confirm(proposal)
        }
        let reopened = try ReservationStore(fileURL: file).snapshot
        guard reopened.stay.checkOut == checkout, reopened.car?.pickup == pickup,
              reopened.car?.destination == destination else {
            throw CheckFailure("Reopened reservations did not contain the confirmed stay and car.")
        }
        return "All ten messages routed correctly. Checkout and car changes persisted only after confirmation."
    }

    private struct CheckFailure: LocalizedError {
        let errorDescription: String?
        init(_ message: String) { errorDescription = message }
    }
}
