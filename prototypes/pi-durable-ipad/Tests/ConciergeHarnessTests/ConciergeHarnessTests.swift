import Foundation
import PiDurableKit
import Testing

@testable import ConciergeHarness

/// What the Swift harness must do, scripted with pi-durable's faux provider so the assertions are about this package's
/// decode and conversation rules, not about a model.
@Suite("Concierge harness")
struct ConciergeHarnessTests {
    /// A unique SQLite path; a test that reopens it must keep the same URL.
    private func temporaryDatabase() throws -> URL {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("concierge-harness-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        return directory.appendingPathComponent("concierge.sqlite")
    }

    /// A harness whose model is the scripted provider `faux` (registration happens before the harness opens).
    private func makeHarness(database: URL, faux: FauxProvider) async throws -> ConciergeHarness {
        let models = Models(builtinProviders: false, catalog: nil)
        try await models.register(faux)
        return try await ConciergeHarness.open(databaseURL: database, models: models, model: faux.model)
    }

    @Test("a native tool call becomes a proposal")
    func nativeToolCall() async throws {
        let database = try temporaryDatabase()
        let faux = FauxProvider()
        let harness = try await makeHarness(database: database, faux: faux)
        try await faux.append(.toolCall("map", ["value": "Basel SBB"]))

        let result = try await harness.route("Where is Basel SBB on the map?", reference: "BK-1042")

        #expect(result.ok)
        #expect(result.action == ConciergeAction(kind: "map", value: "Basel SBB"))
        #expect(result.error == nil)
        #expect(result.detail == nil)
        try await harness.close()
    }

    @Test("the prompt's JSON form is accepted as the fallback")
    func jsonFormFallback() async throws {
        let database = try temporaryDatabase()
        let faux = FauxProvider()
        let harness = try await makeHarness(database: database, faux: faux)
        try await faux.append(
            .text(#"{"name":"navigate","arguments":{"value":"Marktplatz"}}"#), stopReason: .stop)

        let result = try await harness.route("How do I walk to Marktplatz?", reference: "BK-1042")

        #expect(result.ok)
        #expect(result.action == ConciergeAction(kind: "navigate", value: "Marktplatz"))
        try await harness.close()
    }

    @Test("a rejected reply gets the exact guest string, with the diagnostic kept separate")
    func rejectedReply() async throws {
        let database = try temporaryDatabase()
        let faux = FauxProvider()
        let harness = try await makeHarness(database: database, faux: faux)
        try await faux.append(.text("I would rather not."))

        let result = try await harness.route("Book me a tiger.", reference: "BK-1042")

        #expect(result.action == nil)
        // Verbatim from SELECTION_ERROR in src/web-app/dev_server.py, typographic apostrophe included.
        #expect(
            result.error
                == "Apertus couldn’t select a tool. Try a place name and what you’d like to do there.")
        #expect(result.detail?.isEmpty == false)
        #expect(result.detail?.contains("I would rather not.") == true)
        try await harness.close()
    }

    @Test("one conversation per booking reference, reused after close and reopen")
    func oneConversationPerReference() async throws {
        let database = try temporaryDatabase()

        let firstFaux = FauxProvider()
        let first = try await makeHarness(database: database, faux: firstFaux)
        try await firstFaux.append(.toolCall("map", ["value": "Basel SBB"]))
        let firstResult = try await first.route("Where is Basel SBB?", reference: "BK-777")
        #expect(firstResult.action == ConciergeAction(kind: "map", value: "Basel SBB"))
        let created = try await first.conversationID(for: "BK-777")
        #expect(created != nil)
        try await first.close()

        // A new process: new Models, new faux queue, same SQLite file and booking reference.
        let secondFaux = FauxProvider()
        let second = try await makeHarness(database: database, faux: secondFaux)
        try await secondFaux.append(.toolCall("nearby", ["value": "pharmacies"]))
        let reopened = try await second.conversationID(for: "BK-777")
        #expect(reopened == created)

        let secondResult = try await second.route("Any pharmacies near here?", reference: "BK-777")
        #expect(secondResult.action == ConciergeAction(kind: "nearby", value: "pharmacies"))
        let conversations = try await second.conversations()
        #expect(conversations.count == 1)
        #expect(conversations.first?.id == created)
        try await second.close()
    }
}
