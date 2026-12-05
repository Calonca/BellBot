import Foundation

/// USB acceptance check. Uses synthetic audio and a temporary reservation, even at the locked gate.
@MainActor
enum OfflineDemoCheck {
    static let id = ProcessInfo.processInfo.environment["BELLBOT_OFFLINE_CHECK"].flatMap(UUID.init(uuidString:))
    private static var run: Task<String, Never>?

    static func runIfRequested(engine: ApertusEngine) async -> String? {
        guard let id else { return nil }
        if let run { return await run.value }
        let task = Task { @MainActor in
            var steps: [String] = []
            let report: String
            do {
                guard ProcessInfo.processInfo.environment["BELLBOT_FORCE_OFFLINE"] == "1" else {
                    throw CheckFailure("Cloud connections must be disabled for this test.")
                }
                // Parakeet is downloaded after launch, and this check runs offline: before it has arrived the
                // speech step is reported as skipped rather than failed.
                if ParakeetSpeech.isInstalled {
                    await ParakeetSpeech.shared.warm()
                    let speech = try await WayfinderVoice().checkService()
                    steps.append("Local synthesis and Parakeet transcription: " + speech)
                } else {
                    steps.append("Parakeet transcription skipped: speech recognition has not downloaded yet.")
                }
                let router = WayfinderRouter()
                let answer = try await router.route("How do you say thank you in German?", model: nil, engine: engine)
                guard case .reply(let reply) = answer, reply.localizedCaseInsensitiveContains("danke") else {
                    throw CheckFailure("The bundled chat model did not return the expected German greeting.")
                }
                steps.append("Apertus Mini: " + reply)
                let requests: [(String, WayfinderAction)] = [
                    ("Show me a map of Basel SBB", .map("Basel SBB")),
                    ("Find nearby cafés", .nearby("cafés")),
                    ("Directions to Basel SBB", .navigate("Basel SBB")),
                    ("Book a car to EuroAirport Basel", .ride("EuroAirport Basel"))
                ]
                for (message, expected) in requests {
                    guard try await router.route(message, model: nil, engine: engine) == expected else {
                        throw CheckFailure("Unexpected action for the synthetic request “\(message)”.")
                    }
                }
                // The durable harness end to end on the device: JavaScriptCore without JIT, SQLite, the loopback
                // model server and the grammar-constrained engine. A request with no explicit pattern reaches it.
                let started = Date()
                guard let chosen = try await ConciergeHarnessRoute.shared.route(
                    "I would like to walk over to the Marktplatz", reference: "OFFLINE-CHECK", engine: engine, localModel: .mini) else {
                    throw CheckFailure("The pi-durable harness turn did not produce a concierge proposal.")
                }
                steps.append("pi-durable harness: \(chosen.kind) “\(chosen.value)” in \(Int(Date().timeIntervalSince(started) * 1000)) ms")
                try BaselWalkingGuide.checkOfflineRoute()
                steps.append("Basel SBB map and walk from \(BaselWalkingGuide.originName), nearby cafés and EuroAirport Basel ride proposal passed.")
                steps.append(try await ApertusFlowCheck.run(engine: engine))
                report = (["PASS · Offline iPad demo"] + steps).joined(separator: "\n")
            } catch {
                report = (["FAIL · " + error.localizedDescription] + steps).joined(separator: "\n")
            }
            do {
                let documents = try FileManager.default.url(for: .documentDirectory, in: .userDomainMask,
                                                             appropriateFor: nil, create: true)
                let url = documents.appendingPathComponent("offline-\(id.uuidString).txt")
                try Data(report.utf8).write(to: url, options: .atomic)
            } catch {
                return "FAIL · Could not save the offline test receipt."
            }
            return report
        }
        run = task
        return await task.value
    }

    private struct CheckFailure: LocalizedError {
        let errorDescription: String?
        init(_ message: String) { errorDescription = message }
    }
}
