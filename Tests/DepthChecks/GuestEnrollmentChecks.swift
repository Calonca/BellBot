import Foundation

@main
struct GuestEnrollmentChecks {
    static func main() throws {
        func json(_ value: Any) throws -> Data { try JSONSerialization.data(withJSONObject: value) }
        func expectFailure(_ operation: () throws -> Void) {
            do {
                try operation()
                preconditionFailure("Unexpectedly accepted invalid enrollment")
            } catch {}
        }

        let raw = ["coordinates": Array(repeating: 0.5, count: 300)]
        let legacy = try GuestEnrollment.decode(json(raw))
        precondition(legacy.guest == nil)
        let template = legacy.template
        let update = try legacy.bindingUpdate(for: template, guest: .sample)
        let migrated = try GuestEnrollment.decode(update!)
        precondition(migrated.guest == .sample && migrated.template.coordinates == template.coordinates)
        let unchanged = try migrated.bindingUpdate(for: template, guest: .sample)
        precondition(unchanged == nil)

        let other = try GuestEnrollment.decode(json(["coordinates": Array(repeating: 0.501, count: 300)]))
        let unknown = DemoGuestBinding(guestKey: "other", guestName: "Other", bookingReference: "other")
        expectFailure { _ = try legacy.bindingUpdate(for: other.template, guest: .sample) }
        expectFailure { _ = try migrated.bindingUpdate(for: other.template, guest: .sample) }
        expectFailure { _ = try legacy.bindingUpdate(for: template, guest: unknown) }
        expectFailure { _ = try migrated.bindingUpdate(for: template, guest: unknown) }
        expectFailure { _ = try GuestEnrollment.encode(template, guest: unknown) }

        let guest = try JSONSerialization.jsonObject(with: JSONEncoder().encode(DemoGuestBinding.sample))
        let otherGuest = try JSONSerialization.jsonObject(with: JSONEncoder().encode(unknown))
        let invalid: [Any] = [
            ["template": raw], ["guest": NSNull(), "template": raw], ["guest": otherGuest, "template": raw],
            ["guest": guest, "template": ["coordinates": [0]]], ["coordinates": [0]],
            ["guest": guest, "template": raw, "coordinates": raw["coordinates"]!],
            ["guest": NSNull(), "coordinates": raw["coordinates"]!],
            ["coordinates": Array(repeating: 8, count: 300)]
        ]
        for value in invalid {
            expectFailure { _ = try GuestEnrollment.decode(json(value)) }
        }
        print("All guest enrollment checks passed.")
    }
}
