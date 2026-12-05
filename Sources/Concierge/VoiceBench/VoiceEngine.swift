import Foundation

enum VoiceLanguage: String, CaseIterable, Identifiable, Sendable {
    case en, de, fr, it
    var id: String { rawValue }
    var label: String { rawValue.uppercased() }
}

/// Where ONNX Runtime runs the graphs. Core ML falls back to the CPU for operators it does not support.
enum VoiceCompute: String, Identifiable, Sendable {
    case cpu = "CPU"
    case coreML = "Core ML"
    case system = "iPadOS"
    var id: String { rawValue }
}

struct VoiceOption: Hashable, Identifiable, Sendable {
    /// Engine-specific voice key: a speaker ID for Kokoro, a reference recording for Chatterbox.
    let key: String
    let name: String
    let languages: Set<VoiceLanguage>
    var id: String { key }
}

struct SynthesisOutput: Sendable {
    var samples: [Float]
    var sampleRate: Int
    /// Speech tokens the language model generated (models with a token loop only).
    var generatedTokens: Int?
    /// Time spent in the token loop, for tokens per second.
    var tokenLoopSeconds: Double?
    /// Count and name of the input units for models without a token loop, such as "characters".
    var inputUnits: Int
    var inputUnitName: String
    var note: String?
}

/// One text-to-speech model. Implementations are used from a single actor, one call at a time.
protocol VoiceEngine: AnyObject {
    func load(directory: URL, compute: VoiceCompute) throws
    func synthesize(text: String, language: VoiceLanguage, voice: VoiceOption) throws -> SynthesisOutput
    func unload()
}

struct LoadReport: Sendable {
    let seconds: Double
    let footprintBefore: UInt64?
    let footprintAfter: UInt64?
    let peak: UInt64
}

struct VoiceBenchRun: Identifiable, Sendable {
    let id = UUID()
    let date = Date()
    let model: String
    let compute: VoiceCompute
    let language: VoiceLanguage
    let voice: String
    let text: String
    let loadSeconds: Double?
    let synthesisSeconds: Double
    let output: SynthesisOutput
    let footprintBeforeLoad: UInt64?
    let footprintAfterLoad: UInt64?
    let footprintBeforeRun: UInt64?
    let peakDuringRun: UInt64

    var audioSeconds: Double { Double(output.samples.count) / Double(max(output.sampleRate, 1)) }
    var realTimeFactor: Double { audioSeconds > 0 ? synthesisSeconds / audioSeconds : 0 }
    var tokensPerSecond: Double? {
        guard let tokens = output.generatedTokens, let seconds = output.tokenLoopSeconds, seconds > 0 else { return nil }
        return Double(tokens) / seconds
    }
    var unitsPerSecond: Double { synthesisSeconds > 0 ? Double(output.inputUnits) / synthesisSeconds : 0 }

    static let csvHeader = "date,model,compute,lang,voice,load_s,synth_s,audio_s,rtf,tokens,tokens_per_s,units_per_s,unit,footprint_before_load_mb,footprint_after_load_mb,peak_during_run_mb,text"

    var csvLine: String {
        func mb(_ bytes: UInt64?) -> String { bytes.map { String(format: "%.0f", Double($0) / 1_048_576) } ?? "" }
        let fields: [String] = [
            ISO8601DateFormatter().string(from: date), model, compute.rawValue, language.rawValue, voice,
            loadSeconds.map { String(format: "%.2f", $0) } ?? "",
            String(format: "%.2f", synthesisSeconds), String(format: "%.2f", audioSeconds),
            String(format: "%.3f", realTimeFactor),
            output.generatedTokens.map(String.init) ?? "",
            tokensPerSecond.map { String(format: "%.1f", $0) } ?? "",
            String(format: "%.1f", unitsPerSecond), output.inputUnitName,
            mb(footprintBeforeLoad), mb(footprintAfterLoad), mb(UInt64(peakDuringRun)),
            "\"" + text.replacingOccurrences(of: "\"", with: "\"\"") + "\"",
        ]
        return fields.joined(separator: ",")
    }
}

/// Owns the loaded engine and keeps heavy work off the main thread.
actor VoiceBenchWorker {
    private var engine: VoiceEngine?
    private(set) var loaded: VoiceModelID?

    // Shared by guest screens so a new reply can reuse the resident CPU model.
    static let guestVoice = VoiceBenchWorker()

    private static var installedGuestModel: VoiceModelSpec? {
        [VoiceModelCatalog.guestDefault, VoiceModelCatalog.kokoroInt8, VoiceModelCatalog.kokoroFP32].first { spec in
            spec.isAvailable && spec.files.allSatisfy { VoiceBenchStorage.isComplete($0, for: spec.id) }
        }
    }

    static var hasInstalledGuestVoice: Bool { installedGuestModel != nil }

    /// The German voice, resident beside Kokoro once a German reply needs it (63 MB). It reads espeak-ng data from
    /// the Kokoro folder, so it counts as installed only with Kokoro's Int8 files there too.
    private var germanEngine: VoiceEngine?
    private static var germanVoiceInstalled: Bool {
        let german = VoiceModelCatalog.germanVoice, kokoro = VoiceModelCatalog.kokoroInt8
        return german.isAvailable && german.files.allSatisfy { VoiceBenchStorage.isComplete($0, for: german.id) }
            && kokoro.files.allSatisfy { VoiceBenchStorage.isComplete($0, for: kokoro.id) }
    }
    private func germanReply(_ text: String) throws -> SynthesisOutput? {
        guard Self.germanVoiceInstalled, let make = VoiceModelCatalog.germanVoice.makeEngine,
              let voice = VoiceModelCatalog.germanVoice.voices.first else { return nil }
        if germanEngine == nil {
            let engine = try make()
            try engine.load(directory: VoiceBenchStorage.directory(for: .piperGerman), compute: .cpu)
            germanEngine = engine
        }
        try Task.checkCancellation()
        return try germanEngine?.synthesize(text: text, language: .de, voice: voice)
    }

    /// In the guest's language: the default voice when it speaks it (af_heart reads English and German),
    /// otherwise Kokoro's first voice for that language.
    func synthesizeGuestReply(_ text: String, language: VoiceLanguage = .en) throws -> SynthesisOutput? {
        try Task.checkCancellation()
        // German in a German voice; a failed Piper load falls back to Kokoro's accented German.
        if language == .de, let output = try? germanReply(text) { return output }
        let voices = Self.installedGuestModel?.voices.filter { $0.languages.contains(language) } ?? []
        guard let spec = Self.installedGuestModel,
              let voice = voices.first(where: { $0.key == VoiceModelCatalog.guestDefaultVoiceKey }) ?? voices.first else {
            unload()
            return nil
        }
        if loaded != spec.id { _ = try load(spec, compute: .cpu) }
        try Task.checkCancellation()
        return try engine?.synthesize(text: text, language: language, voice: voice)
    }

    /// Loads the installed guest voice now, so BellBot's first spoken line does not wait for it.
    func warmGuestVoice() {
        guard let spec = Self.installedGuestModel, loaded != spec.id else { return }
        _ = try? load(spec, compute: .cpu)
    }

    func load(_ spec: VoiceModelSpec, compute: VoiceCompute) throws -> LoadReport {
        unload()
        guard let make = spec.makeEngine else { throw VoiceBenchError(spec.unavailableReason ?? "This model has no on-device engine.") }
        let missing = VoiceBenchStorage.missingFiles(for: spec)
        guard missing.isEmpty else { throw VoiceBenchError("Download the model first (\(missing.count) files missing).") }
        let before = MemoryProbe.footprint()
        let sampler = FootprintSampler()
        sampler.start()
        let start = ProcessInfo.processInfo.systemUptime
        let candidate = try make()
        do {
            try candidate.load(directory: VoiceBenchStorage.directory(for: spec.id), compute: compute)
        } catch {
            _ = sampler.stop()
            candidate.unload()
            throw error
        }
        let seconds = ProcessInfo.processInfo.systemUptime - start
        let peak = sampler.stop()
        engine = candidate
        loaded = spec.id
        return LoadReport(seconds: seconds, footprintBefore: before, footprintAfter: MemoryProbe.footprint(), peak: peak)
    }

    func synthesize(model: VoiceModelID, text: String, language: VoiceLanguage, voice: VoiceOption)
        async throws -> (output: SynthesisOutput, seconds: Double, before: UInt64?, peak: UInt64) {
        let before = MemoryProbe.footprint()
        let sampler = FootprintSampler()
        sampler.start()
        let start = ProcessInfo.processInfo.systemUptime
        let output: SynthesisOutput
        do {
            if model == .system {
                guard VoiceModelCatalog.systemVoiceAllowed else {
                    throw VoiceBenchError("The system voice is dev only (launch argument -BellBotDevSystemVoice YES).")
                }
                output = try await SystemVoiceEngine.synthesize(text: text, language: language)
            } else if model == loaded, let engine {
                output = try engine.synthesize(text: text, language: language, voice: voice)
            } else {
                throw VoiceBenchError("Load the selected model first.")
            }
        } catch {
            _ = sampler.stop()
            throw error
        }
        let seconds = ProcessInfo.processInfo.systemUptime - start
        return (output, seconds, before, sampler.stop())
    }

    @discardableResult
    func unload() -> UInt64? {
        engine?.unload()
        engine = nil
        loaded = nil
        return MemoryProbe.footprint()
    }
}
