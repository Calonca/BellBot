import SwiftUI

/// A model the app fetches by itself, so nobody has to carry a 5 GB file to the iPad first.
/// The defaults live in `DefaultModels`; no other file names a model URL.
struct DefaultModel: Identifiable, Hashable {
    let id: String
    let title: String
    /// The name the model control has room for, e.g. "8B". The progress it shows while the model
    /// arrives has to name what is arriving: next to the fallback's label a bare percentage reads
    /// as the fallback's own progress.
    let short: String
    let detail: String
    /// Pinned Hugging Face file: the bytes under this URL never change.
    let file: RemoteFile
    let destination: URL

    var totalBytes: Int64 { file.size }
}

enum DefaultModels {
    /// The model named by `docs/v1.5-identity-recipe.md`. The revision pins the exact bytes the
    /// app verifies: the same size and SHA-256 that `scripts/test-ipad-8b.sh` copies by USB.
    static let eightB = DefaultModel(
        id: "apertus-v1.5-8b-text",
        title: "Apertus v1.5 8B",
        short: "8B",
        detail: "Reads the ID at check-in on this iPad.",
        file: RemoteFile(repo: "Colby/apertus-v1.5-8b-text-Q4_K_M-GGUF",
                         revision: "248ec68a63e219e3f061e4c946fc8a20d63b9975",
                         path: "apertus-v1.5-8b-text-q4_k_m.gguf",
                         size: 5_059_027_136,
                         sha256: "a037df8d87ff6caacee794ee85f55342f2152e0d359b7389033300c3bee5f299"),
        destination: LocalApertusModel.eightBModelURL)

    /// Every model the app fetches on its own. Add a row to download another default.
    static let all: [DefaultModel] = [eightB]

    /// The model the app runs and shows as selected, until the operator chooses another one.
    /// This is the only place that decides it: the picker, the concierge, the bridge and the web
    /// page all read this answer instead of carrying a default of their own.
    static var selection: BellBotModel {
        LocalEightBWeights.isInstalled ? .local(.eightB) : .local(.mini)
    }

    /// A model the operator chose is kept. Without a choice the app moves onto the default as it
    /// arrives, so a finished download switches the concierge from Mini to the 8B by itself.
    static func selection(following current: BellBotModel, chosen: Bool) -> BellBotModel {
        guard !chosen, case .local(.mini) = current, LocalEightBWeights.isInstalled else { return current }
        return .local(.eightB)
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
    var pending: (model: DefaultModel, state: State)? {
        for model in DefaultModels.all where !isInstalled(model) {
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
        let size = (try? model.destination.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? nil
        return size.map { Int64($0) } == model.totalBytes
    }

    func partialBytes(_ model: DefaultModel) -> Int64 {
        let part = model.destination.appendingPathExtension("part")
        let size = (try? part.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? nil
        return min(Int64(size ?? 0), model.totalBytes)
    }

    private func run(_ model: DefaultModel) async {
        defer { tasks[model.id] = nil }
        do {
            // The weights are large and reproducible: keep them out of iCloud and off a backup.
            var directory = model.destination.deletingLastPathComponent()
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            var properties = URLResourceValues()
            properties.isExcludedFromBackup = true
            try directory.setResourceValues(properties)
            let need = model.totalBytes - partialBytes(model) + 500_000_000
            if let free = Self.freeSpace(), free < need {
                throw DownloadError("Not enough free space for \(model.title): \(Self.format(need)) is needed, \(Self.format(free)) is free.")
            }
            try await FileFetcher.fetch(model.file, to: model.destination) { [weak self] written in
                Task { @MainActor in
                    guard let self, self.tasks[model.id] != nil else { return }
                    // Never overwrite a cancelled or finished state with a late update.
                    guard self.state(of: model).isBusy else { return }
                    self.states[model.id] = .downloading(done: written, total: model.totalBytes)
                }
            } verifying: { [weak self] in
                Task { @MainActor in
                    guard let self, self.tasks[model.id] != nil, self.state(of: model).isBusy else { return }
                    self.states[model.id] = .verifying
                }
            }
            states[model.id] = isInstalled(model) ? .ready : .failed("The download did not produce \(model.title). Try again.")
        } catch is CancellationError {
            states[model.id] = .waiting
        } catch {
            states[model.id] = .failed(error.localizedDescription)
        }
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

/// What the concierge pill shows while a default model is still arriving: the session is running on
/// the fallback model, and this says which one is on its way and how far it got, in the chat and in
/// the dashboard alike. Renders nothing once every default is in place.
struct DefaultModelInlineProgress: View {
    @ObservedObject private var downloads = DefaultModelDownloads.shared

    var body: some View {
        if let pending = downloads.pending {
            switch pending.state {
            case .downloading(let done, let total):
                let percent = Int(done * 100 / max(total, 1))
                HStack(spacing: 4) {
                    Image(systemName: "arrow.down").font(.caption2.weight(.semibold))
                    ProgressView(value: Double(done), total: Double(max(total, 1)))
                        .frame(width: 26)
                    Text("\(pending.model.short) \(percent)%").font(.caption2).monospacedDigit()
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Downloading \(pending.model.title), \(percent) percent")
            case .waiting, .verifying:
                HStack(spacing: 4) {
                    ProgressView().controlSize(.mini)
                    Text(pending.model.short).font(.caption2)
                }
                .accessibilityElement(children: .ignore)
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
