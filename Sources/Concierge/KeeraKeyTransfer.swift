import Foundation
import LocalAuthentication
import Security

/// A paired Mac requests the same one-time transfer on both apps. Only its status leaves the iPad.
@MainActor
enum KeeraKeyTransfer {
    private static var started = false

    static func startIfRequested() {
        guard !started,
              let request = ProcessInfo.processInfo.environment["BELLBOT_KEERA_TRANSFER_ID"],
              let id = UUID(uuidString: request),
              let bundle = Bundle.main.bundleIdentifier,
              let group = Bundle.main.object(forInfoDictionaryKey: "BellBotKeeraTransferGroup") as? String,
              !group.isEmpty else { return }
        started = true
        let receiver = bundle.hasSuffix(".web")
        let destination = receiver ? bundle : bundle + ".web"
        let slot: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrAccessGroup as String: group,
            kSecAttrService as String: "BellBot.KeeraTransfer." + destination,
            kSecAttrAccount as String: id.uuidString
        ]
        Task {
            do {
                if receiver {
                    try receive(from: slot)
                    record("copied-and-verified", id)
                } else {
                    guard try KeeraKeyStore.isConfigured() else { record("source-key-missing", id); return }
                    let auth = LAContext()
                    record("awaiting-owner", id)
                    guard try await auth.evaluatePolicy(.deviceOwnerAuthentication,
                        localizedReason: "Copy the saved Keera API key from BellBot to BellBot Web on this iPad.") else {
                        record("owner-did-not-authorize", id); return
                    }
                    try stage(in: slot)
                    record("ready-on-ipad", id)
                }
            } catch let error as LAError {
                record("owner-authentication-\(error.code.rawValue)", id)
            } catch let error as TransferFailure {
                record(error.status, id)
            } catch {
                record("private-keychain-unavailable", id)
            }
        }
    }

    private struct TransferFailure: Error {
        let status: String
        init(_ status: String) { self.status = status }
    }

    private static func stage(in slot: [String: Any]) throws {
        let data = Data(try KeeraKeyStore.read().utf8)
        // Only one approved handoff can be pending for this pair of apps.
        var previous = slot
        previous.removeValue(forKey: kSecAttrAccount as String)
        try remove(previous)
        var item = slot
        item[kSecValueData as String] = data
        item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        let status = SecItemAdd(item as CFDictionary, nil)
        guard status == errSecSuccess else { throw TransferFailure("stage-failed-\(status)") }
    }

    private static func receive(from slot: [String: Any]) throws {
        var lookup = slot
        lookup[kSecReturnData as String] = true
        lookup[kSecReturnAttributes as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(lookup as CFDictionary, &result)
        guard status == errSecSuccess else { throw TransferFailure("handoff-unavailable-\(status)") }
        guard let item = result as? [String: Any],
              let created = item[kSecAttrCreationDate as String] as? Date,
              Date().timeIntervalSince(created) < 300,
              let data = item[kSecValueData as String] as? Data,
              let key = String(data: data, encoding: .utf8), !key.isEmpty else {
            try remove(slot)
            throw TransferFailure("handoff-expired-or-invalid")
        }
        try KeeraKeyStore.save(key)
        guard Data(try KeeraKeyStore.read().utf8) == data else { throw TransferFailure("verification-failed") }
        try remove(slot)
    }

    private static func remove(_ query: [String: Any]) throws {
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw TransferFailure("handoff-cleanup-failed-\(status)")
        }
    }

    private static func record(_ status: String, _ id: UUID) {
        let receipt = URL.cachesDirectory.appendingPathComponent("keera-transfer-\(id.uuidString).txt")
        try? Data(status.utf8).write(to: receipt, options: .atomic)
    }
}
