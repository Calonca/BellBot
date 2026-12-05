import CryptoKit
import Foundation

/// One file of a model, pinned to a Hugging Face commit so the download never changes under the app.
struct RemoteFile: Hashable, Sendable {
    let repo: String
    let revision: String
    /// Path inside the Hugging Face repository.
    let path: String
    /// Path inside the model's local folder. Defaults to `path`.
    let local: String
    let size: Int64
    /// SHA-256 of the file, known for Git LFS files. Small text files are checked by size only.
    let sha256: String?

    init(repo: String, revision: String, path: String, local: String? = nil, size: Int64, sha256: String? = nil) {
        self.repo = repo
        self.revision = revision
        self.path = path
        self.local = local ?? path
        self.size = size
        self.sha256 = sha256
    }

    var url: URL {
        let escaped = path.split(separator: "/")
            .map { $0.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? String($0) }
            .joined(separator: "/")
        return URL(string: "https://huggingface.co/\(repo)/resolve/\(revision)/\(escaped)")!
    }
}

enum VoiceBenchStorage {
    static var root: URL {
        URL.applicationSupportDirectory.appendingPathComponent("VoiceBench", isDirectory: true)
    }

    static func directory(for id: VoiceModelID) -> URL {
        root.appendingPathComponent(id.rawValue, isDirectory: true)
    }

    static func url(of file: RemoteFile, for id: VoiceModelID) -> URL {
        directory(for: id).appendingPathComponent(file.local)
    }

    static func isComplete(_ file: RemoteFile, for id: VoiceModelID) -> Bool {
        let url = url(of: file, for: id)
        guard let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize else { return false }
        return Int64(size) == file.size
    }

    static func missingFiles(for spec: VoiceModelSpec) -> [RemoteFile] {
        spec.files.filter { !isComplete($0, for: spec.id) }
    }

    static func bytesOnDisk(for id: VoiceModelID) -> Int64 {
        let directory = directory(for: id)
        guard let walker = FileManager.default.enumerator(at: directory, includingPropertiesForKeys: [.fileSizeKey]) else { return 0 }
        var total: Int64 = 0
        for case let url as URL in walker {
            total += Int64((try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
        }
        return total
    }

    static func freeSpace() -> Int64? {
        let values = try? URL.applicationSupportDirectory.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
        return values?.volumeAvailableCapacityForImportantUsage
    }

    static func prepareDirectory(for id: VoiceModelID) throws {
        let manager = FileManager.default
        try manager.createDirectory(at: root, withIntermediateDirectories: true)
        var rootURL = root
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try rootURL.setResourceValues(values)
        try manager.createDirectory(at: directory(for: id), withIntermediateDirectories: true)
    }

    static func delete(_ id: VoiceModelID) throws {
        let directory = directory(for: id)
        if FileManager.default.fileExists(atPath: directory.path) {
            try FileManager.default.removeItem(at: directory)
        }
    }
}

/// Downloads a model's files one at a time. An interrupted file stays as `<name>.part` and the next
/// attempt continues it with an HTTP range request, also after the app was closed.
@MainActor
final class ModelDownloader: ObservableObject {
    /// The app's only downloader: the launch download of the default guest voice and the voice screen
    /// share it, so two tasks never write the same `.part` file.
    static let shared = ModelDownloader()

    enum State: Equatable {
        case missing(bytes: Int64)
        case downloading(done: Int64, total: Int64, file: String)
        case verifying(file: String)
        case ready(bytes: Int64)
        case failed(String)
    }

    @Published private(set) var states: [VoiceModelID: State] = [:]
    private var tasks: [VoiceModelID: Task<Void, Never>] = [:]

    func refresh(_ spec: VoiceModelSpec) {
        guard tasks[spec.id] == nil, !spec.files.isEmpty else { return }
        let missing = VoiceBenchStorage.missingFiles(for: spec)
        states[spec.id] = missing.isEmpty
            ? .ready(bytes: spec.totalBytes)
            : .missing(bytes: missing.reduce(0) { $0 + $1.size })
    }

    func state(of spec: VoiceModelSpec) -> State {
        states[spec.id] ?? .missing(bytes: spec.totalBytes)
    }

    func isDownloading(_ id: VoiceModelID) -> Bool { tasks[id] != nil }

    func download(_ spec: VoiceModelSpec) {
        guard tasks[spec.id] == nil else { return }
        let missing = VoiceBenchStorage.missingFiles(for: spec)
        let need = missing.reduce(0) { $0 + $1.size }
        if let free = VoiceBenchStorage.freeSpace(), free < need + 500_000_000 {
            states[spec.id] = .failed("Not enough free space: needs \(Self.format(need)) plus 500 MB, \(Self.format(free)) free.")
            return
        }
        tasks[spec.id] = Task { [weak self] in
            await self?.run(spec, missing: missing)
        }
    }

    func cancel(_ id: VoiceModelID) {
        tasks[id]?.cancel()
    }

    func delete(_ spec: VoiceModelSpec) {
        tasks[spec.id]?.cancel()
        do {
            try VoiceBenchStorage.delete(spec.id)
            states[spec.id] = .missing(bytes: spec.totalBytes)
        } catch {
            states[spec.id] = .failed(error.localizedDescription)
        }
    }

    private func run(_ spec: VoiceModelSpec, missing: [RemoteFile]) async {
        defer { tasks[spec.id] = nil }
        let total = spec.totalBytes
        var finished = spec.totalBytes - missing.reduce(0) { $0 + $1.size }
        do {
            try VoiceBenchStorage.prepareDirectory(for: spec.id)
            for file in missing {
                let base = finished
                let name = (file.local as NSString).lastPathComponent
                states[spec.id] = .downloading(done: base, total: total, file: name)
                let target = VoiceBenchStorage.url(of: file, for: spec.id)
                try await FileFetcher.fetch(file, to: target) { [weak self] written in
                    Task { @MainActor in
                        // Late updates must not overwrite a finished, paused or failed state.
                        guard let self, case .downloading? = self.states[spec.id] else { return }
                        self.states[spec.id] = .downloading(done: base + written, total: total, file: name)
                    }
                } verifying: { [weak self] in
                    Task { @MainActor in
                        guard let self, case .downloading? = self.states[spec.id] else { return }
                        self.states[spec.id] = .verifying(file: name)
                    }
                }
                finished += file.size
            }
            states[spec.id] = .ready(bytes: total)
            if spec.id == VoiceModelCatalog.guestDefault.id {
                Task { await VoiceBenchWorker.guestVoice.warmGuestVoice() }
            }
            if spec.id == ParakeetSpeech.spec.id { ParakeetSpeech.start() }
        } catch is CancellationError {
            let left = VoiceBenchStorage.missingFiles(for: spec).reduce(0) { $0 + $1.size }
            states[spec.id] = .failed("Paused with about \(Self.format(left)) left. Tap Download to continue where it stopped.")
        } catch {
            states[spec.id] = .failed(error.localizedDescription)
        }
    }

    static func format(_ bytes: Int64) -> String {
        ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file)
    }
}

/// Streams one file into `<target>.part`, continuing from its current length. Also used by
/// `DefaultModelDownloads`, which fetches the default models without the operator importing them.
final class FileFetcher: NSObject, URLSessionDataDelegate {
    private static let session: URLSession = {
        let configuration = URLSessionConfiguration.default
        configuration.timeoutIntervalForRequest = 60
        configuration.waitsForConnectivity = true
        return URLSession(configuration: configuration)
    }()

    private let part: URL
    private let expected: Int64
    private let progress: (Int64) -> Void
    private var handle: FileHandle?
    private var written: Int64
    private var failure: Error?
    private var continuation: CheckedContinuation<Void, Error>?
    private var lastReport = Date.distantPast

    private init(part: URL, expected: Int64, offset: Int64, progress: @escaping (Int64) -> Void) {
        self.part = part
        self.expected = expected
        self.written = offset
        self.progress = progress
    }

    static func fetch(_ file: RemoteFile, to target: URL, progress: @escaping (Int64) -> Void,
                      verifying: () -> Void) async throws {
        let manager = FileManager.default
        try manager.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
        let part = target.appendingPathExtension("part")
        var offset = Int64((try? part.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
        if offset > file.size {
            try manager.removeItem(at: part)
            offset = 0
        }
        if !manager.fileExists(atPath: part.path) {
            guard manager.createFile(atPath: part.path, contents: nil) else { throw DownloadError("Could not create \(part.lastPathComponent).") }
        }
        if offset < file.size {
            var request = URLRequest(url: file.url)
            if offset > 0 { request.setValue("bytes=\(offset)-", forHTTPHeaderField: "Range") }
            let fetcher = FileFetcher(part: part, expected: file.size, offset: offset, progress: progress)
            try await fetcher.start(request)
        }
        verifying()
        try verify(part, file)
        if manager.fileExists(atPath: target.path) { try manager.removeItem(at: target) }
        try manager.moveItem(at: part, to: target)
    }

    private static func verify(_ part: URL, _ file: RemoteFile) throws {
        let size = Int64((try? part.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? -1)
        guard size == file.size else {
            try? FileManager.default.removeItem(at: part)
            throw DownloadError("\(file.local) has \(size) bytes, expected \(file.size). Download it again.")
        }
        guard let expectedDigest = file.sha256 else { return }
        let input = try FileHandle(forReadingFrom: part)
        defer { try? input.close() }
        var hash = SHA256()
        while true {
            try Task.checkCancellation()
            let done = try autoreleasepool { () -> Bool in
                guard let data = try input.read(upToCount: 8 * 1024 * 1024), !data.isEmpty else { return true }
                hash.update(data: data)
                return false
            }
            if done { break }
        }
        let digest = hash.finalize().map { String(format: "%02x", $0) }.joined()
        guard digest == expectedDigest else {
            try? FileManager.default.removeItem(at: part)
            throw DownloadError("\(file.local) failed its SHA-256 check. Download it again.")
        }
    }

    private func start(_ request: URLRequest) async throws {
        let task = Self.session.dataTask(with: request)
        task.delegate = self
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                self.continuation = continuation
                task.resume()
            }
        } onCancel: {
            task.cancel()
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        do {
            guard let http = response as? HTTPURLResponse else { throw DownloadError("Unexpected response.") }
            let handle = try FileHandle(forWritingTo: part)
            switch http.statusCode {
            case 206:
                // Continue the partial file only if the server resumed where it ends.
                let range = http.value(forHTTPHeaderField: "Content-Range") ?? ""
                guard range.hasPrefix("bytes \(written)-") else { throw DownloadError("The server resumed at the wrong offset (\(range)).") }
                _ = try handle.seekToEnd()
            case 200:
                try handle.truncate(atOffset: 0)
                written = 0
            default:
                throw DownloadError("Hugging Face returned HTTP \(http.statusCode) for \(part.deletingPathExtension().lastPathComponent).")
            }
            self.handle = handle
            completionHandler(.allow)
        } catch {
            failure = error
            completionHandler(.cancel)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard failure == nil, let handle else { return }
        do {
            try handle.write(contentsOf: data)
            written += Int64(data.count)
            if written > expected { throw DownloadError("The server sent more data than expected.") }
            let now = Date()
            if now.timeIntervalSince(lastReport) > 0.2 {
                lastReport = now
                progress(written)
            }
        } catch {
            failure = error
            dataTask.cancel()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        try? handle?.synchronize()
        try? handle?.close()
        handle = nil
        progress(written)
        let outcome: Error?
        if let failure {
            outcome = failure
        } else if let error = error as? URLError, error.code == .cancelled {
            outcome = CancellationError()
        } else {
            outcome = error
        }
        if let outcome { continuation?.resume(throwing: outcome) } else { continuation?.resume() }
        continuation = nil
    }
}

struct DownloadError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}
