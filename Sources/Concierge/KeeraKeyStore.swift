import Foundation
import Security

enum KeeraKeyStore {
    private static var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "BellBot.Keera",
         kSecAttrAccount as String: "api-key"]
    }

    enum Failure: LocalizedError {
        case unavailable, missing

        var errorDescription: String? {
            switch self {
            case .unavailable: return "The iPad Keychain is unavailable. Unlock the iPad and try again."
            case .missing: return "End the guest session and open Operator setup to add a Keera API key."
            }
        }
    }

    static func isConfigured() throws -> Bool {
        let status = SecItemCopyMatching(query as CFDictionary, nil)
        if status == errSecItemNotFound { return false }
        guard status == errSecSuccess else { throw Failure.unavailable }
        return true
    }

    static func read() throws -> String {
        var lookup = query
        lookup[kSecReturnData as String] = true
        var item: CFTypeRef?
        let status = SecItemCopyMatching(lookup as CFDictionary, &item)
        if status == errSecItemNotFound { throw Failure.missing }
        guard status == errSecSuccess, let data = item as? Data,
              let key = String(data: data, encoding: .utf8), !key.isEmpty else { throw Failure.unavailable }
        return key
    }

    static func save(_ key: String) throws {
        let values: [String: Any] = [
            kSecValueData as String: Data(key.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        ]
        var status = SecItemAdd(query.merging(values) { _, new in new } as CFDictionary, nil)
        if status == errSecDuplicateItem {
            status = SecItemUpdate(query as CFDictionary, values as CFDictionary)
        }
        guard status == errSecSuccess else { throw Failure.unavailable }
    }

    static func remove() throws {
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw Failure.unavailable }
    }

    // Swift initializes this once per process, across view and scene recreation.
    static let bootstrapError: String? = {
        let variable = "BELLBOT_KEERA_BOOTSTRAP_KEY"
        guard let supplied = ProcessInfo.processInfo.environment[variable] else { return nil }
        unsetenv(variable)
        let key = supplied.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty else { return nil }
        do { try save(key); return nil }
        catch { return "Could not save the supplied Keera API key. Unlock the iPad and retry setup." }
    }()
}
