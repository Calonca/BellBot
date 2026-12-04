import Foundation

@main
enum KeeraLiveFlowChecks {
    private struct UnexpectedRoute: LocalizedError {
        let expected: HotelAction
        var errorDescription: String? { "Expected the \(expected.rawValue) action." }
    }

    static func main() async {
        guard let key = readLine(), !key.isEmpty else {
            print("Supply the Keera key on standard input.")
            exit(2)
        }
        var failures = 0
        for model in KeeraModel.allCases {
            do {
                try await exercise(model, key: key)
                print("PASS \(model.rawValue) · checkout and car confirmed and reopened")
            } catch {
                print("FAIL \(model.rawValue) · \(error.localizedDescription)")
                failures += 1
            }
        }
        if failures > 0 { exit(1) }
    }

    private static func exercise(_ model: KeeraModel, key: String) async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent("sample.json")
        let store = try ReservationStore(fileURL: file)
        let client = KeeraClient()
        let calendar = ReservationStore.calendar
        let checkout = calendar.date(byAdding: .day, value: 1, to: store.snapshot.stay.checkOut)!
        let pickup = calendar.date(byAdding: .day, value: 1, to: store.snapshot.stay.checkIn)!
        for (message, expected) in [("Please extend my stay by one night.", HotelAction.changeCheckout),
                                    ("Please book a car to the airport.", HotelAction.bookCar)] {
            let before = store.snapshot
            guard try await client.classify(message, model: model, apiKey: key) == expected else {
                throw UnexpectedRoute(expected: expected)
            }
            let proposal = try expected == .changeCheckout
                ? store.proposeCheckout(checkout)
                : store.proposeCar(pickup: pickup, destination: "Airport")
            let unchanged = try ReservationStore(fileURL: file).snapshot
            precondition(unchanged == before)
            try store.confirm(proposal)
        }
        let saved = try ReservationStore(fileURL: file).snapshot
        precondition(saved.stay.checkOut == checkout && saved.car?.pickup == pickup && saved.car?.destination == "Airport")
    }
}
