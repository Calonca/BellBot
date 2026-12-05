import Foundation
import Security

/// The hosted BellBot server (`src/server`, on the Daytona sandbox): live places, routes and map tiles, and the
/// concierge answer with its area tools. The page reaches it only through `server.post`, so the token stays in the
/// Keychain, the page's CSP stays `connect-src 'self'`, and only the whitelisted routes can be called.
///
/// Configured like the speech service: `BELLBOT_SERVER_BOOTSTRAP` (`{"baseURL","token"}`) at launch, saved to the
/// Keychain, then unset. Privacy: only the guest's chat line or place query goes there; never document images,
/// extracted fields or face data.
struct HotelServer: Codable {
    let baseURL: URL
    let token: String

    // UNCOMPILED (added on a Linux host, no Xcode): "/api/dev/conversation/end" lets the page end the plain-text path's
    // durable conversation at session end or departure, so the server deletes its turns. It returns JSON like the maps routes.
    static let routes: Set<String> = ["/api/maps/places", "/api/maps/route", "/api/maps/tiles", "/api/dev/answer", "/api/dev/conversation/end"]

    private var isValid: Bool {
        baseURL.scheme?.lowercased() == "https" && baseURL.host?.isEmpty == false &&
        baseURL.user == nil && baseURL.query == nil && baseURL.fragment == nil &&
        (1...1024).contains(token.utf8.count) && !token.contains(where: { $0.isWhitespace })
    }

    private static let item: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "BellBot.Server",
        kSecAttrAccount as String: "hotel-server"
    ]

    static func configured() -> Self? {
        _ = bootstrapError
        var query = item
        query[kSecReturnData as String] = true
        var value: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &value) == errSecSuccess, let data = value as? Data,
              let config = try? JSONDecoder().decode(Self.self, from: data), config.isValid else { return nil }
        return config
    }

    func save() throws {
        guard isValid else { throw HybridFailure("The BellBot server needs an https URL and a token.") }
        let values: [String: Any] = [
            kSecValueData as String: try JSONEncoder().encode(self),
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        ]
        var status = SecItemAdd(Self.item.merging(values) { _, new in new } as CFDictionary, nil)
        if status == errSecDuplicateItem { status = SecItemUpdate(Self.item as CFDictionary, values as CFDictionary) }
        guard status == errSecSuccess else { throw HybridFailure("Could not save the BellBot server.") }
    }

    static let bootstrapError: String? = {
        let variable = "BELLBOT_SERVER_BOOTSTRAP"
        guard let input = ProcessInfo.processInfo.environment[variable] else { return nil }
        unsetenv(variable)
        do { try JSONDecoder().decode(Self.self, from: Data(input.utf8)).save(); return nil }
        catch { return "Could not configure the BellBot server. Check the bootstrap JSON." }
    }()

    private static let session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 25
        configuration.urlCache = nil
        return URLSession(configuration: configuration)
    }()

    /// POST `body` to a whitelisted route. JSON routes answer their JSON; `/api/dev/answer` streams plain text,
    /// which comes back whole as `{ "text": … }`.
    func post(_ path: String, body: [String: Any]) async throws -> Any {
        guard Self.routes.contains(path) else { throw HybridFailure("That server route is not available.") }
        var request = URLRequest(url: baseURL.appending(path: path))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        // Its own header: the Daytona preview proxy keeps Authorization for itself.
        request.setValue("Bearer \(token)", forHTTPHeaderField: "X-BellBot-Authorization")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await Self.session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let json = try? JSONSerialization.jsonObject(with: data)
        guard (200..<300).contains(status) else {
            let message = (json as? [String: Any])?["error"] as? String
            throw HybridFailure(message ?? "The BellBot server answered \(status).")
        }
        if path == "/api/dev/answer" { return ["text": String(decoding: data, as: UTF8.self)] }
        return json ?? [:]
    }
}
