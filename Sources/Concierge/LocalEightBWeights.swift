import CryptoKit
import Darwin
import Foundation

/// A local 8B GGUF imported from Files and checked against its pin: the base 8B (`shared`)
/// or the BellBot-tuned 8B (`tuned`).
actor LocalEightBWeights {
    static let shared = LocalEightBWeights(DefaultModels.eightB)
    static let tuned = LocalEightBWeights(DefaultModels.tunedEightB)

    private let pin: DefaultModel

    /// The base 8B, as before; `tunedIsInstalled` answers for the tuned file.
    static var installedURL: URL? { installedFile(DefaultModels.eightB) }
    static var isInstalled: Bool { installedURL != nil }
    static var tunedIsInstalled: Bool { installedFile(DefaultModels.tunedEightB) != nil }

    private static func installedFile(_ pin: DefaultModel) -> URL? {
        let url = pin.destination(of: pin.file)
        guard let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
              values.isRegularFile == true, let size = values.fileSize,
              Int64(size) == pin.file.size else { return nil }
        return url
    }

    private init(_ pin: DefaultModel) { self.pin = pin }

    private var expectedSize: Int64 { pin.file.size }

    func install(from source: URL, progress: @Sendable (Int) -> Void) throws {
        try Task.checkCancellation()
        let accessed = source.startAccessingSecurityScopedResource()
        defer { if accessed { source.stopAccessingSecurityScopedResource() } }

        // Files providers can materialize a selected document during coordinated access.
        var coordinationError: NSError?
        var outcome: Result<Void, Error>?
        NSFileCoordinator().coordinate(readingItemAt: source, options: [], error: &coordinationError) { url in
            outcome = Result { try copyAndVerify(url, progress: progress) }
        }
        if let coordinationError { throw coordinationError }
        guard let outcome else { throw ImportError("Files could not open the selected model. Try selecting it again.") }
        try outcome.get()
    }

    private func copyAndVerify(_ source: URL, progress: (Int) -> Void) throws {
        let model = pin.destination(of: pin.file)
        let input = try FileHandle(forReadingFrom: source)
        defer { try? input.close() }
        guard try input.seekToEnd() == UInt64(expectedSize) else {
            let formatted = ByteCountFormatter.string(fromByteCount: expectedSize, countStyle: .file)
            throw ImportError("This file has the wrong size. Choose \(model.lastPathComponent) (\(formatted)).")
        }
        try input.seek(toOffset: 0)

        let manager = FileManager.default
        var directory = model.deletingLastPathComponent()
        try manager.createDirectory(at: directory, withIntermediateDirectories: true)
        var resources = URLResourceValues()
        resources.isExcludedFromBackup = true
        try directory.setResourceValues(resources)

        // The actor serializes imports. A fresh attempt truncates any interrupted staging file.
        let staging = model.appendingPathExtension("importing")
        defer { try? manager.removeItem(at: staging) }
        try Data().write(to: staging)
        let output = try FileHandle(forWritingTo: staging)
        defer { try? output.close() }
        var hash = SHA256()
        var copied: Int64 = 0
        var lastPercent = 0
        while true {
            try Task.checkCancellation()
            let finished = try autoreleasepool {
                guard let data = try input.read(upToCount: 4 * 1024 * 1024), !data.isEmpty else { return true }
                copied += Int64(data.count)
                guard copied <= expectedSize else { throw ImportError("The file changed during import. Try again.") }
                try output.write(contentsOf: data)
                hash.update(data: data)
                return false
            }
            if finished { break }
            let percent = Int(copied * 100 / expectedSize)
            if percent != lastPercent {
                lastPercent = percent
                progress(percent)
            }
        }
        let digest = hash.finalize().map({ String(format: "%02x", $0) }).joined()
        guard copied == expectedSize, pin.file.sha256.map({ $0 == digest }) ?? true else {
            throw ImportError("The file failed SHA-256 verification. Choose a fresh copy of \(model.lastPathComponent).")
        }
        try output.synchronize()
        try output.close()
        try Task.checkCancellation()
        // Publish in one operation so readers always open a complete model.
        guard Darwin.rename(staging.path, model.path) == 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
    }

    private struct ImportError: LocalizedError {
        let errorDescription: String?
        init(_ message: String) { errorDescription = message }
    }
}
