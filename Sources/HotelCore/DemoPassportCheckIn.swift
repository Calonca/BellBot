public struct DemoPassport: Equatable, Sendable {
    public let givenName: String
    public let surname: String
    public let documentID: String

    public init(givenName: String, surname: String, documentID: String) {
        self.givenName = givenName
        self.surname = surname
        self.documentID = documentID
    }

    public static let sampleGuest = DemoPassport(
        givenName: "Alex", surname: "Morgan", documentID: "demo-card-with-booking")
    public static let unmatchedGuest = DemoPassport(
        givenName: "Sam", surname: "River", documentID: "demo-card-without-booking")
}

public struct DemoGuestBinding: Codable, Equatable, Sendable {
    public let guestKey: String
    public let guestName: String
    public let bookingReference: String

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
