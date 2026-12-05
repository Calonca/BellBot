import Foundation
import PiDurableKit

/// Which envelope the router prompt asks for. It only changes the prompt: `ConciergeDecode` accepts native tool
/// calls first and the prompt's JSON form second either way. `jsonForm` exists because a llama-server in front of
/// an on-device model may not emit tool calls; `nativeTools` is the desktop's default and mirrors it.
public enum RouteEnvelope: String, Sendable, Hashable {
    case nativeTools
    case jsonForm
}

/// The outcome of one routing turn, shaped like `dev_server.py`'s `route()` reply.
public struct RouteResult: Sendable, Hashable {
    /// `{kind, value}` when the model chose a tool; `nil` otherwise.
    public let action: ConciergeAction?
    /// The guest-facing failure, exactly `SELECTION_ERROR`, when `action` is `nil`.
    public let error: String?
    /// The diagnostic: model, envelope, stop reason, reply, decode reason. Never shown to the guest.
    public let detail: String?

    public var ok: Bool { action != nil }

    static func accepted(_ action: ConciergeAction) -> RouteResult {
        RouteResult(action: action, error: nil, detail: nil)
    }

    static func rejected(_ error: String, detail: String? = nil) -> RouteResult {
        RouteResult(action: nil, error: error, detail: detail)
    }
}

/// The concierge as a durable pi-durable harness on the device: the Swift analogue of `openOrchestrator()` in
/// `src/server/src/agent/orchestrator.ts`.
///
/// - `Harness.open(.sqlite(at:))` over the app's SQLite file, so a turn survives a crash or a relaunch;
/// - a `Models` collection with a `CustomProvider(.openAICompletions)` pointed at `LocalModelServer`, which fronts
///   the in-process llama.cpp engine;
/// - one conversation per booking reference, resolved through a session document so a reopen finds it again;
/// - `route(text, reference:)` submits one durable turn and decodes the reply with `ConciergeDecode`.
///
/// The tools are proposals. They return `{kind, value}` and touch no store; the guest confirms in the UI, and the
/// durable stay state stays in `SignedStayStore` on the device.
public actor ConciergeHarness {
    /// The guest-facing decode failure (see `ConciergeDecode.selectionError`).
    public static let selectionError = ConciergeDecode.selectionError
    /// What `route` answers for input the desktop dev server also refuses.
    public static let invalidRequest = "Enter a request of up to 1,200 characters."

    private let harness: Harness
    private let model: ModelRef
    private let instructions: String
    private let envelope: RouteEnvelope
    /// References answered in this process, so the common path costs no document read.
    private var answered: [String: ConversationID] = [:]
    /// The durable reference → conversation map (a session document, stored next to the transcripts).
    private let references = Document("bellbot.references", scope: .session, initial: ReferenceMap())

    /// The stored shape. A booking reference is the guest's booking reference string; `unidentified` is the guest
    /// who has none yet, so they still get one conversation instead of a new one per sentence.
    struct ReferenceMap: Codable, Sendable, Hashable {
        var conversations: [String: Int] = [:]
    }

    private init(harness: Harness, model: ModelRef, instructions: String, envelope: RouteEnvelope) {
        self.harness = harness
        self.model = model
        self.instructions = instructions
        self.envelope = envelope
    }

    /// Opens the harness over `databaseURL`, with `models` already carrying the model `model` names.
    ///
    /// This is the test seam: pass `Models` with a `FauxProvider` registered to script the router. The convenience
    /// below builds the on-device provider.
    public static func open(
        databaseURL: URL,
        models: Models,
        model: ModelRef,
        envelope: RouteEnvelope = .nativeTools
    ) async throws -> ConciergeHarness {
        let harness = try await Harness.open(
            .sqlite(at: databaseURL),
            models: models,
            extensions: [ConciergeTools.make(envelope: envelope)])
        return ConciergeHarness(
            harness: harness, model: model, instructions: ConciergePrompt.instructions(for: envelope),
            envelope: envelope)
    }

    /// Opens the harness with a `CustomProvider` pointed at `LocalModelServer`.
    ///
    /// - Parameters:
    ///   - databaseURL: The SQLite file to keep conversations in. Reopening the same file resumes them.
    ///   - localModelURL: The OpenAI-compatible base URL of `LocalModelServer`, such as
    ///     `http://127.0.0.1:8099/v1`.
    ///   - modelID: The model ID the server answers to, as `LocalModelServer` registers it.
    public static func open(
        databaseURL: URL,
        localModelURL: URL,
        modelID: String = "apertus-v1-5-8b",
        envelope: RouteEnvelope = .nativeTools
    ) async throws -> ConciergeHarness {
        // builtinProviders: false — an iPad needs no Anthropic/OpenAI provider catalog, and the catalog fetch must
        // not happen at launch. catalog: nil keeps the package to the models it is given.
        let models = Models(builtinProviders: false, catalog: nil)
        try await models.register(
            CustomProvider(
                id: "local",
                name: "On-device model",
                baseURL: localModelURL,
                api: .openAICompletions,
                models: [.init(id: modelID, name: modelID, contextWindow: 32_768, maxTokens: 2_048)]))
        return try await open(
            databaseURL: databaseURL, models: models, model: ModelRef(provider: "local", modelId: modelID),
            envelope: envelope)
    }

    /// One routing turn: submit the guest's text, wait for the durable turn, decode the reply.
    ///
    /// Throws only for harness failures (storage, model transport, a cancelled wait). A reply that is not a valid
    /// proposal resolves with `ok == false`, `error == selectionError` and the reason in `detail`.
    public func route(_ text: String, reference: String) async throws -> RouteResult {
        let request = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !request.isEmpty, request.unicodeScalars.count <= 1200 else {
            return .rejected(Self.invalidRequest)
        }

        let conversation = try await conversation(for: reference)
        let submission = try await conversation.submit(request)
        try await submission.wait()
        let context = try await conversation.context()
        guard let message = context.messages.compactMap({ message -> AssistantMessage? in
            if case .assistant(let assistant) = message { return assistant }
            return nil
        }).last else {
            return .rejected(Self.selectionError, detail: "the turn produced no assistant message")
        }

        do {
            return .accepted(try ConciergeDecode.decode(message).action)
        } catch {
            return .rejected(Self.selectionError, detail: diagnostic(for: message, error: error))
        }
    }

    /// The conversation for a booking reference, creating it on first use and finding it again after a reopen.
    private func conversation(for reference: String) async throws -> Conversation {
        let key = reference.isEmpty ? "unidentified" : reference
        if let id = answered[key], let existing = try await harness.conversation(id) {
            return existing
        }
        let stored = try await harness.document(references)
        if let id = stored.conversations[key], let existing = try await harness.conversation(ConversationID(id)) {
            answered[key] = existing.id
            return existing
        }
        let created = try await harness.createConversation(
            agent: AgentChange(model: model, instructions: instructions))
        try await harness.update(references) { map in
            map.conversations[key] = created.id.rawValue
        }
        answered[key] = created.id
        return created
    }

    /// Every conversation this harness stores, oldest first.
    public func conversations() async throws -> [ConversationRecord] {
        var records: [ConversationRecord] = []
        var cursor: Cursor?
        repeat {
            let page = try await harness.conversations(limit: 100, after: cursor)
            records.append(contentsOf: page.items)
            cursor = page.next
        } while cursor != nil
        return records
    }

    /// The conversation a booking reference is answered on, without creating one.
    public func conversationID(for reference: String) async throws -> ConversationID? {
        let key = reference.isEmpty ? "unidentified" : reference
        if let id = answered[key] { return id }
        let stored = try await harness.document(references)
        return stored.conversations[key].map { ConversationID($0) }
    }

    /// Settles admitted work and closes the storage. Unfinished runs stay pending until the same file is opened again.
    public func close() async throws {
        try await harness.close()
    }

    private func diagnostic(for message: AssistantMessage, error: Error) -> String {
        let reason: String
        if let decode = error as? ConciergeDecodeError, case .rejected(let why) = decode {
            reason = why
        } else {
            reason = String(describing: error)
        }
        let calls = message.toolCalls
            .map { "\($0.name)(\(JSONValue.object($0.arguments).jsonString))" }
            .joined(separator: ", ")
        let text = message.text.replacingOccurrences(of: "\n", with: "\\n")
        return "model=\(model.modelId) envelope=\(envelope.rawValue) stop=\(message.stopReason.rawValue) "
            + "content=\(String(text.prefix(300))) toolCalls=[\(calls)] reason=\(reason)"
    }
}
