import Foundation
import llama
#if canImport(HotelCore)
import HotelCore
#endif

struct WayfinderTurn: Sendable {
    let guest: Bool
    let text: String
}

/// Runs one independent turn at a time. Only the read-only weights survive across turns.
actor ApertusEngine {
    private static let backend: Void = llama_backend_init()
    private static let contextSize = 2048
    private static let batchSize = 128
    private static let outputLimit = 96

    private let modelURL: URL?
    private var loadedModel: LoadedModel?

    init(modelURL: URL? = Bundle.main.url(forResource: "ApertusMini", withExtension: "gguf")) {
        self.modelURL = modelURL
    }

    func classify(_ message: String) async throws -> HotelAction? {
        try Task.checkCancellation()
        guard let request = ActionClassifier.request(for: message) else { return nil }
        let summary = try await reply(to: request.prompt, grammar: request.grammar)
        return request.action(for: summary)
    }

    func reply(to prompt: String, grammar: String? = nil, system: String = "", history: [WayfinderTurn] = []) async throws -> String {
        try Task.checkCancellation()
        guard !prompt.isEmpty, prompt.utf8.count <= 24_576 else { throw Failure.inputSize }
        guard let modelURL else { throw Failure.missingModel }
        if loadedModel == nil {
            _ = Self.backend
            loadedModel = try LoadedModel(url: modelURL)
        }
        guard let model = loadedModel?.pointer, let vocab = llama_model_get_vocab(model) else {
            throw Failure.load
        }
        try Task.checkCancellation()

        // Encode guest text separately so it cannot introduce model role delimiters.
        let prefix = "<s><SPECIAL_61>" + system + "<SPECIAL_62><SPECIAL_63>Deliberation: disabled\nTool Capabilities: disabled<SPECIAL_64>"
        var input = try tokenize(prefix, vocab: vocab, special: true)
        let userStart = try tokenize("<SPECIAL_65>", vocab: vocab, special: true)
        let userEnd = try tokenize("<SPECIAL_66>", vocab: vocab, special: true)
        let assistantStart = try tokenize("<SPECIAL_67>", vocab: vocab, special: true)
        let assistantEnd = try tokenize("<SPECIAL_68>", vocab: vocab, special: true)
        let current = userStart + (try tokenize(prompt, vocab: vocab, special: false)) + userEnd + assistantStart
        var remaining = Self.contextSize - Self.outputLimit - input.count - current.count
        guard remaining >= 0 else { throw Failure.inputSize }
        var recent: [[llama_token]] = []
        for turn in history.suffix(8).reversed() {
            guard !turn.text.isEmpty, let content = try? tokenize(turn.text, vocab: vocab, special: false) else { break }
            let tokens = turn.guest ? userStart + content + userEnd : assistantStart + content + assistantEnd
            guard tokens.count <= remaining else { break }
            recent.append(tokens)
            remaining -= tokens.count
        }
        input += recent.reversed().flatMap { $0 }
        input += current

        var params = llama_context_default_params()
        params.n_ctx = UInt32(Self.contextSize)
        params.n_batch = UInt32(Self.batchSize)
        params.n_ubatch = params.n_batch
        params.n_threads = Int32(min(4, ProcessInfo.processInfo.activeProcessorCount))
        params.n_threads_batch = params.n_threads
        guard let context = llama_init_from_model(model, params) else { throw Failure.memory }
        defer { llama_free(context) }
        guard let batch = llama_batch_ext_init(context) else { throw Failure.memory }
        defer { llama_batch_ext_free(batch) }
        guard let sampler = llama_sampler_chain_init(llama_sampler_chain_default_params()) else { throw Failure.memory }
        defer { llama_sampler_free(sampler) }

        if let grammar {
            guard let constraint = llama_sampler_init_grammar(vocab, grammar, "root") else { throw Failure.inference }
            llama_sampler_chain_add(sampler, constraint)
        }
        guard let greedy = llama_sampler_init_greedy() else { throw Failure.memory }
        llama_sampler_chain_add(sampler, greedy)

        var position: Int32 = 0
        func decode(_ tokens: ArraySlice<llama_token>, requestLastLogits: Bool) throws {
            try Task.checkCancellation()
            llama_batch_ext_clear(batch)
            for index in tokens.indices {
                let entry = llama_batch_ext_add_token(batch, 0, tokens[index])
                guard entry >= 0,
                      llama_batch_ext_set_pos(batch, entry, &position),
                      llama_batch_ext_set_output_logits(batch, entry, requestLastLogits && index == tokens.indices.last)
                else { throw Failure.inference }
                position += 1
            }
            guard llama_process(context, LLAMA_PROCESS_TYPE_DECODE, batch) == 0 else { throw Failure.inference }
        }
        for start in stride(from: 0, to: input.count, by: Self.batchSize) {
            let end = min(start + Self.batchSize, input.count)
            try decode(input[start..<end], requestLastLogits: end == input.count)
        }

        var output = [llama_token]()
        for _ in 0..<Self.outputLimit {
            try Task.checkCancellation()
            let token = llama_sampler_sample(sampler, context, -1)
            if llama_vocab_is_eog(vocab, token) {
                break
            }
            output.append(token)
            try decode([token][...], requestLastLogits: true)
        }
        if output.count == Self.outputLimit, grammar != nil { throw Failure.outputSize }
        guard !output.isEmpty else { throw Failure.inference }
        var buffer = [CChar](repeating: 0, count: 16_384)
        let length = llama_detokenize(vocab, output, Int32(output.count), &buffer, Int32(buffer.count), false, false)
        guard length > 0 else { throw Failure.inference }
        let bytes = buffer.prefix(Int(length)).map { UInt8(bitPattern: $0) }
        return String(decoding: bytes, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func tokenize(_ text: String, vocab: OpaquePointer, special: Bool) throws -> [llama_token] {
        var tokens = [llama_token](repeating: 0, count: Self.contextSize)
        let count = llama_tokenize(vocab, text, Int32(text.utf8.count), &tokens, Int32(tokens.count), false, special)
        guard count > 0 else { throw Failure.inputSize }
        return Array(tokens.prefix(Int(count)))
    }

    private final class LoadedModel {
        let pointer: OpaquePointer

        init(url: URL) throws {
            var params = llama_model_default_params()
            params.progress_callback = { _, _ in !Task.isCancelled }
            guard let pointer = llama_model_load_from_file(url.path, params) else {
                try Task.checkCancellation()
                throw Failure.load
            }
            self.pointer = pointer
        }

        deinit { llama_model_free(pointer) }
    }

    private enum Failure: LocalizedError {
        case missingModel, load, memory, inputSize, outputSize, inference
        var errorDescription: String? {
            switch self {
            case .missingModel: return "The Apertus model is missing from this installation."
            case .load: return "The local Apertus model could not be loaded."
            case .memory: return "The device could not allocate memory for Apertus."
            case .inputSize: return "The request exceeds the local model’s input limits."
            case .outputSize: return "Apertus reached its response limit. Try a shorter request."
            case .inference: return "Apertus could not complete this request."
            }
        }
    }
}
