import Foundation
import Security

struct GuestEnrollment {
    let guest: DemoGuestBinding?
    let template: DepthTemplate

    enum RecordError: Error { case invalid }

    private struct BoundRecord: Codable {
        let guest: DemoGuestBinding
        let template: DepthTemplate
    }

    static func decode(_ data: Data, expectedGuest: DemoGuestBinding = .sample) throws -> GuestEnrollment {
        guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw RecordError.invalid
        }
        let decoder = JSONDecoder()
        let template: DepthTemplate
        let guest: DemoGuestBinding?
        switch Set(object.keys) {
        case ["coordinates"]:
            guard expectedGuest == .sample else { throw RecordError.invalid }
            template = try decoder.decode(DepthTemplate.self, from: data)
            guest = nil
        case ["guest", "template"]:
            let record = try decoder.decode(BoundRecord.self, from: data)
            guard record.guest == expectedGuest, record.guest.hasValidKey else { throw RecordError.invalid }
            template = record.template
            guest = record.guest
        default:
            throw RecordError.invalid
        }
        guard template.isValid else { throw RecordError.invalid }
        return GuestEnrollment(guest: guest, template: template)
    }

    static func encode(_ template: DepthTemplate, guest: DemoGuestBinding) throws -> Data {
        guard template.isValid, guest.hasValidKey else { throw RecordError.invalid }
        return try JSONEncoder().encode(BoundRecord(guest: guest, template: template))
    }

    // Caller has verified the live face against reference. Only a legacy item needs an update.
    func bindingUpdate(for reference: DepthTemplate, guest: DemoGuestBinding) throws -> Data? {
        guard reference.coordinates == template.coordinates, guest.hasValidKey else { throw RecordError.invalid }
        if let existing = self.guest {
            guard existing == guest else { throw RecordError.invalid }
            return nil
        }
        guard guest == .sample else { throw RecordError.invalid }
        return try Self.encode(template, guest: guest)
    }
}

@MainActor
enum GuestTemplateStore {
    private static func query(for guest: DemoGuestBinding) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: (Bundle.main.bundleIdentifier ?? "Concierge") + ".depth.v1",
         kSecAttrAccount as String: guest == .sample ? "demo-guest" : guest.guestKey]
    }

    enum StorageError: Error { case unavailable }

    static func read(for guest: DemoGuestBinding = .sample) throws -> GuestEnrollment? {
        var request = query(for: guest)
        request[kSecReturnData as String] = true
        var item: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = item as? Data else { throw StorageError.unavailable }
        return try GuestEnrollment.decode(data, expectedGuest: guest)
    }

    static func enroll(_ template: DepthTemplate, guest: DemoGuestBinding) throws {
        var request = query(for: guest)
        request[kSecValueData as String] = try GuestEnrollment.encode(template, guest: guest)
        request[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        guard SecItemAdd(request as CFDictionary, nil) == errSecSuccess else { throw StorageError.unavailable }
    }

    static func verifyBinding(for reference: DepthTemplate, guest: DemoGuestBinding) throws {
        guard let enrollment = try read(for: guest) else { throw StorageError.unavailable }
        guard let data = try enrollment.bindingUpdate(for: reference, guest: guest) else { return }
        let attributes: [String: Any] = [kSecValueData as String: data]
        guard SecItemUpdate(query(for: guest) as CFDictionary, attributes as CFDictionary) == errSecSuccess else {
            throw StorageError.unavailable
        }
    }

    static func erase(for guest: DemoGuestBinding) throws {
        let status = SecItemDelete(query(for: guest) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw StorageError.unavailable }
    }
}
