import Foundation
import OSLog
import SwiftUI

@MainActor
final class PassportAssessmentSession: ObservableObject {
    enum State {
        case idle
        case reading
        case assessed(DemoPassport, CheckInAssessment)
        case failed(String)
    }

    @Published private(set) var state: State = .idle
    @Published private(set) var metrics: CheckInInferenceMetrics?
    private var task: Task<Void, Never>?
    private var attempt: UUID?
    private var reservation: GuestReservation?
    private let log = Logger(subsystem: Bundle.main.bundleIdentifier ?? "BellBot", category: "PassportAssessment")

    func read(_ passport: DemoPassport, reservation: GuestReservation, engine: ApertusEngine) {
        reset()
        let id = UUID()
        attempt = id
        self.reservation = reservation
        state = .reading
        let trace = id.uuidString
        let osVersion = ProcessInfo.processInfo.operatingSystemVersionString
        log.notice("attempt=\(trace, privacy: .public) event=start model=Apertus-v1.5-8B-BellBot-tuned-IQ4_XS os=\(osVersion, privacy: .public)")
        task = Task {
            // Consume progress in order and drain it before publishing the decision.
            let (events, continuation) = AsyncStream.makeStream(of: CheckInInferenceMetrics.self)
            let monitor = Task {
                for await update in events {
                    guard attempt == id else { return }
                    updateMetrics(update, trace: trace)
                }
            }
            let result: Result<CheckInAssessment, Error>
            do {
                let booking = DemoCheckInBooking(guestName: reservation.guestName, documentEnding: reservation.documentEnding)
                let assessment = try await engine.assessCheckIn(passport: passport, booking: booking) { update in
                    continuation.yield(update)
                }
                result = .success(assessment)
            } catch {
                result = .failure(error)
            }
            continuation.finish()
            await monitor.value
            guard !Task.isCancelled, attempt == id else { return }
            task = nil
            switch result {
            case .success(let assessment):
                state = .assessed(passport, assessment)
                let decision = confirmableBinding(for: passport) == nil ? "review" : "eligible"
                log.notice("attempt=\(trace, privacy: .public) event=assessment_complete decision=\(decision, privacy: .public)")
            case .failure(let error):
                let reason: String
                let instruction: String
                switch error as? ApertusEngine.Failure {
                case .missingEightB:
                    reason = "missing_weights"
                    instruction = "Ask the operator to import the offline Apertus 8B model in Operator setup, then retry."
                case .wrongEightB:
                    reason = "wrong_weights"
                    instruction = "Ask the operator to replace the installed model with the Apertus v1.5 8B BellBot-tuned IQ4_XS file in Operator setup, then retry."
                default:
                    reason = "assessment_failed"
                    instruction = "The on-device check could not finish. Retry or ask the operator for help."
                }
                state = .failed(instruction)
                log.error("attempt=\(trace, privacy: .public) event=error reason=\(reason, privacy: .public)")
            }
        }
    }

    func confirmableBinding(for passport: DemoPassport) -> DemoGuestBinding? {
        guard case let .assessed(readPassport, assessment) = state,
              readPassport == passport, assessment.verdict == .consistent,
              assessment.issues.isEmpty, let reservation, reservation.matches(passport) else { return nil }
        return reservation.binding
    }

    func confirm(_ passport: DemoPassport) -> DemoGuestBinding? {
        guard let attempt, let binding = confirmableBinding(for: passport) else { return nil }
        log.notice("attempt=\(attempt.uuidString, privacy: .public) event=guest_confirmed")
        reset()
        return binding
    }

    func reset() {
        if let attempt, task != nil {
            log.notice("attempt=\(attempt.uuidString, privacy: .public) event=cancelled")
        }
        attempt = nil
        reservation = nil
        task?.cancel()
        task = nil
        metrics = nil
        state = .idle
    }

    private func updateMetrics(_ update: CheckInInferenceMetrics, trace: String) {
        let changedStage = metrics?.stage != update.stage
        metrics = update
        if changedStage {
            let stage = String(describing: update.stage)
            let elapsed = update.elapsedSeconds
            log.notice("attempt=\(trace, privacy: .public) event=stage stage=\(stage, privacy: .public) elapsed_s=\(elapsed, privacy: .public)")
        }
        if update.stage == .completed {
            // Only numerical engine measurements are allowed in this trace.
            let report = Self.summary(for: update)
            log.notice("attempt=\(trace, privacy: .public) event=metrics \(report, privacy: .public)")
        }
    }

    var diagnostics: String {
        var lines = ["Apertus v1.5 8B BellBot-tuned · IQ4_XS"]
        if let attempt { lines.append("Attempt " + attempt.uuidString) }
        lines.append(metrics.map(Self.summary(for:)) ?? "Awaiting engine measurements.")
        return lines.joined(separator: "\n")
    }

    private static func summary(for metrics: CheckInInferenceMetrics) -> String {
        let placement = metrics.gpuLayers.map { $0 > 0 ? "Metal · \($0) GPU layers" : "CPU · 0 GPU layers" }
            ?? "GPU placement unreported"
        let loading = metrics.reusedWeights ? "Model already loaded" : String(format: "Model load %.2f s", metrics.loadSeconds)
        var lines = [
            placement,
            loading,
            String(format: "Prompt %d/%d tokens read · prefill %.2f s", metrics.prefilledTokens, metrics.promptTokens, metrics.prefillSeconds),
            String(format: "Output %d tokens · generation %.2f s", metrics.outputTokens, metrics.generationSeconds),
            String(format: "Generation %.2f tokens/s · sampling %.3f s", metrics.tokensPerSecond, metrics.samplingSeconds),
            String(format: "Total %.2f s", metrics.elapsedSeconds)
        ]
        if let first = metrics.firstTokenSeconds {
            lines.append(String(format: "Time to first token %.2f s", first))
        }
        return lines.joined(separator: "\n")
    }
}
