import AVFoundation
import Foundation

enum VoiceError: LocalizedError {
    case unconfigured, configuration, microphone, recording, empty, unavailable(Int), invalidAudio, missingVoice(String), missingModel, offlineOnly
    var errorDescription: String? {
        switch self {
        case .missingVoice(let language): return "No system voice is installed for \(language)."
        case .missingModel: return "Voice input is ready once speech recognition has downloaded to this iPad. You can type a message."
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
    static let testSentence = "Welcome to the hotel. Your room is ready."

    static func utterance(for text: String, locale: String = "en-US") throws -> AVSpeechUtterance {
        let language = locale.split(separator: "-").first
        let voices = AVSpeechSynthesisVoice.speechVoices().filter {
            $0.language.split(separator: "-").first == language && $0.identifier.hasPrefix("com.apple.")
        }
        let preferred = voices.filter { $0.language == locale }
        // A premium or enhanced voice (Settings › Accessibility › Spoken Content) beats compact Samantha.
        let natural = preferred.filter { $0.quality != .default }.max { $0.quality.rawValue < $1.quality.rawValue }
        guard let voice = natural ?? preferred.first(where: { $0.name == "Samantha" }) ?? preferred.first ?? voices.first else {
            throw VoiceError.missingVoice(locale)
        }
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = voice
        return utterance
    }

    /// The turn so far, read again while the guest talks: the page shows it as a live caption.
    static func transcribePartial(_ samples: [Float]) async throws -> String {
        let text = try await ParakeetSpeech.shared.transcribe(samples)
        return text.contains(where: { $0.isLetter || $0.isNumber }) ? text : ""
    }

    /// Parakeet Ultra (`ParakeetSpeech`), the iPad's only speech-to-text, in any of the hotel's languages.
    static func transcribe(_ url: URL) async throws -> String {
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
        let samples = Array(UnsafeBufferPointer(start: channel, count: Int(output.frameLength)))
        // Cheap pre-filter: digital silence and non-finite input never reach the model.
        let energy = samples.reduce(0.0) { $0 + Double($1) * Double($1) }
        guard energy.isFinite, energy / Double(max(samples.count, 1)) >= 1e-8 else { throw VoiceError.empty }
        let text = try await ParakeetSpeech.shared.transcribe(samples)
        try Task.checkCancellation()
        // Silence comes back as nothing or as a lone full stop.
        guard text.contains(where: { $0.isLetter || $0.isNumber }) else { throw VoiceError.empty }
        return text
    }
}

// AVSpeechSynthesizer delivers buffers on its own queue and marks completion with a zero-length buffer.
private final class RenderedSpeechFile: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Void, Error>?
    private var file: AVAudioFile?
    private let url: URL

    init(url: URL) { self.url = url }

    func begin(_ continuation: CheckedContinuation<Void, Error>) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard !Task.isCancelled else {
            continuation.resume(throwing: CancellationError())
            return false
        }
        self.continuation = continuation
        return true
    }

    func accept(_ buffer: AVAudioBuffer) {
        lock.lock()
        defer { lock.unlock() }
        guard continuation != nil else { return }
        do {
            guard let pcm = buffer as? AVAudioPCMBuffer else { throw VoiceError.invalidAudio }
            if pcm.frameLength > 0 {
                if file == nil {
                    file = try AVAudioFile(forWriting: url, settings: pcm.format.settings,
                                           commonFormat: pcm.format.commonFormat, interleaved: pcm.format.isInterleaved)
                }
                try file?.write(from: pcm)
            } else {
                guard file != nil else { throw VoiceError.invalidAudio }
                finish(.success(()))
            }
        } catch { finish(.failure(error)) }
    }

    func fail(_ error: Error) {
        lock.lock()
        defer { lock.unlock() }
        finish(.failure(error))
    }

    private func finish(_ result: Result<Void, Error>) {
        file = nil
        continuation?.resume(with: result)
        continuation = nil
    }
}

extension OfflineSpeech {
    @MainActor static func render(_ utterance: AVSpeechUtterance, to url: URL) async throws {
        let synthesizer = AVSpeechSynthesizer()
        let sink = RenderedSpeechFile(url: url)
        let timeout = Task {
            try await Task.sleep(nanoseconds: 20_000_000_000)
            sink.fail(VoiceError.invalidAudio)
        }
        defer {
            timeout.cancel()
            synthesizer.stopSpeaking(at: .immediate)
        }
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                guard sink.begin(continuation) else { return }
                synthesizer.write(utterance) { sink.accept($0) }
            }
            try Task.checkCancellation()
        } onCancel: {
            sink.fail(CancellationError())
        }
    }

    @MainActor static func check() async throws -> String {
        let utterance = try utterance(for: testSentence)
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".caf")
        defer { try? FileManager.default.removeItem(at: url) }
        try await render(utterance, to: url)
        return try await transcribe(url)
    }
}
