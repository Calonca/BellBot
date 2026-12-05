import ConciergeHarness
import Foundation

/// The concierge's tool choice as a durable pi-durable turn on the iPad: the same harness, prompt and strict decode
/// the TypeScript server runs (`src/server/src/agent/orchestrator.ts`), one conversation per booking reference in
/// SQLite under Application Support.
///
/// The in-process engine answers through `LocalModelServer`, which listens on loopback only. Its reply is
/// constrained by a GBNF grammar to the prompt's JSON form, so the small model cannot answer outside the six tools.
/// Any failure here is the caller's cue to fall back to the plain on-device router.
actor ConciergeHarnessRoute {
    static let shared = ConciergeHarnessRoute()

    /// The prompt's JSON form, exactly as `ConciergeDecode` accepts it.
    static let grammar = #"""
        root ::= "{\"name\": \"stay\", \"arguments\": {}}" | "{\"name\": \"" tool "\", \"arguments\": {\"value\": \"" value "\"}}"
        tool ::= "map" | "navigate" | "nearby" | "ride" | "clarify"
        value ::= [^"\\\r\n]{1,160}
        """#

    private let choice = ModelChoice()
    /// The loopback server stays alive with the harness that talks to it.
    private var opening: Task<(server: LocalModelServer, harness: ConciergeHarness), Error>?

    /// One routing turn; `nil` when the harness ran but the reply was not a valid proposal.
    func route(_ text: String, reference: String, engine: ApertusEngine,
               localModel: LocalApertusModel) async throws -> ConciergeAction? {
        choice.set(localModel)
        let result = try await harness(engine: engine).route(text, reference: reference)
        return result.action
    }

    private func harness(engine: ApertusEngine) async throws -> ConciergeHarness {
        if let opening { return try await opening.value.harness }
        let choice = choice
        let task = Task<(server: LocalModelServer, harness: ConciergeHarness), Error> {
            let server = try LocalModelServer { request in
                let reply = try? await engine.reply(to: request.prompt, grammar: Self.grammar,
                                                    system: request.system, localModel: choice.get())
                return [reply ?? ""]
            }
            try await server.start()
            do {
                let directory = URL.applicationSupportDirectory.appending(path: "ConciergeHarness", directoryHint: .isDirectory)
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                let harness = try await ConciergeHarness.open(databaseURL: directory.appending(path: "concierge.sqlite"),
                                                              localModelURL: server.baseURL, envelope: .jsonForm)
                return (server, harness)
            } catch {
                server.stop()
                throw error
            }
        }
        opening = task
        do {
            return try await task.value.harness
        } catch {
            opening = nil
            throw error
        }
    }

    /// The local model for the request in flight. Routing turns run one at a time (`HybridBridge.runInference`).
    private final class ModelChoice: @unchecked Sendable {
        private let lock = NSLock()
        private var model = LocalApertusModel.mini
        func set(_ next: LocalApertusModel) { lock.withLock { model = next } }
        func get() -> LocalApertusModel { lock.withLock { model } }
    }
}
