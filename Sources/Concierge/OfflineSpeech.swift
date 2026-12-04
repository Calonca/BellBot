import AVFoundation
import Foundation

enum VoiceError: LocalizedError {
    case unconfigured, configuration, microphone, recording, empty, unavailable(Int), invalidAudio, missingVoice, missingModel, offlineOnly
    var errorDescription: String? {
        switch self {
        case .missingVoice: return "No English system voice is installed on this iPad."
        case .missingModel: return "The bundled English speech model is missing. Reinstall BellBot."
        case .offlineOnly: return "This session is running in offline-only mode."
        case .unconfigured: return "Voice is unavailable until the hotel sets up its speech service. You can type a message."
        case .configuration: return "Check the speech service’s HTTPS address and access key in Operator setup."
        case .microphone: return "Allow microphone access for BellBot in Settings, or type your message."
        case .recording: return "The microphone couldn’t record. Try again or type your message."
        case .empty: return "No speech was recognized. Try again or type your message."
        case .unavailable(let status): return "The hotel speech service returned HTTP \(status). You can still type."
        case .invalidAudio: return "The reply could not be played. Its text is available in the chat."
        }
    }
}

enum OfflineSpeech {
    static let bundledModel = Bundle.main.url(forResource: "ggml-tiny.en-q5_1", withExtension: "bin")
    static let testSentence = "Welcome to the hotel. Your room is ready."

    static func utterance(for text: String) throws -> AVSpeechUtterance {
        let voices = AVSpeechSynthesisVoice.speechVoices().filter {
            $0.language == "en-US" && $0.identifier.hasPrefix("com.apple.")
        }
        guard let voice = voices.first(where: { $0.name == "Samantha" }) ?? voices.first else {
            throw VoiceError.missingVoice
        }
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = voice
        return utterance
    }

    static func transcribe(_ url: URL, model: URL? = bundledModel) async throws -> String {
        guard let model else {
            throw VoiceError.missingModel
        }
        // Read the bounded recording before suspension so the guest can discard it immediately.
        let file = try AVAudioFile(forReading: url)
        guard file.length > 0, Double(file.length) / file.processingFormat.sampleRate <= 35,
              let input = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)),
              let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false),
              let converter = AVAudioConverter(from: file.processingFormat, to: format) else { throw VoiceError.invalidAudio }
        try file.read(into: input)
        let capacity = ceil(Double(input.frameLength) * format.sampleRate / file.processingFormat.sampleRate) + 128
        guard let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(capacity)) else {
            throw VoiceError.invalidAudio
        }
        var supplied = false
        var error: NSError?
        let status = converter.convert(to: output, error: &error) { _, inputStatus in
            if supplied { inputStatus.pointee = .endOfStream; return nil }
            supplied = true
            inputStatus.pointee = .haveData
            return input
        }
        guard status != .error, let channel = output.floatChannelData?[0] else { throw VoiceError.invalidAudio }
        let data = Data(bytes: channel, count: Int(output.frameLength) * MemoryLayout<Float>.size)
        let text = await Task.detached(priority: .userInitiated) { BBTranscribeAudio(model.path, data) }.value
        try Task.checkCancellation()
        guard let text, !text.isEmpty else { throw VoiceError.empty }
        return text
    }
}

// AVSpeechSynthesizer delivers buffers on its own queue and marks completion with a zero-length buffer.
private final class RenderedSpeechFile: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Void, Error>?
    private var file: AVAudioFile?
    private let url: URL

    init(url: URL, continuation: CheckedContinuation<Void, Error>) {
        self.url = url
        self.continuation = continuation
    }

    func accept(_ buffer: AVAudioBuffer) {
        lock.lock()
        defer { lock.unlock() }
        guard continuation != nil else { return }
        do {
            guard let pcm = buffer as? AVAudioPCMBuffer else { throw VoiceError.invalidAudio }
            if pcm.frameLength > 0 {
                if file == nil { file = try AVAudioFile(forWriting: url, settings: pcm.format.settings) }
                try file?.write(from: pcm)
            } else {
                guard file != nil else { throw VoiceError.invalidAudio }
                finish(.success(()))
            }
        } catch { finish(.failure(error)) }
    }

    func timeout() {
        lock.lock()
        defer { lock.unlock() }
        finish(.failure(VoiceError.invalidAudio))
    }

    private func finish(_ result: Result<Void, Error>) {
        file = nil
        continuation?.resume(with: result)
        continuation = nil
    }
}

extension OfflineSpeech {
    @MainActor static func check(model: URL? = bundledModel) async throws -> String {
        let utterance = try utterance(for: testSentence)
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".caf")
        defer { try? FileManager.default.removeItem(at: url) }
        let synthesizer = AVSpeechSynthesizer()
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            let sink = RenderedSpeechFile(url: url, continuation: continuation)
            synthesizer.write(utterance) { sink.accept($0) }
            DispatchQueue.global().asyncAfter(deadline: .now() + 20) { sink.timeout() }
        }
        withExtendedLifetime(synthesizer) {}
        return try await transcribe(url, model: model)
    }
}
