import Foundation
#if canImport(SherpaOnnxC)
import SherpaOnnxC
#endif

/// Piper (VITS) through sherpa-onnx's C API: BellBot's German voice. Kokoro has no German speaker, so German replies
/// were an English voice reading German phonemes; Piper de_DE thorsten (medium, the dev server's German voice too) is
/// a native German speaker. espeak-ng phonemizes it from the Kokoro model's espeak-ng-data, so it adds 63 MB.
final class PiperEngine: VoiceEngine {
    private let modelFile: String
    private let espeakData: URL
    #if canImport(SherpaOnnxC)
    private var tts: OpaquePointer?
    #endif

    init(modelFile: String, espeakData: URL) {
        self.modelFile = modelFile
        self.espeakData = espeakData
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
        config.model.vits.model = c(directory.appendingPathComponent(modelFile).path)
        config.model.vits.tokens = c(directory.appendingPathComponent("tokens.txt").path)
        config.model.vits.data_dir = c(espeakData.path)
        config.model.vits.noise_scale = 0.667
        config.model.vits.noise_scale_w = 0.8
        config.model.vits.length_scale = 1.0
        config.model.num_threads = Int32(max(1, min(4, ProcessInfo.processInfo.activeProcessorCount)))
        config.model.debug = 0
        config.model.provider = c(compute == .coreML ? "coreml" : "cpu")
        config.max_num_sentences = 1
        config.silence_scale = 0.2
        var nativeError: NSString?
        guard let created = BBKokoroCreate(&config, &nativeError) else {
            throw VoiceBenchError("Piper could not load \(modelFile). \(nativeError.map { $0 as String } ?? "")")
        }
        tts = created
        #else
        throw VoiceBenchError("This build has no sherpa-onnx.")
        #endif
    }

    func synthesize(text: String, language: VoiceLanguage, voice: VoiceOption) throws -> SynthesisOutput {
        #if canImport(SherpaOnnxC)
        guard let tts else { throw VoiceBenchError("Piper is not loaded.") }
        var generation = SherpaOnnxGenerationConfig()
        generation.sid = Int32(voice.key) ?? 0
        generation.speed = 1.0
        generation.silence_scale = 0.2
        var nativeError: NSString?
        let audio: UnsafePointer<SherpaOnnxGeneratedAudio>? = text.withCString { BBKokoroGenerate(tts, $0, &generation, &nativeError) }
        guard let audio else { throw VoiceBenchError("Piper synthesis failed. \(nativeError.map { $0 as String } ?? "")") }
        defer { SherpaOnnxDestroyOfflineTtsGeneratedAudio(audio) }
        let count = Int(audio.pointee.n)
        guard count > 0, let samples = audio.pointee.samples, audio.pointee.sample_rate > 0 else {
            throw VoiceBenchError("Piper returned empty audio.")
        }
        return SynthesisOutput(samples: Array(UnsafeBufferPointer(start: samples, count: count)),
                               sampleRate: Int(audio.pointee.sample_rate), generatedTokens: nil, tokenLoopSeconds: nil,
                               inputUnits: text.count, inputUnitName: "characters", note: nil)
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
