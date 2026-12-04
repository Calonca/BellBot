import CryptoKit
import Foundation

enum DeviceModelWeights {
    private static let filename = "apertus-v1.5-8b-text-q4_k_m.gguf"
    private static let source = URL(string: "https://huggingface.co/Colby/apertus-v1.5-8b-text-Q4_K_M-GGUF/resolve/248ec68a63e219e3f061e4c946fc8a20d63b9975/" + filename)!
    private static let size: Int64 = 5_059_027_136
    private static let digest = "a037df8d87ff6caacee794ee85f55342f2152e0d359b7389033300c3bee5f299"
    private static let chunkSize: Int64 = 64 * 1024 * 1024
    private static let requestSize: Int64 = 4 * 1024 * 1024
    private static let parallelRanges = 4

    static func prepare(status: @escaping @Sendable (String) -> Void) async throws -> URL {
        let manager = FileManager.default
        var directory = try manager.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                        appropriateFor: nil, create: true)
            .appendingPathComponent("ApertusWeights", isDirectory: true)
        try manager.createDirectory(at: directory, withIntermediateDirectories: true)
        var resources = URLResourceValues()
        resources.isExcludedFromBackup = true
        try directory.setResourceValues(resources)

        let model = directory.appendingPathComponent(filename)
        let partial = model.appendingPathExtension("partial")
        if manager.fileExists(atPath: model.path) {
            if try verify(model, status: status) { return model }
            try manager.removeItem(at: model)
            status("Replacing a model file that failed verification.")
        }
        if !manager.fileExists(atPath: partial.path) || (try? length(partial)) ?? 0 > size {
            try Data().write(to: partial, options: .atomic)
        }
        try await download(to: partial, status: status)
        guard try verify(partial, status: status) else {
            try manager.removeItem(at: partial)
            throw Failure("The downloaded 8B model failed SHA-256 verification. Retry to download a fresh copy.")
        }
        try manager.moveItem(at: partial, to: model)
        return model
    }

    private static func length(_ file: URL) throws -> Int64 {
        let attributes = try FileManager.default.attributesOfItem(atPath: file.path)
        guard let number = attributes[.size] as? NSNumber else {
            throw Failure("Could not read the model file size.")
        }
        return number.int64Value
    }

    private static func download(to partial: URL, status: @escaping @Sendable (String) -> Void) async throws {
        let manager = FileManager.default
        var offset = try length(partial)
        guard offset < size else { return }
        let staging = partial.appendingPathExtension("ranges")
        try manager.createDirectory(at: staging, withIntermediateDirectories: true)
        // A terminated append can leave the model partway through a completed staged range.
        for chunk in try manager.contentsOfDirectory(at: staging, includingPropertiesForKeys: nil) {
            guard let start = Int64(chunk.lastPathComponent), start >= 0, start < offset,
                  start / chunkSize == offset / chunkSize else { continue }
            let end = start + (try length(chunk))
            guard end > offset, end <= min(size, (start / chunkSize + 1) * chunkSize) else { continue }
            try append(chunk, to: partial, offset: offset, from: offset - start)
            offset = end
            try manager.removeItem(at: chunk)
        }

        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 25
        // The resource deadline also expires when the server keeps trickling bytes.
        config.timeoutIntervalForResource = 25
        config.httpMaximumConnectionsPerHost = parallelRanges
        config.urlCache = nil
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }

        let progress = DownloadProgress(offset: offset, status: status)
        progress.report()
        let reporter = Task {
            while !Task.isCancelled {
                try await Task.sleep(for: .seconds(5))
                progress.report()
            }
        }
        defer { reporter.cancel() }

        try await withThrowingTaskGroup(of: Int64.self) { group in
            var next = offset
            var completed = Set<Int64>()
            while offset < size {
                try Task.checkCancellation()
                // Bound both active requests and out-of-order files waiting for an earlier range.
                while next < min(size, (offset / chunkSize + Int64(parallelRanges)) * chunkSize) {
                    let range = next..<min(size, (next / chunkSize + 1) * chunkSize)
                    let chunk = staging.appendingPathComponent(String(next))
                    group.addTask {
                        try await fetch(range, to: chunk, session: session, progress: progress)
                        return range.lowerBound
                    }
                    next = range.upperBound
                }
                guard let finished = try await group.next() else { throw Failure("Download ended early.") }
                completed.insert(finished)
                while completed.remove(offset) != nil {
                    let chunk = staging.appendingPathComponent(String(offset))
                    try append(chunk, to: partial, offset: offset)
                    try manager.removeItem(at: chunk)
                    let end = min(size, (offset / chunkSize + 1) * chunkSize)
                    progress.commit(offset..<end)
                    offset = end
                }
            }
        }
        try? manager.removeItem(at: staging)
    }

    private static func fetch(_ range: Range<Int64>, to chunk: URL, session: URLSession,
                              progress: DownloadProgress) async throws {
        let manager = FileManager.default
        let aligned = range.lowerBound / chunkSize * chunkSize
        let usbChunk = URL.cachesDirectory.appendingPathComponent("weights-\(aligned).chunk")
        if !manager.fileExists(atPath: chunk.path) {
            try Data().write(to: chunk, options: .withoutOverwriting)
        }
        var retries = 0
        while true {
            try Task.checkCancellation()
            let saved = try length(chunk)
            guard saved <= range.count else { throw Failure("Staged model range exceeds its expected length.") }
            progress.update(range.lowerBound, received: saved)
            let start = range.lowerBound + saved
            guard start < range.upperBound else { return }
            if (try? length(usbChunk)) == range.upperBound - aligned {
                try append(usbChunk, to: chunk, offset: saved, from: start - aligned)
                try? manager.removeItem(at: usbChunk)
                continue
            }
            let requestRange = start..<min(range.upperBound, start + requestSize)
            do {
                try await fetchRequest(requestRange, logicalStart: range.lowerBound, to: chunk,
                                       session: session, progress: progress)
                retries = 0
            } catch {
                try Task.checkCancellation()
                let retryable = (error as? Failure)?.retryable ?? (error is URLError)
                guard retryable else { throw error }
                // Validated bytes are already on disk, even if the request timed out.
                if try length(chunk) > saved {
                    retries = 0
                    continue
                }
                guard retries < 3 else { throw error }
                retries += 1
                progress.retry(start, attempt: retries, error: error)
                try await Task.sleep(for: .seconds(2 * retries))
            }
        }
    }

    private static func fetchRequest(_ range: Range<Int64>, logicalStart: Int64, to chunk: URL,
                                     session: URLSession, progress: DownloadProgress) async throws {
        let start = range.lowerBound
        let end = range.upperBound - 1
        // The resolver signs redirects for individual ranges. Keep their cache keys distinct.
        let url = source.appending(queryItems: [URLQueryItem(name: "start", value: String(start)),
                                                URLQueryItem(name: "end", value: String(end))])
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.setValue("bytes=\(start)-\(end)", forHTTPHeaderField: "Range")
        request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        let output = try FileHandle(forWritingTo: chunk)
        guard try output.seekToEnd() == UInt64(start - logicalStart) else {
            try output.close()
            throw Failure("The staged range changed while downloading.")
        }
        let (results, continuation) = AsyncStream<Result<Void, Error>>.makeStream()
        let task = session.dataTask(with: request)
        task.delegate = RangeReceiver(range: range, logicalStart: logicalStart, output: output,
                                      progress: progress, result: continuation)
        // Await the delegate's file close even if our caller cancels.
        let completion = Task {
            for await result in results { return try result.get() }
            throw CancellationError()
        }
        try await withTaskCancellationHandler {
            task.resume()
            try await completion.value
        } onCancel: { task.cancel() }
    }

    // URLSession delivers callbacks for this receiver on its serial delegate queue.
    private final class RangeReceiver: NSObject, URLSessionDataDelegate, @unchecked Sendable {
        let range: Range<Int64>
        let logicalStart: Int64
        let output: FileHandle
        let progress: DownloadProgress
        let result: AsyncStream<Result<Void, Error>>.Continuation
        var received: Int64 = 0
        var failure: Error?

        init(range: Range<Int64>, logicalStart: Int64, output: FileHandle, progress: DownloadProgress,
             result: AsyncStream<Result<Void, Error>>.Continuation) {
            self.range = range
            self.logicalStart = logicalStart
            self.output = output
            self.progress = progress
            self.result = result
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                        completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void) {
            let expected = "bytes \(range.lowerBound)-\(range.upperBound - 1)/\(size)"
            let http = response as? HTTPURLResponse
            let code = http?.statusCode ?? 0
            let encoding = http?.value(forHTTPHeaderField: "Content-Encoding")?.lowercased()
            guard code == 206, http?.value(forHTTPHeaderField: "Content-Range") == expected,
                  encoding == nil || encoding == "identity",
                  response.expectedContentLength < 0 || response.expectedContentLength == range.count else {
                failure = Failure("Unexpected response for \(expected) (HTTP \(code)).",
                                  retryable: code == 429 || (500...599).contains(code))
                completionHandler(.cancel)
                return
            }
            completionHandler(.allow)
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            guard failure == nil else { return }
            do {
                let total = received + Int64(data.count)
                guard total <= range.count else { throw Failure("The server exceeded the requested range.") }
                try output.write(contentsOf: data)
                received = total
                progress.update(logicalStart, received: range.lowerBound - logicalStart + received)
            } catch {
                failure = error
                dataTask.cancel()
            }
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            do {
                try output.close()
                if let error = failure ?? error { throw error }
                guard received == range.count else {
                    throw Failure("Incomplete response for bytes \(range.lowerBound)-\(range.upperBound - 1).", retryable: true)
                }
                result.yield(.success(()))
            } catch {
                result.yield(.failure(error))
            }
            result.finish()
        }
    }

    private static func append(_ chunk: URL, to partial: URL, offset: Int64, from sourceOffset: Int64 = 0) throws {
        let input = try FileHandle(forReadingFrom: chunk)
        defer { try? input.close() }
        try input.seek(toOffset: UInt64(sourceOffset))
        let output = try FileHandle(forWritingTo: partial)
        defer { try? output.close() }
        guard try output.seekToEnd() == UInt64(offset) else {
            throw Failure("The partial model changed while downloading.")
        }
        try readBlocks(input) { block in try output.write(contentsOf: block) }
        try output.synchronize()
    }

    private static func readBlocks(_ input: FileHandle, consume: (Data) throws -> Void) throws {
        while true {
            try Task.checkCancellation()
            let atEnd = try autoreleasepool {
                guard let data = try input.read(upToCount: 4 * 1024 * 1024), !data.isEmpty else { return true }
                try consume(data)
                return false
            }
            if atEnd { return }
        }
    }

    private static func verify(_ file: URL, status: @Sendable (String) -> Void) throws -> Bool {
        guard try length(file) == size else { return false }
        let input = try FileHandle(forReadingFrom: file)
        defer { try? input.close() }
        status("Verifying the 8B model SHA-256…")
        var hash = SHA256()
        var bytes: Int64 = 0
        var lastStatus = ContinuousClock.now
        try readBlocks(input) { block in
            hash.update(data: block)
            bytes += Int64(block.count)
            if lastStatus.duration(to: .now) >= .seconds(5) {
                status("Verifying the 8B model SHA-256 (\(bytes * 100 / size)%)…")
                lastStatus = .now
            }
        }
        return hash.finalize().map { String(format: "%02x", $0) }.joined() == digest
    }

    private final class DownloadProgress: @unchecked Sendable {
        private let lock = NSLock()
        private let status: @Sendable (String) -> Void
        private var offset: Int64
        private var received: [Int64: Int64] = [:]

        init(offset: Int64, status: @escaping @Sendable (String) -> Void) {
            self.offset = offset
            self.status = status
        }

        func update(_ start: Int64, received bytes: Int64) {
            lock.withLock { received[start] = bytes }
        }

        func commit(_ range: Range<Int64>) {
            lock.withLock {
                received.removeValue(forKey: range.lowerBound)
                offset = range.upperBound
            }
        }

        func report() {
            lock.withLock {
                let bytes = received.values.reduce(offset, +)
                status("Downloading the 8B model (\(bytes * 100 / size)%, \(bytes / 1_048_576) / \(size / 1_048_576) MiB).")
            }
        }

        func retry(_ start: Int64, attempt: Int, error: Error) {
            lock.withLock {
                status("Retrying range at \(start / 1_048_576) MiB (\(attempt)/3, \(error.localizedDescription)).")
            }
        }
    }

    private struct Failure: LocalizedError {
        let errorDescription: String?
        let retryable: Bool

        init(_ message: String, retryable: Bool = false) {
            self.errorDescription = message
            self.retryable = retryable
        }
    }
}
