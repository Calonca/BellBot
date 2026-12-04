import Foundation
#if canImport(SherpaOnnxC)
import SherpaOnnxC
#endif

/// Kokoro-82M v1.0 through sherpa-onnx's C API. sherpa-onnx turns text into phonemes with its built-in
/// espeak-ng, runs the single ONNX graph and returns 24 kHz audio. There is no token loop.
final class KokoroEngine: VoiceEngine {
    static var runtimeAvailable: Bool {
        #if canImport(SherpaOnnxC)
        return true
        #else
        return false
        #endif
    }

    private let modelFile: String
    #if canImport(SherpaOnnxC)
    private var tts: OpaquePointer?
    #endif

    init(modelFile: String) {
        self.modelFile = modelFile
    }

    /// espeak-ng voice that phonemizes each language. Kokoro has no German voice; German text is
    /// phonemized as German and spoken with the chosen English voice, so expect an accent.
    static func espeakVoice(for language: VoiceLanguage) -> String {
        switch language {
        case .en: return "en-us"
        case .de: return "de"
        case .fr: return "fr"
        case .it: return "it"
        }
    }

    func load(directory: URL, compute: VoiceCompute) throws {
        #if canImport(SherpaOnnxC)
        unload()
        var owned: [UnsafeMutablePointer<CChar>] = []
        defer { owned.forEach { free($0) } }
        func c(_ value: String) -> UnsafePointer<CChar> {
            let pointer = strdup(value)!
            owned.append(pointer)
            return UnsafePointer(pointer)
        }
        var config = SherpaOnnxOfflineTtsConfig()
        config.model.kokoro.model = c(directory.appendingPathComponent(modelFile).path)
        config.model.kokoro.voices = c(directory.appendingPathComponent("voices.bin").path)
        config.model.kokoro.tokens = c(directory.appendingPathComponent("tokens.txt").path)
        config.model.kokoro.data_dir = c(directory.appendingPathComponent("espeak-ng-data").path)
        config.model.kokoro.length_scale = 1.0
        // A language hint makes the multilingual model phonemize every sentence with espeak-ng,
        // so the English lexicon files are not needed. Each call overrides it with its own language.
        config.model.kokoro.lang = c("en-us")
        config.model.num_threads = Int32(max(1, min(4, ProcessInfo.processInfo.activeProcessorCount)))
        config.model.debug = 0
        config.model.provider = c(compute == .coreML ? "coreml" : "cpu")
        config.max_num_sentences = 1
        config.silence_scale = 0.2
        var nativeError: NSString?
        guard let created = BBKokoroCreate(&config, &nativeError) else {
            if let nativeError { throw VoiceBenchError("Kokoro could not load \(modelFile). \(nativeError)") }
            throw VoiceBenchError("sherpa-onnx could not create Kokoro from \(modelFile). Check the files, or delete and download them again.")
        }
        tts = created
        #else
        throw VoiceBenchError("This build has no sherpa-onnx. Run scripts/prepare-voice-bench.sh and link it (see src/voice-bench/INTEGRATION.md).")
        #endif
    }

    func synthesize(text: String, language: VoiceLanguage, voice: VoiceOption) throws -> SynthesisOutput {
        #if canImport(SherpaOnnxC)
        guard let tts else { throw VoiceBenchError("Kokoro is not loaded.") }
        guard let sid = Int32(voice.key) else { throw VoiceBenchError("Unknown Kokoro voice \(voice.key).") }
        var generation = SherpaOnnxGenerationConfig()
        generation.sid = sid
        generation.speed = 1.0
        generation.silence_scale = 0.2
        let extra = "{\"lang\": \"\(Self.espeakVoice(for: language))\"}"
        var nativeError: NSString?
        let audio: UnsafePointer<SherpaOnnxGeneratedAudio>? = extra.withCString { extraPointer in
            generation.extra = extraPointer
            return text.withCString { BBKokoroGenerate(tts, $0, &generation, &nativeError) }
        }
        guard let audio else {
            if let nativeError { throw VoiceBenchError("Kokoro synthesis failed. \(nativeError)") }
            throw VoiceBenchError("Kokoro returned no audio for this text.")
        }
        defer { SherpaOnnxDestroyOfflineTtsGeneratedAudio(audio) }
        let count = Int(audio.pointee.n)
        guard count > 0, let samples = audio.pointee.samples else { throw VoiceBenchError("Kokoro returned empty audio.") }
        guard audio.pointee.sample_rate > 0 else { throw VoiceBenchError("Kokoro returned an invalid sample rate.") }
        let note = language == .de ? "Kokoro has no German voice: German phonemes, English voice." : nil
        return SynthesisOutput(samples: Array(UnsafeBufferPointer(start: samples, count: count)),
                               sampleRate: Int(audio.pointee.sample_rate), generatedTokens: nil, tokenLoopSeconds: nil,
                               inputUnits: text.count, inputUnitName: "characters", note: note)
        #else
        throw VoiceBenchError("This build has no sherpa-onnx.")
        #endif
    }

    func unload() {
        #if canImport(SherpaOnnxC)
        if let tts { SherpaOnnxDestroyOfflineTts(tts) }
        tts = nil
        #endif
    }

    deinit { unload() }
}
