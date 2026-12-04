import XCTest
@testable import ProbeCore

/// Runs with `swift test` on macOS. On an iPad, select this scheme in Xcode and run the tests
/// on the device: that is the run that actually proves JavaScriptCore without JIT.
final class ProbeTests: XCTestCase {
    func testLocalModelAnswersATurn() async throws {
        let server = try LocalModelServer { _ in ["Sunny", " and", " 22", "°C"] }
        try await server.start()
        defer { server.stop() }

        let probe = try await Probe.open(databaseURL: Self.databaseURL(), port: server.port)
        let settled = try await probe.send("What is the weather?")

        let reply = try await probe.lastReply()
        XCTAssertEqual(reply, "Sunny and 22°C", "the loopback provider must reach the harness")
        XCTAssertEqual(server.requestCount, 1)
        _ = settled
    }

    func testRepeatedRequestIDRunsTheTurnOnce() async throws {
        let server = try LocalModelServer { _ in ["once"] }
        try await server.start()
        defer { server.stop() }

        let probe = try await Probe.open(databaseURL: Self.databaseURL(), port: server.port)
        try await probe.send("book a car", requestId: "retry-me")
        try await probe.send("book a car", requestId: "retry-me")

        XCTAssertEqual(server.requestCount, 1, "a retried requestId must not reach the model twice")
    }

    func testReopenResumesWithoutReplayingWork() async throws {
        let server = try LocalModelServer { _ in ["kept"] }
        try await server.start()
        defer { server.stop() }

        let url = Self.databaseURL()
        let first = try await Probe.open(databaseURL: url, port: server.port)
        try await first.send("hello")
        let before = try await first.lastReply()
        try await first.harness.close()

        let second = try await Probe.open(databaseURL: url, port: server.port)
        let after = try await second.lastReply()

        XCTAssertEqual(before, "kept")
        XCTAssertEqual(after, before, "reopening must replay the committed transcript, not lose it")
        XCTAssertEqual(server.requestCount, 1, "a settled turn must not run again after a reopen")
    }

    private static func databaseURL() -> URL {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("probe-\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        return directory.appendingPathComponent("agent.sqlite")
    }
}
