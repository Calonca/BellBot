import AVFoundation
import Foundation

enum SystemVoiceEngine {
    @MainActor static func synthesize(text: String, language: VoiceLanguage) async throws -> SynthesisOutput {
        let locale: String
        switch language {
        case .en: locale = "en-US"
        case .de: locale = "de-DE"
        case .fr: locale = "fr-FR"
        case .it: locale = "it-IT"
        }
        let utterance = try OfflineSpeech.utterance(for: text, locale: locale)
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".caf")
        defer { try? FileManager.default.removeItem(at: url) }
        try await OfflineSpeech.render(utterance, to: url)
        let file = try AVAudioFile(forReading: url, commonFormat: .pcmFormatFloat32, interleaved: false)
        let format = file.processingFormat
        guard file.length > 0, let capacity = AVAudioFrameCount(exactly: file.length),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else {
            throw VoiceError.invalidAudio
        }
        try file.read(into: buffer)
        guard let channels = buffer.floatChannelData, format.channelCount > 0 else { throw VoiceError.invalidAudio }
        let count = Int(buffer.frameLength)
        var samples = Array(UnsafeBufferPointer(start: channels[0], count: count))
        if format.channelCount > 1 {
            for channel in 1..<Int(format.channelCount) {
                for index in samples.indices { samples[index] += channels[channel][index] }
            }
            for index in samples.indices { samples[index] /= Float(format.channelCount) }
        }
        guard samples.contains(where: { abs($0) > 0.0001 }) else { throw VoiceError.invalidAudio }
        try Task.checkCancellation()
        return SynthesisOutput(samples: samples, sampleRate: Int(format.sampleRate.rounded()),
                               inputUnits: text.count, inputUnitName: "characters", note: utterance.voice?.name)
    }
}
