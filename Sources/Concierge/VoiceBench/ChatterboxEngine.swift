import AVFoundation
import Foundation

/// Chatterbox Multilingual (Resemble AI, MIT) on ONNX Runtime. Swift prepares the token IDs and the
/// reference voice; `BBChatterboxRunner` (Objective-C++) runs the graphs and the greedy token loop
/// (repetition penalty 1.2, no CFG), the same loop as the ONNX model card.
final class ChatterboxEngine: VoiceEngine {
    static let sampleRate = 24_000

    /// Graph role → path inside the model folder.
    private let graphs: [String: String]
    private var runner: BBChatterboxRunner?
    private var tokenizer: ChatterboxTokenizer?
    private var voiceSeconds: Double = 0

    init(graphs: [String: String]) {
        self.graphs = graphs
    }

    func load(directory: URL, compute: VoiceCompute) throws {
        unload()
        guard BBChatterboxRunner.runtimeAvailable() else {
            throw VoiceBenchError("This build has no ONNX Runtime. Run scripts/prepare-voice-bench.sh and link it (see src/voice-bench/INTEGRATION.md).")
        }
        let tokenizer = try ChatterboxTokenizer(url: directory.appendingPathComponent("tokenizer.json"))
        if let problem = tokenizer.selfCheck() { throw VoiceBenchError(problem) }
        let paths = graphs.mapValues { directory.appendingPathComponent($0).path }
        let threads = Int32(max(1, min(4, ProcessInfo.processInfo.activeProcessorCount)))
        let runner = try BBChatterboxRunner(paths: paths, coreML: compute == .coreML, threads: threads)
        // The built-in reference voice is encoded once per load and reused for every phrase.
        let start = ProcessInfo.processInfo.systemUptime
        let voice = try Self.readMono24k(directory.appendingPathComponent("default_voice.wav"))
        try runner.setReferenceVoice(voice)
        voiceSeconds = ProcessInfo.processInfo.systemUptime - start
        self.tokenizer = tokenizer
        self.runner = runner
    }

    func synthesize(text: String, language: VoiceLanguage, voice: VoiceOption) throws -> SynthesisOutput {
        guard let runner, let tokenizer else { throw VoiceBenchError("Chatterbox is not loaded.") }
        let ids = tokenizer.encode(text, language: language)
        let idData = ids.withUnsafeBufferPointer { Data(buffer: $0) }
        // About 25 speech tokens per second of audio; the cap only stops runaway generation.
        let cap = Int32(min(1000, 100 + 8 * ids.count))
        var tokens: Int32 = 0
        var loopSeconds: Double = 0
        var decoderSeconds: Double = 0
        let pcm: Data
        do {
            pcm = try runner.synthesizeTokenIDs(idData, maxNewTokens: cap, repetitionPenalty: 1.2, exaggeration: 0.5,
                                                shouldCancel: { Task.isCancelled }, generatedTokens: &tokens,
                                                loopSeconds: &loopSeconds, decoderSeconds: &decoderSeconds)
        } catch let error as NSError where error.domain == NSCocoaErrorDomain && error.code == NSUserCancelledError {
            throw CancellationError()
        }
        let samples = pcm.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
        var note = String(format: "Token loop %.2f s, decoder %.2f s, %d text tokens. Reference voice encoded once at load (%.2f s).",
                          loopSeconds, decoderSeconds, ids.count, voiceSeconds)
        if tokens >= cap { note += " Hit the token cap: the end may be cut." }
        return SynthesisOutput(samples: samples, sampleRate: Self.sampleRate, generatedTokens: Int(tokens),
                               tokenLoopSeconds: loopSeconds, inputUnits: ids.count, inputUnitName: "text tokens", note: note)
    }

    func unload() {
        runner = nil
        tokenizer = nil
    }

    /// Reads a WAV file as mono Float32 at 24 kHz, converting if needed.
    static func readMono24k(_ url: URL) throws -> Data {
        let file = try AVAudioFile(forReading: url)
        guard file.length > 0,
              let input = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)),
              let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Double(sampleRate), channels: 1, interleaved: false),
              let converter = AVAudioConverter(from: file.processingFormat, to: format) else {
            throw VoiceBenchError("The reference voice could not be read.")
        }
        try file.read(into: input)
        let capacity = AVAudioFrameCount(ceil(Double(input.frameLength) * format.sampleRate / file.processingFormat.sampleRate) + 128)
        guard let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else {
            throw VoiceBenchError("The reference voice could not be converted.")
        }
        var supplied = false
        var conversionError: NSError?
        let status = converter.convert(to: output, error: &conversionError) { _, inputStatus in
            if supplied { inputStatus.pointee = .endOfStream; return nil }
            supplied = true
            inputStatus.pointee = .haveData
            return input
        }
        if status == .error { throw conversionError ?? VoiceBenchError("The reference voice could not be converted.") }
        guard let channel = output.floatChannelData?[0], output.frameLength > 0 else {
            throw VoiceBenchError("The reference voice is empty.")
        }
        return Data(bytes: channel, count: Int(output.frameLength) * MemoryLayout<Float>.size)
    }
}
