import Foundation

public struct DemoPassport: Equatable, Sendable {
    public let givenName: String
    public let surname: String
    public let documentID: String

    public init(givenName: String, surname: String, documentID: String) {
        self.givenName = givenName
        self.surname = surname
        self.documentID = documentID
    }

    public var guestName: String { [givenName, surname].filter { !$0.isEmpty }.joined(separator: " ") }

    /// Whether every word of a booking name is printed on the card, in any order: a walk-in booked as
    /// "Alvis" matches a card reading "Kal Alvis", and surname and given name may be swapped.
    public func carries(bookingName: String) -> Bool {
        func words(_ name: String) -> [String] {
            name.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil)
                .split(whereSeparator: { !$0.isLetter }).map(String.init)
        }
        let booked = words(bookingName), printed = Set(words(guestName))
        return !booked.isEmpty && booked.allSatisfy(printed.contains)
    }

    public var documentEnding: String? { documentID.count > 4 ? String(documentID.suffix(4)) : nil }

    public init(mrz: PassportMRZ) {
        let parts = mrz.guestName.split(separator: " ", maxSplits: 1)
        self.init(givenName: parts.first.map(String.init) ?? "", surname: parts.dropFirst().first.map(String.init) ?? "",
                  documentID: "****" + mrz.documentEnding)
    }

    public static let sampleGuest = DemoPassport(
        givenName: "Alex", surname: "Morgan", documentID: "specimen-card-2048")
    public static let unmatchedGuest = DemoPassport(
        givenName: "Sam", surname: "River", documentID: "unmatched-card-2048")
}

public struct DemoGuestBinding: Codable, Equatable, Sendable {
    public let guestKey: String
    public let guestName: String
    public let bookingReference: String

    /// 1 to 16 uppercase letters, digits or hyphens, not starting with a hyphen. The bundled stays use `ML-` and
    /// four digits; a demo guest added in Operator setup may have a code of the operator's choosing.
    static func validReference(_ value: String) -> Bool {
        let bytes = Array(value.utf8)
        guard (1...16).contains(bytes.count), bytes[0] != 45 else { return false }
        return bytes.allSatisfy { (48...57).contains($0) || (65...90).contains($0) || $0 == 45 }
    }

    static func key(for reference: String) -> String {
        reference == "ML-2048" ? "demo-guest-alex-morgan" : "demo-stay-" + reference
    }

    var hasValidKey: Bool {
        Self.validReference(bookingReference) && guestKey == Self.key(for: bookingReference) && !guestName.isEmpty
    }

    public static let sample = DemoGuestBinding(
        guestKey: "demo-guest-alex-morgan",
        guestName: "\(DemoPassport.sampleGuest.givenName) \(DemoPassport.sampleGuest.surname)",
        bookingReference: "ML-2048")
}

public enum DemoPassportCheckIn {
    public static func match(_ passport: DemoPassport) -> DemoGuestBinding? {
        guard passport == .sampleGuest else { return nil }
        return .sample
    }
}
