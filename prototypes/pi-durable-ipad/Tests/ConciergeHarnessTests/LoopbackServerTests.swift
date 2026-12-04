import Foundation
import Testing

@testable import ConciergeHarness

/// The iPad path end to end on a Mac: the harness, the real loopback `LocalModelServer`, and a responder that answers
/// in the prompt's JSON form, as the on-device engine does under its grammar.
@Suite("Loopback model server")
struct LoopbackServerTests {
    final class Seen: @unchecked Sendable {
        private let lock = NSLock()
        private var requests: [LocalModelRequest] = []
        func add(_ request: LocalModelRequest) { lock.withLock { requests.append(request) } }
        var all: [LocalModelRequest] { lock.withLock { requests } }
    }

    @Test("a JSON-form reply through the loopback server becomes a proposal, one model request per turn")
    func jsonFormThroughLoopback() async throws {
        let seen = Seen()
        let server = try LocalModelServer(port: 18_099) { request in
            seen.add(request)
            return [#"{"name": "navigate", "#, #""arguments": {"value": "Marktplatz"}}"#]
        }
        try await server.start()
        defer { server.stop() }

        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let harness = try await ConciergeHarness.open(
            databaseURL: directory.appendingPathComponent("concierge.sqlite"),
            localModelURL: server.baseURL, envelope: .jsonForm)

        let result = try await harness.route("How do I walk to Marktplatz?", reference: "BK-1")
        #expect(result.action == ConciergeAction(kind: "navigate", value: "Marktplatz"))
        #expect(server.requestCount == 1)
        let request = try #require(seen.all.first)
        #expect(request.prompt == "How do I walk to Marktplatz?")
        #expect(request.system.contains("Reply with one JSON object with keys name and arguments"))
        print("loopback: system prompt \(request.system.count) characters, \(request.tools.count) tools")
        try await harness.close()
    }
}
