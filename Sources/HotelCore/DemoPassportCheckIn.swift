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

    static func validReference(_ value: String) -> Bool {
        value.utf8.count == 7 && value.hasPrefix("ML-") && value.utf8.dropFirst(3).allSatisfy { (48...57).contains($0) }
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
