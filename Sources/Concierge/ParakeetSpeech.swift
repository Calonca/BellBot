import FluidAudio
import Foundation

/// The guest's words on the iPad, and the only speech-to-text on it: Parakeet Ultra through FluidAudio on the
/// Neural Engine, in any of the hotel's languages. The model (`VoiceModelCatalog.speechRecognition`, 632 MB)
/// arrives with `ModelDownloader` after launch and stays loaded, like the guest voice. Until it is ready, voice
/// input is unavailable and the guest types.
actor ParakeetSpeech {
    enum Status: Equatable {
        case downloading, loading, ready
        case failed(String)
    }

    static let shared = ParakeetSpeech()

    /// What the page and the microphone read. Changes call `onChange`.
    @MainActor private(set) static var status = Status.downloading
    @MainActor static var onChange: (() -> Void)?
    @MainActor static var isReady: Bool { status == .ready }

    private var manager: AsrManager?
    private var warming = false
    /// A model that failed to load is not tried again until the app restarts.
    private var failure: Error?

    static var spec: VoiceModelSpec { VoiceModelCatalog.speechRecognition }

    static var isInstalled: Bool { VoiceBenchStorage.missingFiles(for: spec).isEmpty }

    /// Like `GuestVoiceDefault.start`: safe on every return to the app. Downloads what is missing; a complete
    /// model is loaded. `ModelDownloader` calls it again when the download finishes.
    @MainActor static func start() {
        if isInstalled {
            Task { await shared.warm() }
            return
        }
        guard !BellBotModel.forcedOffline, !ModelDownloader.shared.isDownloading(spec.id) else { return }
        ModelDownloader.shared.download(spec)
    }

    @MainActor private static func publish(_ next: Status) {
        guard status != next else { return }
        status = next
        onChange?()
    }

    /// The first load on a device compiles the graphs for the Neural Engine; Core ML caches that.
    func warm() async {
        guard manager == nil, !warming, failure == nil, Self.isInstalled else { return }
        warming = true
        defer { warming = false }
        await Self.publish(.loading)
        do {
            let models = try AsrModels.loadLocal(from: VoiceBenchStorage.directory(for: Self.spec.id), version: .ultra)
            manager = AsrManager(config: .default, models: models)
            await Self.publish(.ready)
        } catch {
            failure = error
            await Self.publish(.failed(error.localizedDescription))
        }
    }

    /// 16 kHz mono samples in, text out. FluidAudio splits audio longer than its 15 s window itself.
    func transcribe(_ samples: [Float]) async throws -> String {
        guard let manager else { throw failure ?? VoiceError.missingModel }
        // FluidAudio rejects less than 0.3 s; for the guest that is no speech.
        guard samples.count >= 4_800 else { throw VoiceError.empty }
        var state = TdtDecoderState.make(decoderLayers: await manager.decoderLayerCount)
        let result = try await manager.transcribe(samples, decoderState: &state)
        return result.text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }
}
