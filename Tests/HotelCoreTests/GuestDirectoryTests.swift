import Foundation
import Testing
@testable import HotelCore

@Suite struct GuestDirectoryTests {
    private func fixture() throws -> (Data, GuestDirectory) {
        let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("src/robot-sim/GuestDirectory.json")
        let bytes = try Data(contentsOf: url)
        return (bytes, try GuestDirectory(data: bytes))
    }

    @Test func selectedReservationOwnsTheDocumentAndLedger() throws {
        let (_, directory) = try fixture()
        let alex = try #require(directory.lookup(reference: " ml-2048 "))
        #expect(directory.lookup(reference: DemoGuestBinding.sample.bookingReference)?.binding == .sample)
        let noa = try #require(directory.lookup(reference: "ML-3176"))
        #expect(directory.lookup(reference: "ML-9999") == nil)
        #expect(alex.matches(.sampleGuest))
        #expect(!noa.matches(.sampleGuest))
        #expect(!alex.matches(.unmatchedGuest))
        #expect(noa.matches(DemoPassport(givenName: "NOA", surname: "KELLER", documentID: "****7316")))
        #expect(!noa.matches(DemoPassport(givenName: "Noa", surname: "Keller", documentID: "****2048")))
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: url) }
        let file = url.appendingPathComponent("stay.json")
        let store = try ReservationStore(fileURL: file, reservation: noa)
        let stay = store.snapshot.stay
        #expect(stay.confirmationCode == noa.reference)
        #expect(stay.guestName == "Noa Keller" && stay.roomName == "Garden Twin" && stay.nightlyRateCHF == 210)
        #expect(ReservationStore.calendar.dateComponents([.day], from: stay.checkIn, to: stay.checkOut).day == 2)
        #expect(throws: ReservationError.self) { try ReservationStore(fileURL: file, reservation: alex) }
    }

    @Test func ambiguousDirectoryFailsClosed() throws {
        let (data, _) = try fixture()
        let rows = try #require(try JSONSerialization.jsonObject(with: data) as? [[String: Any]])
        let duplicate = try JSONSerialization.data(withJSONObject: rows + [rows[0]])
        #expect(throws: GuestDirectory.InvalidDirectory.self) { try GuestDirectory(data: duplicate) }
    }

    @Test func scanningWithoutAReferenceRequiresOneMatchingStay() throws {
        let (data, directory) = try fixture()
        #expect(directory.uniqueReservation(matching: .sampleGuest)?.reference == "ML-2048")
        let noa = DemoPassport(givenName: "Noa", surname: "Keller", documentID: "****7316")
        #expect(directory.uniqueReservation(matching: noa)?.reference == "ML-3176")
        #expect(directory.uniqueReservation(matching: .unmatchedGuest) == nil)

        var rows = try #require(JSONSerialization.jsonObject(with: data) as? [[String: Any]])
        var secondStay = rows[0]
        secondStay["reference"] = "ML-8765"
        rows.append(secondStay)
        let twoStays = try GuestDirectory(data: JSONSerialization.data(withJSONObject: rows))
        #expect(twoStays.uniqueReservation(matching: .sampleGuest) == nil)
    }
}
