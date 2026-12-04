import Foundation

enum AppGuestDirectory {
    private static let directory = Result {
        guard let url = Bundle.main.url(forResource: "GuestDirectory", withExtension: "json", subdirectory: "robot-sim") else {
            throw GuestDirectory.InvalidDirectory.invalidRecord
        }
        return try GuestDirectory(data: Data(contentsOf: url))
    }

    /// Demo stays the web UI handed over with `arrival.useDemoStay` (Operator setup → Demo guests), by reference.
    /// Memory only: the page hands a stay over again at every booking lookup.
    static var demoStays = [String: GuestReservation]()

    /// The bundled stays plus the demo stays handed over in this run. A demo stay never replaces a bundled one.
    static func load() throws -> GuestDirectory {
        let bundled = try directory.get()
        let demo = demoStays.values.filter { bundled.lookup(reference: $0.reference) == nil }
        guard !demo.isEmpty, let merged = try? GuestDirectory(reservations: bundled.all + demo) else { return bundled }
        return merged
    }

    static func isBundled(_ reference: String) -> Bool {
        (try? directory.get().lookup(reference: reference)) != nil
    }
}
