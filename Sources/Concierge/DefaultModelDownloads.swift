import SwiftUI

/// A model the app fetches by itself, so nobody has to carry a 5 GB file to the iPad first.
/// The defaults live in `DefaultModels`; the files come from the pinned lists (this file for the
/// 8B, `VoiceModelFiles` for the voice), never from a URL written anywhere else.
struct DefaultModel: Identifiable, Hashable {
    /// Where the files land: one file at a fixed path, or a folder that keeps each file's `local` path.
    enum Placement: Hashable {
        case file(URL)
        case folder(URL)
    }

    let id: String
    let title: String
    /// The name the model control has room for, e.g. "8B".
    let short: String
    let detail: String
    /// Pinned Hugging Face files: the bytes under these URLs never change.
    let files: [RemoteFile]
    let placement: Placement

    /// The file whose repository the rows name: the largest one, i.e. the weights.
    var file: RemoteFile { files.max { $0.size < $1.size }! }
    var totalBytes: Int64 { files.reduce(0) { $0 + $1.size } }

    var directory: URL {
        switch placement {
        case .file(let url): return url.deletingLastPathComponent()
        case .folder(let url): return url
        }
    }

    func destination(of file: RemoteFile) -> URL {
        switch placement {
        case .file(let url): return url
        case .folder(let url): return url.appendingPathComponent(file.local)
        }
    }
}

enum DefaultModels {
    /// Apertus v1.5 8B text quantized to IQ3_M with a multilingual DE/FR/IT/EN hotel imatrix (~3.55 GiB,
    /// fits an 8 GB iPad Pro alongside Parakeet Ultra, Kokoro int8, and the WKWebView).
    /// NOTE: Replace `repo` and `revision` once the file is uploaded to the chosen Hugging Face repo.
    static let eightB = DefaultModel(
        id: "apertus-v1.5-8b-text",
        title: "Apertus v1.5 8B",
        short: "8B",
        detail: "On-device chat and check-in assessment (IQ3_M).",
        files: [RemoteFile(repo: "PENDING_HF_ACCOUNT/apertus-v1.5-8b-text-IQ3_M-GGUF",
                           revision: "main",
                           path: "apertus-v1.5-8b-text-iq3_m.gguf",
                           size: 3_815_962_784,
                           sha256: "eb5a6cb1bfa3848574dd673d77b5e31aeaaaab8c07c62e35c35b73a4d5ed0a94")],
        placement: .file(LocalApertusModel.eightBModelURL))

    /// Apertus v1.5 8B fine-tuned for BellBot (deletion tuning: some weights switched off), IQ4_XS.
    /// Not fetched on its own and not in `all`: it comes from Files (Operator setup), pinned here.
    /// NOTE: `repo` is a placeholder until the file is on Hugging Face.
    static let tunedEightB = DefaultModel(
        id: "apertus-v1.5-8b-bellbot",
        title: "Apertus 1.5 8B BellBot-tuned",
        short: "8B tuned",
        detail: "Apertus v1.5 8B fine-tuned for BellBot (IQ4_XS).",
        files: [RemoteFile(repo: "PENDING_HF_ACCOUNT/apertus-v1.5-8b-bellbot-GGUF",
                           revision: "main",
                           path: "apertus-v1.5-8b-bellbot-del2-iq4_xs.gguf",
                           size: 4_464_458_656,
                           sha256: "13e3a18f383a0e62ad7954136f456f4b15104aa5a1c2b9ce1a3fc8b55bcda191")],
        placement: .file(LocalApertusModel.tunedEightBModelURL))

    /// The guest voice: the Kokoro v1.0 int8 files `VoiceBenchWorker.synthesizeGuestReply` speaks with
    /// (model.int8.onnx, voices.bin, tokens.txt and espeak-ng-data, 160 MB), pinned in
    /// `VoiceModelFiles.kokoroInt8` and stored where the voice bench keeps them, so either one
    /// finds what the other downloaded. Without it a reply is text only (open voices only, never the system voice).
    static let guestVoice = DefaultModel(
        id: VoiceModelID.kokoroInt8.rawValue,
        title: "Kokoro guest voice",
        short: "Voice",
        detail: "Speaks BellBot's replies on this iPad.",
        files: VoiceModelFiles.kokoroInt8,
        placement: .folder(VoiceBenchStorage.directory(for: .kokoroInt8)))

    /// Every model the app fetches on its own. Add a row to download another default. The voice is
    /// only fetched by a build that can run it (sherpa-onnx linked, scripts/prepare-voice-bench.sh).
    static let all: [DefaultModel] = [eightB] + (VoiceModelCatalog.kokoroInt8.isAvailable ? [guestVoice] : [])

    // Speech recognition is not a row here: Parakeet Ultra (`ParakeetSpeech`, `VoiceModelCatalog.speechRecognition`)
    // is fetched by `ModelDownloader` after launch and shown by `SpeechRecognitionRow`.

    /// The model the app runs and shows as selected, until the operator chooses another one.
    /// This is the only place that decides it: the picker, the concierge, the bridge and the web
    /// page all read this answer instead of carrying a default of their own.
    static var selection: BellBotModel {
        .local(.eightB)
    }

    /// A model the operator chose is kept. Without a choice the app runs the declared default,
    /// whether or not its weights have arrived: the engine falls back to Mini until they do.
    static func selection(following current: BellBotModel, chosen: Bool) -> BellBotModel {
        chosen ? current : selection
    }
}

/// Fetches the default models in the background from the moment the app opens, so the operator's
/// setup and the guest's registration are all the waiting the first arrival needs. An interrupted
/// download resumes from its `.part` file, also after the app was closed.
@MainActor
final class DefaultModelDownloads: ObservableObject {
    enum State: Equatable {
        case waiting
        case downloading(done: Int64, total: Int64)
        case verifying
        case ready
        case failed(String)

        var isBusy: Bool {
            switch self {
            case .waiting, .downloading, .verifying: return true
            case .ready, .failed: return false
            }
        }
    }

    static let shared = DefaultModelDownloads()

    /// Called on every change, so a screen that watches progress (the web UI) needs no polling.
    var onChange: (() -> Void)?
    @Published private(set) var states: [String: State] = [:] {
        didSet { onChange?() }
    }
    private var tasks: [String: Task<Void, Never>] = [:]

    private init() {}

    func state(of model: DefaultModel) -> State {
        states[model.id] ?? (isInstalled(model) ? .ready : .waiting)
    }

    /// The model that is still arriving, with its progress, for the one line the guest sees.
    /// A failure is the operator's business and stays in Operator setup.
    var pending: (model: DefaultModel, state: State)? { pending(among: DefaultModels.all) }

    func pending(among models: [DefaultModel]) -> (model: DefaultModel, state: State)? {
        for model in models where !isInstalled(model) {
            switch state(of: model) {
            case .waiting, .downloading, .verifying: return (model, state(of: model))
            case .ready, .failed: continue
            }
        }
        return nil
    }

    /// Safe to call from every screen and from every return to the app: a model already on disk,
    /// already downloading, or already verified is left alone. A failed one is tried again.
    func start() {
        guard !BellBotModel.forcedOffline else { return }
        for model in DefaultModels.all { start(model) }
    }

    func start(_ model: DefaultModel) {
        guard tasks[model.id] == nil else { return }
        if isInstalled(model) {
            states[model.id] = .ready
            return
        }
        states[model.id] = .downloading(done: partialBytes(model), total: model.totalBytes)
        tasks[model.id] = Task { [weak self] in await self?.run(model) }
    }

    /// Stops the download and keeps the `.part` file for the next attempt.
    func cancel(_ model: DefaultModel) {
        tasks[model.id]?.cancel()
    }

    func isInstalled(_ model: DefaultModel) -> Bool {
        // A guest voice the voice bench already installed (int8 or fp32) is the voice the guest hears.
        if model.id == DefaultModels.guestVoice.id, VoiceBenchWorker.hasInstalledGuestVoice { return true }
        return model.files.allSatisfy { isComplete($0, of: model) }
    }

    func partialBytes(_ model: DefaultModel) -> Int64 {
        model.files.reduce(0) { sum, file in
            if isComplete(file, of: model) { return sum + file.size }
            let part = model.destination(of: file).appendingPathExtension("part")
            let size = (try? part.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? nil
            return sum + min(Int64(size ?? 0), file.size)
        }
    }

    /// Complete means the pinned size, as `VoiceBenchStorage.isComplete`: the SHA-256 was checked
    /// before the `.part` file was renamed into place.
    private func isComplete(_ file: RemoteFile, of model: DefaultModel) -> Bool {
        let size = (try? model.destination(of: file).resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? nil
        return size.map { Int64($0) } == file.size
    }

    private func run(_ model: DefaultModel) async {
        defer { tasks[model.id] = nil }
        do {
            // The weights are large and reproducible: keep them out of iCloud and off a backup.
            var directory = model.directory
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            var properties = URLResourceValues()
            properties.isExcludedFromBackup = true
            try directory.setResourceValues(properties)
            let need = model.totalBytes - partialBytes(model) + 500_000_000
            if let free = Self.freeSpace(), free < need {
                throw DownloadError("Not enough free space for \(model.title): \(Self.format(need)) is needed, \(Self.format(free)) is free.")
            }
            // One file at a time, each resumed from its own `.part` and checked against its pin.
            for file in model.files where !isComplete(file, of: model) {
                try Task.checkCancellation()
                let base = partialBytes(model) - partialBytes(of: file, in: model)
                states[model.id] = .downloading(done: base + partialBytes(of: file, in: model), total: model.totalBytes)
                try await FileFetcher.fetch(file, to: model.destination(of: file)) { [weak self] written in
                    Task { @MainActor in
                        guard let self, self.tasks[model.id] != nil else { return }
                        // Never overwrite a cancelled or finished state with a late update.
                        guard self.state(of: model).isBusy else { return }
                        self.states[model.id] = .downloading(done: base + written, total: model.totalBytes)
                    }
                } verifying: { [weak self] in
                    // Only a hashed file takes long enough to say so; a size check is instant.
                    guard file.sha256 != nil else { return }
                    Task { @MainActor in
                        guard let self, self.tasks[model.id] != nil, self.state(of: model).isBusy else { return }
                        self.states[model.id] = .verifying
                    }
                }
            }
            states[model.id] = isInstalled(model) ? .ready : .failed("The download did not produce \(model.title). Try again.")
        } catch is CancellationError {
            states[model.id] = .waiting
        } catch {
            states[model.id] = .failed(error.localizedDescription)
        }
    }

    private func partialBytes(of file: RemoteFile, in model: DefaultModel) -> Int64 {
        let part = model.destination(of: file).appendingPathExtension("part")
        let size = (try? part.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? nil
        return min(Int64(size ?? 0), file.size)
    }

    private static func freeSpace() -> Int64? {
        let values = try? URL.applicationSupportDirectory
            .resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
        return values?.volumeAvailableCapacityForImportantUsage
    }

    static func format(_ bytes: Int64) -> String {
        ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file)
    }
}

/// The automatic download of one default model in Operator setup, with the one action an operator
/// may need. The Files import stays available below it.
struct DefaultModelRow: View {
    let model: DefaultModel
    @ObservedObject private var downloads = DefaultModelDownloads.shared

    var body: some View {
        let state = downloads.state(of: model)
        Group {
            switch state {
            case .ready:
                Label("Downloaded from \(model.file.repo) · \(DefaultModelDownloads.format(model.totalBytes))",
                      systemImage: "checkmark.circle")
            case .downloading(let done, let total):
                ProgressView(value: Double(done), total: Double(max(total, 1))) {
                    Text("Downloading \(model.title) · \(Int(done * 100 / max(total, 1)))% of \(DefaultModelDownloads.format(total))")
                        .font(.callout)
                }
                Button("Pause download") { downloads.cancel(model) }
            case .verifying:
                ProgressView { Text("Verifying SHA-256 · \(DefaultModelDownloads.format(model.totalBytes))").font(.callout) }
            case .waiting:
                Label("Waiting to download \(model.title) · \(DefaultModelDownloads.format(model.totalBytes))",
                      systemImage: "arrow.down.circle")
                Button("Download now") { downloads.start(model) }
            case .failed(let message):
                Label(message, systemImage: "exclamationmark.triangle").font(.callout)
                Button("Try again") { downloads.start(model) }
            }
        }
        .accessibilityIdentifier("defaultModelRow")
    }
}

/// Parakeet Ultra, the iPad's only speech-to-text, downloaded by `ModelDownloader` after launch
/// (`ParakeetSpeech.start`). Until it is ready, voice input is off and guests type.
struct SpeechRecognitionRow: View {
    @ObservedObject private var downloader = ModelDownloader.shared

    var body: some View {
        let spec = ParakeetSpeech.spec
        Group {
            if ParakeetSpeech.isInstalled {
                Label("Speech recognition · \(spec.name) · \(ModelDownloader.format(spec.totalBytes))",
                      systemImage: "checkmark.circle")
            } else {
                switch downloader.state(of: spec) {
                case .ready:
                    Label("Speech recognition · \(spec.name) · \(ModelDownloader.format(spec.totalBytes))",
                          systemImage: "checkmark.circle")
                case .downloading(let done, let total, _):
                    ProgressView(value: Double(done), total: Double(max(total, 1))) {
                        Text("Downloading speech recognition · \(Int(done * 100 / max(total, 1)))% of \(ModelDownloader.format(total))")
                            .font(.callout)
                    }
                    Button("Pause download") { downloader.cancel(spec.id) }
                case .verifying:
                    ProgressView { Text("Verifying SHA-256 · \(ModelDownloader.format(spec.totalBytes))").font(.callout) }
                case .missing(let left):
                    Label("Speech recognition has not downloaded yet · \(ModelDownloader.format(left)) left. Guests can type until then.",
                          systemImage: "arrow.down.circle")
                    Button("Download now") { ParakeetSpeech.start() }
                case .failed(let message):
                    Label(message, systemImage: "exclamationmark.triangle").font(.callout)
                    Button("Try again") { ParakeetSpeech.start() }
                }
            }
        }
        .accessibilityIdentifier("speechRecognitionRow")
    }
}

/// Operator setup's view of the guest's speech: recognition (Parakeet) and the voice (Kokoro) are both
/// downloaded. Says what is missing in a sentence, so a gap shows here and not at the guest's first word.
struct SpeechModelsSection: View {
    var body: some View {
        Section {
            SpeechRecognitionRow()
            if DefaultModels.all.contains(DefaultModels.guestVoice) {
                DefaultModelRow(model: DefaultModels.guestVoice)
            } else {
                Label("This build cannot run the guest voice (no sherpa-onnx): replies are text only, never the iPad's system voice. Run scripts/prepare-voice-bench.sh and link it.",
                      systemImage: "exclamationmark.triangle")
                    .font(.callout)
            }
        } header: {
            Text("Guest speech")
        } footer: {
            Text("Speech recognition (Parakeet Ultra by moondream on NVIDIA Parakeet TDT 0.6B v3, CC-BY-4.0, Core ML build by FluidInference) downloads on its own, 632 MB, pinned. The Kokoro voice (hexgrad Kokoro-82M, Apache-2.0; espeak-ng data, GPL-3.0) downloads on its own, 160 MB, pinned like the 8B.")
        }
        .accessibilityIdentifier("speechModels")
    }
}

/// What the concierge pill shows while a default model is still arriving: only how far it got, next
/// to the model the pill already names. Renders nothing once every default is in place.
struct DefaultModelInlineProgress: View {
    @ObservedObject private var downloads = DefaultModelDownloads.shared

    var body: some View {
        // The pill names the language model, so only its download belongs next to it.
        if let pending = downloads.pending(among: [DefaultModels.eightB]) {
            switch pending.state {
            case .downloading(let done, let total):
                let percent = Int(done * 100 / max(total, 1))
                HStack(spacing: 4) {
                    ProgressView(value: Double(done), total: Double(max(total, 1)))
                        .frame(width: 26)
                    Text("\(percent)%").font(.caption2).monospacedDigit()
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Downloading \(pending.model.title), \(percent) percent")
            case .waiting, .verifying:
                ProgressView().controlSize(.mini)
                    .accessibilityLabel("Preparing \(pending.model.title)")
            case .ready, .failed:
                EmptyView()
            }
        }
    }
}

/// One line the guest or the operator reads while a default model is still arriving. Renders
/// nothing once every model is in place.
struct DefaultModelProgressLine: View {
    @ObservedObject private var downloads = DefaultModelDownloads.shared
    var alignment: HorizontalAlignment = .leading

    var body: some View {
        if let pending = downloads.pending {
            VStack(alignment: alignment, spacing: 4) {
                switch pending.state {
                case .downloading(let done, let total):
                    ProgressView(value: Double(done), total: Double(total)) {
                        Text("Preparing \(pending.model.title) · \(Int(done * 100 / max(total, 1)))%")
                            .font(.caption)
                    }
                    .frame(maxWidth: 320)
                case .verifying:
                    ProgressView { Text("Verifying \(pending.model.title)") .font(.caption) }
                case .waiting:
                    Label("Preparing \(pending.model.title)", systemImage: "arrow.down.circle")
                        .font(.caption)
                case .ready, .failed:
                    EmptyView()
                }
            }
            .accessibilityIdentifier("defaultModelProgress")
        }
    }
}
