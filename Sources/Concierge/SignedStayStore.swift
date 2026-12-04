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

    // One Keychain item commits the proof and retry state together.
    private struct StayRecord: Codable {
        let guest: DemoGuestBinding
        var enrollment: SignedStayEnrollment?
        var attempts = IdentityAttempts()
    }

    private static func load(_ guest: DemoGuestBinding) throws -> (StayRecord, Bool) {
        guard guest.hasValidKey else { throw Failure.changed }
        guard let bytes = try data("stay." + guest.guestKey) else {
            return (StayRecord(guest: guest), false)
        }
        let decoder = JSONDecoder()
        let record: StayRecord
        if let saved = try? decoder.decode(StayRecord.self, from: bytes) {
            record = saved
        } else {
            // Existing devices have a bare enrollment in this same account.
            let legacy = try decoder.decode(SignedStayEnrollment.self, from: bytes)
            record = StayRecord(guest: legacy.guest, enrollment: legacy)
        }
        guard record.guest == guest else { throw Failure.changed }
        if let enrollment = record.enrollment {
            guard enrollment.guest == guest, enrollment.template.isValid else { throw Failure.unavailable }
        }
        return (record, true)
    }

    private static func save(_ record: StayRecord, replacing: Bool) throws {
        try write(JSONEncoder().encode(record), account: "stay." + record.guest.guestKey, replacing: replacing)
    }

    static func current(for guest: DemoGuestBinding) throws -> SignedStayEnrollment? {
        guard let stay = try load(guest).0.enrollment else { return nil }
        return try stay.isCurrent(for: guest, trustedKey: issuer(), now: Date()) ? stay : nil
    }

    static func attempts(for guest: DemoGuestBinding) throws -> IdentityAttempts {
        try load(guest).0.attempts
    }

    @discardableResult
    static func beginAttempt(for guest: DemoGuestBinding, attempt: UUID) throws -> IdentityAttempts {
        var (record, exists) = try load(guest)
        try record.attempts.begin(attempt)
        try save(record, replacing: exists)
        return record.attempts
    }

    @discardableResult
    static func record(for guest: DemoGuestBinding, attempt: UUID, outcome: IdentityAttemptOutcome,
                       enrolling stay: SignedStayEnrollment? = nil) throws -> IdentityAttempts {
        var (record, exists) = try load(guest)
        let changed = try record.attempts.record(outcome, attempt: attempt)
        if outcome == .matched {
            let key = try issuer()
            let now = Date()
            let current = record.enrollment.flatMap { $0.isCurrent(for: guest, trustedKey: key, now: now) ? $0 : nil }
            if let stay {
                guard stay.isCurrent(for: guest, trustedKey: key, now: now),
                      changed ? current == nil : current?.identifier == stay.identifier else { throw Failure.changed }
                record.enrollment = stay
            } else if current == nil { throw Failure.changed }
        } else if stay != nil { throw Failure.changed }
        if changed { try save(record, replacing: exists) }
        return record.attempts
    }

    /// Debug / "Try again": forgets the stay's verification attempts (including a sticky noMatch).
    static func clearAttempts(for guest: DemoGuestBinding) throws {
        let (record, exists) = try load(guest)
        guard exists else { return }
        var next = record
        next.attempts = IdentityAttempts()
        try save(next, replacing: true)
    }

    /// Keeps the guest's latest appearance embedding with the current enrollment. Erased with the stay.
    static func rememberAppearance(_ embedding: [Double], for guest: DemoGuestBinding) throws {
        var (record, exists) = try load(guest)
        guard exists, var stay = record.enrollment else { return }
        stay.faceEmbedding = embedding.map(Float.init)
        record.enrollment = stay
        try save(record, replacing: true)
    }

    /// Every current stay with an appearance embedding, for the lobby camera's debug labels.
    static func knownFaces() -> [(guest: DemoGuestBinding, embedding: [Double])] {
        guard let bindings = try? AppGuestDirectory.load().bindings else { return [] }
        return bindings.compactMap { guest in
            guard let stay = try? current(for: guest), let vector = stay.faceEmbedding, vector.count == 256 else { return nil }
            return (guest, vector.map(Double.init))
        }.sorted { $0.guest.guestName < $1.guest.guestName }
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
