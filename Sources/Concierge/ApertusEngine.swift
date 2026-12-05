import Foundation
import OSLog
import llama
#if canImport(HotelCore)
import HotelCore
#endif

struct WayfinderTurn: Sendable {
    let guest: Bool
    let text: String
}

enum LocalApertusModel: Hashable, Sendable {
    /// `mini` is the bundled fallback the engine runs until an 8B is on disk; the pickers do not offer it.
    /// `tunedEightB` is Apertus v1.5 8B fine-tuned for BellBot, imported from Files.
    case mini, eightB, tunedEightB

    static let eightBModelURL = URL.applicationSupportDirectory
        .appendingPathComponent("ApertusWeights", isDirectory: true)
        .appendingPathComponent("apertus-v1.5-8b-text-iq3_m.gguf")

    static let tunedEightBModelURL = URL.applicationSupportDirectory
        .appendingPathComponent("ApertusWeights", isDirectory: true)
        .appendingPathComponent("apertus-v1.5-8b-bellbot-del2-iq4_xs.gguf")

    /// Both 8B files share the architecture, chat template and load settings.
    var isEightB: Bool { self != .mini }

    var logName: String {
        switch self {
        case .mini: return "mini"
        case .eightB: return "eightB"
        case .tunedEightB: return "tunedEightB"
        }
    }
}

extension LocalApertusModel {
    /// What the engine can actually load: honors the user's model switcher choice whenever installed,
    /// falling back to the bundled Mini only when the 8B file is not yet on disk.
    var runnable: Self { installed ? self : .mini }
}

/// Logs `os_proc_available_memory()` and `physicalMemory` at launch and around model loads,
/// and exposes a short summary string for the UI and debug event log.
enum MemoryDiagnostics {
    private static let log = Logger(subsystem: Bundle.main.bundleIdentifier ?? "BellBot", category: "Memory")
    private static let reporterLock = NSLock()
    private nonisolated(unsafe) static var reporterStorage: (@Sendable (String) -> Void)?

    static var onReport: (@Sendable (String) -> Void)? {
        get { reporterLock.withLock { reporterStorage } }
        set { reporterLock.withLock { reporterStorage = newValue } }
    }

    static func availableBytes() -> UInt64 {
        #if os(iOS)
        return UInt64(clamping: os_proc_available_memory())
        #else
        return ProcessInfo.processInfo.physicalMemory
        #endif
    }

    static var physicalBytes: UInt64 {
        ProcessInfo.processInfo.physicalMemory
    }

    static func shortSummary() -> String {
        let availGB = Double(availableBytes()) / 1_073_741_824.0
        let physGB = Double(physicalBytes) / 1_073_741_824.0
        #if os(iOS)
        return String(format: "%.2f GB avail / %.0f GB RAM", availGB, physGB)
        #else
        return String(format: "%.0f GB RAM", physGB)
        #endif
    }

    static func record(_ event: String, detail: String = "") {
        let availMB = availableBytes() / 1_048_576
        let physMB = physicalBytes / 1_048_576
        let suffix = detail.isEmpty ? "" : " \(detail)"
        let line = "event=\(event) avail_mb=\(availMB) phys_mb=\(physMB)\(suffix)"
        log.notice("\(line, privacy: .public)")
        print("[memory]", line)
        onReport?(line)
    }
}

/// Safe to send to the progress UI or diagnostics. Contains no inputs or model output.
struct CheckInInferenceMetrics: Sendable {
    enum Stage: String, Sendable { case loading, prefill, generating, completed }

    var stage = Stage.loading
    var gpuLayers: Int?
    var reusedWeights = false
    var promptTokens = 0
    var prefilledTokens = 0
    var outputTokens = 0
    var elapsedSeconds = 0.0
    var loadSeconds = 0.0
    var prefillSeconds = 0.0
    var generationSeconds = 0.0
    var samplingSeconds = 0.0
    var samples = 0
    var firstTokenSeconds: Double?
    var tokensPerSecond: Double { generationSeconds > 0 ? Double(outputTokens) / generationSeconds : 0 }
    var samplesPerSecond: Double { samplingSeconds > 0 ? Double(samples) / samplingSeconds : 0 }
}

/// Runs one independent turn at a time. Keeps the loaded weights and llama context (including Metal
/// pipelines) alive across turns so the 8B does not reload or rebuild pipelines on every turn.
actor ApertusEngine {
    private static let backend: Void = llama_backend_init()

    private let modelURL: URL?
    private let eightBModelURL: URL
    private let tunedEightBModelURL: URL
    private var loadedModel: LoadedModel?

    init(modelURL: URL? = Bundle.main.url(forResource: "ApertusMini", withExtension: "gguf"),
         eightBModelURL: URL = LocalApertusModel.eightBModelURL,
         tunedEightBModelURL: URL = LocalApertusModel.tunedEightBModelURL) {
        self.modelURL = modelURL
        self.eightBModelURL = eightBModelURL
        self.tunedEightBModelURL = tunedEightBModelURL
    }

    /// Explicitly drains Metal work and releases the loaded context, pipelines, and weights.
    func unload() {
        guard let current = loadedModel else { return }
        let name = current.kind.logName
        loadedModel = nil
        MemoryDiagnostics.record("unloaded", detail: "model=\(name)")
    }

    func classify(_ message: String, localModel: LocalApertusModel = .mini) async throws -> HotelAction? {
        try Task.checkCancellation()
        guard let request = ActionClassifier.request(for: message) else { return nil }
        let summary = try await reply(to: request.prompt, grammar: request.grammar, localModel: localModel)
        return request.action(for: summary)
    }

    func reply(to prompt: String, grammar: String? = nil, system: String = "", history: [WayfinderTurn] = [],
               localModel: LocalApertusModel = .mini) async throws -> String {
        try await run(prompt: prompt, grammar: grammar, system: system, history: history,
                      localModel: localModel, progress: nil).text
    }

    func assessCheckIn(passport: DemoPassport, booking: DemoCheckInBooking = .sample,
                       progress: @escaping @Sendable (CheckInInferenceMetrics) -> Void = { _ in }) async throws -> CheckInAssessment {
        let generated = try await run(prompt: CheckInAssessment.prompt(passport: passport, booking: booking),
                                      grammar: CheckInAssessment.grammar(passport: passport, booking: booking),
                                      system: CheckInAssessment.systemPrompt,
                                      history: [], localModel: .eightB, progress: progress)
        try Task.checkCancellation()
        let assessment = try CheckInAssessment.parse(generated.text)
        var metrics = generated.metrics
        metrics.stage = .completed
        progress(metrics)
        return assessment
    }

    private typealias ProgressUpdate = @Sendable (CheckInInferenceMetrics) -> Void
    private typealias Generation = (text: String, metrics: CheckInInferenceMetrics)

    private func run(prompt: String, grammar: String?, system: String, history: [WayfinderTurn],
                     localModel: LocalApertusModel, progress: ProgressUpdate?) async throws -> Generation {
        // llama.cpp can poll from a native worker that has no current Swift task.
        let cancellation = Progress(parent: nil)
        return try await withTaskCancellationHandler {
            try withExtendedLifetime(cancellation) {
                try generate(prompt: prompt, grammar: grammar, system: system, history: history,
                             localModel: localModel, cancellation: cancellation, progress: progress)
            }
        } onCancel: {
            cancellation.cancel()
        }
    }

    private func generate(prompt: String, grammar: String?, system: String, history: [WayfinderTurn],
                          localModel: LocalApertusModel, cancellation: Progress, progress: ProgressUpdate?) throws -> Generation {
        try Task.checkCancellation()
        guard !prompt.isEmpty, prompt.utf8.count <= 24_576 else { throw Failure.inputSize }
        let clock = ProcessInfo.processInfo
        let started = clock.systemUptime
        var metrics = CheckInInferenceMetrics()
        metrics.reusedWeights = loadedModel?.kind == localModel
        progress?(metrics)
        if loadedModel?.kind != localModel {
            // Release prior context/pipelines/weights before loading the next model.
            loadedModel = nil
            let url: URL?
            switch localModel {
            case .mini: url = modelURL
            case .eightB: url = eightBModelURL
            case .tunedEightB: url = tunedEightBModelURL
            }
            guard let url, FileManager.default.fileExists(atPath: url.path) else {
                throw localModel.isEightB ? Failure.missingEightB : Failure.missingModel
            }
            _ = Self.backend
            MemoryDiagnostics.record("before_load", detail: "model=\(localModel.logName)")
            let loaded = try LoadedModel(url: url, kind: localModel, cancellation: cancellation)
            loadedModel = loaded
            let elapsedLoad = clock.systemUptime - started
            MemoryDiagnostics.record(
                "after_load",
                detail: "model=\(localModel.logName) gpu_layers=\(loaded.gpuLayers ?? 0) load_s=\(String(format: "%.2f", elapsedLoad))"
            )
        }
        guard let loadedModel, let vocab = llama_model_get_vocab(loadedModel.pointer) else {
            throw Failure.load
        }
        metrics.loadSeconds = metrics.reusedWeights ? 0 : clock.systemUptime - started
        metrics.gpuLayers = loadedModel.gpuLayers
        try Task.checkCancellation()

        let contextSize = loadedModel.contextSize
        let batchSize = loadedModel.batchSize
        let outputLimit = (localModel.isEightB && grammar != nil) ? 64 : 96
        func tokenize(_ text: String, special: Bool) throws -> [llama_token] {
            var tokens = [llama_token](repeating: 0, count: contextSize)
            let count = llama_tokenize(vocab, text, Int32(text.utf8.count), &tokens, Int32(tokens.count), false, special)
            guard count > 0 else { throw Failure.inputSize }
            return Array(tokens.prefix(Int(count)))
        }

        // Encode guest text separately so it cannot introduce model role delimiters.
        let capabilities = "Deliberation: disabled\nTool Capabilities: disabled"
        var input: [llama_token]
        let roles: (userStart: String, userEnd: String, assistantStart: String, assistantEnd: String)
        switch localModel {
        case .mini:
            input = try tokenize("<s><SPECIAL_61>" + system + "<SPECIAL_62><SPECIAL_63>" + capabilities + "<SPECIAL_64>", special: true)
            roles = ("<SPECIAL_65>", "<SPECIAL_66>", "<SPECIAL_67>", "<SPECIAL_68>")
        case .eightB, .tunedEightB:
            input = [llama_vocab_bos(vocab)]
            input += try tokenize("<|system_start|>" + system + "<|system_end|><|developer_start|>" + capabilities + "<|developer_end|>", special: true)
            roles = ("<|user_start|>", "<|user_end|>", "<|assistant_start|>", "<|assistant_end|>")
        }
        let userStart = try tokenize(roles.userStart, special: true)
        let userEnd = try tokenize(roles.userEnd, special: true)
        let assistantStart = try tokenize(roles.assistantStart, special: true)
        let assistantEnd = try tokenize(roles.assistantEnd, special: true)
        let current = userStart + (try tokenize(prompt, special: false)) + userEnd + assistantStart
        var remaining = contextSize - outputLimit - input.count - current.count
        guard remaining >= 0 else { throw Failure.inputSize }
        var recent: [[llama_token]] = []
        for turn in history.suffix(8).reversed() {
            guard !turn.text.isEmpty, let content = try? tokenize(turn.text, special: false) else { break }
            let tokens = turn.guest ? userStart + content + userEnd : assistantStart + content + assistantEnd
            guard tokens.count <= remaining else { break }
            recent.append(tokens)
            remaining -= tokens.count
        }
        input += recent.reversed().flatMap { $0 }
        input += current

        let context = loadedModel.context
        let batch = loadedModel.batch
        loadedModel.cancellationBox.set(cancellation)
        defer {
            loadedModel.cancellationBox.set(nil)
            llama_synchronize(context)
        }
        // Reset KV state for this independent turn while keeping the context and Metal pipelines alive.
        llama_synchronize(context)
        if let memory = llama_get_memory(context) {
            llama_memory_clear(memory, true)
        }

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
            let result = llama_process(context, LLAMA_PROCESS_TYPE_DECODE, batch)
            try Task.checkCancellation()
            guard result == 0 else { throw Failure.inference }
        }
        let prefillStart = clock.systemUptime
        metrics.stage = .prefill
        metrics.promptTokens = input.count
        metrics.elapsedSeconds = prefillStart - started
        progress?(metrics)
        for start in stride(from: 0, to: input.count, by: batchSize) {
            let end = min(start + batchSize, input.count)
            try decode(input[start..<end], requestLastLogits: end == input.count)
            metrics.prefilledTokens = end
            metrics.prefillSeconds = clock.systemUptime - prefillStart
            metrics.elapsedSeconds = clock.systemUptime - started
            progress?(metrics)
        }

        if progress != nil { llama_synchronize(context) }
        let generationStart = clock.systemUptime
        metrics.prefillSeconds = generationStart - prefillStart
        metrics.elapsedSeconds = generationStart - started
        metrics.stage = .generating
        progress?(metrics)
        var output = [llama_token]()
        for _ in 0..<outputLimit {
            try Task.checkCancellation()
            let sampleStart = clock.systemUptime
            let token = llama_sampler_sample(sampler, context, -1)
            let sampled = clock.systemUptime
            metrics.samples += 1
            metrics.samplingSeconds += sampled - sampleStart
            metrics.generationSeconds = sampled - generationStart
            metrics.elapsedSeconds = sampled - started
            if llama_vocab_is_eog(vocab, token) {
                break
            }
            output.append(token)
            metrics.outputTokens = output.count
            if output.count == 1 { metrics.firstTokenSeconds = sampled - started }
            progress?(metrics)
            if output.count == outputLimit { break }
            try decode([token][...], requestLastLogits: true)
            // Without this barrier, sampling time includes outstanding GPU decode work.
            if progress != nil { llama_synchronize(context) }
        }
        try Task.checkCancellation()
        if output.count == outputLimit, grammar != nil { throw Failure.outputSize }
        guard !output.isEmpty else { throw Failure.inference }
        var buffer = [CChar](repeating: 0, count: 16_384)
        let length = llama_detokenize(vocab, output, Int32(output.count), &buffer, Int32(buffer.count), false, false)
        guard length > 0 else { throw Failure.inference }
        let bytes = buffer.prefix(Int(length)).map { UInt8(bitPattern: $0) }
        if progress != nil {
            guard let text = String(bytes: bytes, encoding: .utf8) else { throw Failure.inference }
            return (text, metrics)
        }
        return (String(decoding: bytes, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines), metrics)
    }

    private final class CancellationBox: @unchecked Sendable {
        private let lock = NSLock()
        private var current: Progress?

        func set(_ progress: Progress?) {
            lock.withLock { current = progress }
        }

        var isCancelled: Bool {
            lock.withLock { current?.isCancelled ?? false }
        }
    }

    private final class LoadedModel {
        let pointer: OpaquePointer
        let context: OpaquePointer
        let batch: OpaquePointer
        let cancellationBox: CancellationBox
        let kind: LocalApertusModel
        let usesMetal: Bool
        let gpuLayers: Int?
        let contextSize: Int
        let batchSize: Int

        init(url: URL, kind: LocalApertusModel, cancellation: Progress) throws {
            var params = llama_model_default_params()
            params.progress_callback = { _, data in
                guard let data else { return true }
                return !Unmanaged<Progress>.fromOpaque(data).takeUnretainedValue().isCancelled
            }
            params.progress_callback_user_data = Unmanaged.passUnretained(cancellation).toOpaque()
            var metal = false
            if kind.isEightB {
                metal = llama_supports_gpu_offload() && ggml_backend_metal_reg().map { ggml_backend_reg_dev_count($0) > 0 } == true
                params.n_gpu_layers = metal ? -1 : 0
                params.load_mode = LLAMA_LOAD_MODE_MMAP
                params.use_extra_bufts = false
            }
            var loaded = ModelLoader.shared.load(url.path, params)
            if loaded.model == nil, metal {
                try Task.checkCancellation()
                metal = false
                params.n_gpu_layers = 0
                loaded = ModelLoader.shared.load(url.path, params)
            }
            guard let pointer = loaded.model else {
                try Task.checkCancellation()
                throw Failure.load
            }
            if kind.isEightB {
                let expectedName = "Apertus v1.5 8b Text".utf8CString
                var name = [CChar](repeating: 0, count: expectedName.count)
                let ftype = llama_model_ftype(pointer)
                let supportedFtype = ftype == LLAMA_FTYPE_MOSTLY_IQ3_M
                    || ftype == LLAMA_FTYPE_MOSTLY_IQ4_XS
                    || ftype == LLAMA_FTYPE_MOSTLY_Q4_K_M
                guard llama_model_meta_val_str(pointer, "general.name", &name, name.count) == expectedName.count - 1,
                      name.elementsEqual(expectedName),
                      supportedFtype else {
                    llama_model_free(pointer)
                    throw Failure.wrongEightB
                }
            }

            let cancellationBox = CancellationBox()
            let contextSize = 2048
            let batchSize = kind.isEightB ? 512 : 128
            var ctxParams = llama_context_default_params()
            ctxParams.n_ctx = UInt32(contextSize)
            ctxParams.n_batch = UInt32(batchSize)
            ctxParams.n_ubatch = UInt32(batchSize)
            ctxParams.n_threads = Int32(min(4, ProcessInfo.processInfo.activeProcessorCount))
            ctxParams.n_threads_batch = ctxParams.n_threads
            ctxParams.abort_callback = { data in
                guard let data else { return false }
                return Unmanaged<CancellationBox>.fromOpaque(data).takeUnretainedValue().isCancelled
            }
            ctxParams.abort_callback_data = Unmanaged.passUnretained(cancellationBox).toOpaque()
            if kind.isEightB {
                ctxParams.flash_attn_type = LLAMA_FLASH_ATTN_TYPE_ENABLED
                ctxParams.type_k = GGML_TYPE_Q8_0
                ctxParams.type_v = GGML_TYPE_Q8_0
                ctxParams.n_outputs_max = 1
                ctxParams.n_outputs_max_per_seq = 1
                ctxParams.offload_kqv = metal
                ctxParams.op_offload = metal
            }
            guard let context = llama_init_from_model(pointer, ctxParams) else {
                llama_model_free(pointer)
                throw Failure.memory
            }
            guard let batch = llama_batch_ext_init(context) else {
                llama_synchronize(context)
                llama_free(context)
                llama_model_free(pointer)
                throw Failure.memory
            }

            self.kind = kind
            self.usesMetal = metal
            self.gpuLayers = metal ? loaded.gpuLayers : 0
            self.contextSize = contextSize
            self.batchSize = batchSize
            self.cancellationBox = cancellationBox
            self.pointer = pointer
            self.context = context
            self.batch = batch
        }

        deinit {
            // Drain Metal command buffers and free context/pipelines before unmapping model weights.
            cancellationBox.set(nil)
            llama_synchronize(context)
            llama_batch_ext_free(batch)
            llama_free(context)
            llama_model_free(pointer)
        }
    }

    // This runtime exposes actual placement only in its loader log. llama's log callback is
    // process-wide, so install one long-lived observer and serialize loads across engine instances.
    private final class ModelLoader: @unchecked Sendable {
        static let shared = ModelLoader()
        private let loadLock = NSLock()
        private let placementLock = NSLock()
        private var gpuLayers: Int?
        private var priorLogger: ggml_log_callback?
        private var priorData: UnsafeMutableRawPointer?

        private init() {
            llama_log_get(&priorLogger, &priorData)
            llama_log_set({ level, message, data in
                guard let data, let message else { return }
                let loader = Unmanaged<ModelLoader>.fromOpaque(data).takeUnretainedValue()
                loader.priorLogger?(level, message, loader.priorData)
                guard let start = strstr(message, "offloaded "), strstr(start, " layers to GPU") != nil else { return }
                let counts = String(cString: start).dropFirst("offloaded ".count)
                guard let divider = counts.firstIndex(of: "/"), let actual = Int(counts[..<divider]) else { return }
                loader.placementLock.withLock { loader.gpuLayers = actual }
            }, Unmanaged.passUnretained(self).toOpaque())
        }

        func load(_ path: String, _ params: llama_model_params) -> (model: OpaquePointer?, gpuLayers: Int?) {
            loadLock.withLock {
                placementLock.withLock { gpuLayers = nil }
                let model = llama_model_load_from_file(path, params)
                return (model, placementLock.withLock { gpuLayers })
            }
        }
    }

    enum Failure: LocalizedError {
        case missingModel, missingEightB, wrongEightB, load, memory, inputSize, outputSize, inference
        var errorDescription: String? {
            switch self {
            case .missingModel: return "The Apertus model is missing from this installation."
            case .missingEightB: return "Download the local Apertus 8B model in model settings first."
            case .wrongEightB: return "The installed file must be an Apertus v1.5 8B text GGUF model (IQ3_M, IQ4_XS, or Q4_K_M)."
            case .load: return "The local Apertus model could not be loaded."
            case .memory: return "The device could not allocate memory for Apertus."
            case .inputSize: return "The request exceeds the local model’s input limits."
            case .outputSize: return "Apertus reached its response limit. Try a shorter request."
            case .inference: return "Apertus could not complete this request."
            }
        }
    }
}
