import Foundation
import Testing
@testable import HotelCore

@Suite struct DemoPassportCheckInTests {
    @Test func sampleCardMatchesSeededReservation() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let stay = try ReservationStore(fileURL: directory.appendingPathComponent("guest.json")).snapshot.stay
        let binding = try #require(DemoPassportCheckIn.match(.sampleGuest))
        #expect(binding == .sample)
        #expect(binding.guestName == "Alex Morgan")
        #expect(binding.bookingReference == "ML-2048")
        #expect(binding.guestName == stay.guestName)
        #expect(binding.bookingReference == stay.confirmationCode)
        let saved = try JSONEncoder().encode(binding)
        #expect(try JSONDecoder().decode(DemoGuestBinding.self, from: saved) == binding)
    }

    @Test func eachCardFieldMustMatchTheBooking() {
        let card = DemoPassport.sampleGuest
        #expect(DemoPassportCheckIn.match(.unmatchedGuest) == nil)
        for value in ["", "unknown"] {
            #expect(DemoPassportCheckIn.match(.init(givenName: value, surname: card.surname, documentID: card.documentID)) == nil)
            #expect(DemoPassportCheckIn.match(.init(givenName: card.givenName, surname: value, documentID: card.documentID)) == nil)
            #expect(DemoPassportCheckIn.match(.init(givenName: card.givenName, surname: card.surname, documentID: value)) == nil)
        }
    }
}
