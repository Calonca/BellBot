import Foundation

/// Rows exported from the fictional hotel's reservation directory before the iPad goes offline.
public struct GuestReservation: Codable, Equatable, Sendable {
    public let reference: String
    public let guestName: String
    public let documentEnding: String
    public let room: String
    public let nights: Int
    public let nightlyRateCHF: Int

    public var binding: DemoGuestBinding {
        DemoGuestBinding(guestKey: DemoGuestBinding.key(for: reference), guestName: guestName, bookingReference: reference)
    }

    public func matches(_ passport: DemoPassport) -> Bool {
        // Bookings are often typed without accents: "Muller" matches a card reading "Müller".
        // Cards print surname and given name in either order; a card without a number matches by name.
        [passport.guestName, passport.reversedName].contains { name in
            guestName.compare(name, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame
        } && (passport.documentEnding == nil || passport.documentEnding == documentEnding)
    }

    static let sample = Self(reference: "ML-2048", guestName: "Alex Morgan", documentEnding: "2048",
                             room: "River View King", nights: 3, nightlyRateCHF: 260)
}

public struct GuestDirectory: Sendable {
    public enum InvalidDirectory: Error { case invalidRecord }
    private let reservations: [String: GuestReservation]

    public init(data: Data) throws {
        try self.init(reservations: JSONDecoder().decode([GuestReservation].self, from: data))
    }

    public init(reservations rows: [GuestReservation]) throws {
        var indexed = [String: GuestReservation]()
        for row in rows {
            guard DemoGuestBinding.validReference(row.reference),
                  row.documentEnding.utf8.count == 4,
                  row.documentEnding.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) }),
                  !row.guestName.isEmpty, !row.room.isEmpty,
                  row.guestName.rangeOfCharacter(from: .controlCharacters) == nil,
                  (1...28).contains(row.nights), (1...10000).contains(row.nightlyRateCHF),
                  indexed.updateValue(row, forKey: row.reference) == nil else {
                throw InvalidDirectory.invalidRecord
            }
        }
        guard !indexed.isEmpty else { throw InvalidDirectory.invalidRecord }
        reservations = indexed
    }

    var bindings: [DemoGuestBinding] { reservations.values.map(\.binding) }

    /// Every stay, ordered by booking reference.
    public var all: [GuestReservation] { reservations.values.sorted { $0.reference < $1.reference } }

    public func lookup(reference: String) -> GuestReservation? {
        reservations[reference.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()]
    }

    public func uniqueReservation(matching passport: DemoPassport) -> GuestReservation? {
        let matches = reservations.values.filter { $0.matches(passport) }
        return matches.count == 1 ? matches.first : nil
    }
}
