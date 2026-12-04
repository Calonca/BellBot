import AVFoundation
import Foundation

/// Plays mono Float32 samples through AVAudioEngine.
@MainActor
final class VoiceBenchPlayer: ObservableObject {
    @Published private(set) var isPlaying = false
    private let engine = AVAudioEngine()
    private let node = AVAudioPlayerNode()
    private var attached = false
    private var generation = 0

    private var sessionIsActive = false

    func play(_ samples: [Float], sampleRate: Int, onFinished: (@MainActor @Sendable () -> Void)? = nil) throws {
        stop()
        guard !samples.isEmpty,
              let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Double(sampleRate),
                                         channels: 1, interleaved: false),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)),
              let channel = buffer.floatChannelData?[0] else { throw VoiceBenchError("No audio to play.") }
        var peak: Float = 0
        for (index, sample) in samples.enumerated() {
            guard sample.isFinite else { throw VoiceBenchError("The voice produced invalid audio. Try another preset or voice.") }
            peak = max(peak, abs(sample))
            channel[index] = max(-1, min(1, sample))
        }
        guard peak > 0 else { throw VoiceBenchError("The voice produced a silent sample. Try another preset or voice.") }
        buffer.frameLength = AVAudioFrameCount(samples.count)

        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playback, mode: .spokenAudio)
        try session.setActive(true)
        sessionIsActive = true
        if !attached {
            engine.attach(node)
            attached = true
        }
        // Reconnect each time: the sample rate can differ between models.
        engine.disconnectNodeOutput(node)
        engine.connect(node, to: engine.mainMixerNode, format: format)
        do {
            if !engine.isRunning { try engine.start() }
        } catch {
            stop()
            throw error
        }
        generation += 1
        let current = generation
        node.scheduleBuffer(buffer, at: nil, options: [], completionCallbackType: .dataPlayedBack) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.generation == current else { return }
                self.stop()
                onFinished?()
            }
        }
        node.play()
        isPlaying = true
    }

    func stop() {
        generation += 1
        if attached { node.stop() }
        if engine.isRunning { engine.stop() }
        if sessionIsActive {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
        sessionIsActive = false
        isPlaying = false
    }
}

struct VoiceBenchError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}
