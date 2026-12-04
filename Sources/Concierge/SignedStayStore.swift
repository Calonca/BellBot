import Foundation
import Security

@MainActor
enum SignedStayStore {
    enum Failure: LocalizedError {
        case unavailable, missingIssuer, changed, invalidFile

        var errorDescription: String? {
            switch self {
            case .unavailable: return "Unlock the iPad and retry, or ask reception for help."
            case .missingIssuer: return "Ask the operator to add the hotel's public key in Operator setup."
            case .changed: return "This stay changed. Start a fresh check-in."
            case .invalidFile: return "Choose a valid demo file from the hotel."
            }
        }
    }

    private static func query(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: (Bundle.main.bundleIdentifier ?? "Concierge") + ".signed-stays.v1",
         kSecAttrAccount as String: account]
    }

    private static func data(_ account: String) throws -> Data? {
        var request = query(account)
        request[kSecReturnData as String] = true
        var item: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let bytes = item as? Data else { throw Failure.unavailable }
        return bytes
    }

    private static func write(_ bytes: Data, account: String, replacing: Bool) throws {
        var request = query(account)
        let status: OSStatus
        if replacing {
            status = SecItemUpdate(request as CFDictionary, [kSecValueData as String: bytes] as CFDictionary)
        } else {
            request[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            request[kSecValueData as String] = bytes
            status = SecItemAdd(request as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw Failure.unavailable }
    }

    static func provision(_ key: Data) throws {
        guard SignedHotelID.isValidIssuerPublicKey(key) else { throw Failure.invalidFile }
        try write(key, account: "issuer", replacing: data("issuer") != nil)
    }

    static func issuer() throws -> Data {
        guard let key = try data("issuer") else { throw Failure.missingIssuer }
        guard SignedHotelID.isValidIssuerPublicKey(key) else { throw Failure.unavailable }
        return key
    }

    static func current(for guest: DemoGuestBinding) throws -> SignedStayEnrollment? {
        guard let bytes = try data("stay." + guest.guestKey) else { return nil }
        let stay = try JSONDecoder().decode(SignedStayEnrollment.self, from: bytes)
        guard stay.guest == guest, stay.template.isValid else { throw Failure.unavailable }
        return try stay.isCurrent(for: guest, trustedKey: issuer(), now: Date()) ? stay : nil
    }

    static func enroll(_ stay: SignedStayEnrollment) throws {
        guard try stay.isCurrent(for: stay.guest, trustedKey: issuer(), now: Date()),
              try current(for: stay.guest) == nil else { throw Failure.changed }
        let account = "stay." + stay.guest.guestKey
        try write(JSONEncoder().encode(stay), account: account, replacing: data(account) != nil)
    }

    static func erase(for guest: DemoGuestBinding) throws {
        let status = SecItemDelete(query("stay." + guest.guestKey) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw Failure.unavailable }
    }
}

enum DemoIDImport {
    static func staged(_ file: String) -> URL {
        URL.documentsDirectory.appending(path: file)
    }

    static func read(_ url: URL, maximumBytes: Int) throws -> Data {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let values = try url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
        guard values.isRegularFile == true, let size = values.fileSize, (1...maximumBytes).contains(size) else {
            throw SignedStayStore.Failure.invalidFile
        }
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        guard let data = try handle.read(upToCount: maximumBytes + 1), data.count == size else {
            throw SignedStayStore.Failure.invalidFile
        }
        return data
    }
}
