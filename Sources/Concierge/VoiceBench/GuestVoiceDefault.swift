import Foundation

/// Makes `VoiceModelCatalog.guestDefault` BellBot's voice without anyone opening the voice screen:
/// download the missing files (resuming any `.part`), then load the model before the first reply.
@MainActor
enum GuestVoiceDefault {
    /// Safe on every return to the app: a complete model is only warmed, a running download is left alone.
    static func start() {
        let spec = VoiceModelCatalog.guestDefault
        guard spec.isAvailable else { return }
        if VoiceBenchStorage.missingFiles(for: spec).isEmpty {
            Task { await VoiceBenchWorker.guestVoice.warmGuestVoice() }
            return
        }
        guard !BellBotModel.forcedOffline, !ModelDownloader.shared.isDownloading(spec.id) else { return }
        ModelDownloader.shared.download(spec)
    }
}
