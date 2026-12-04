import Foundation

@main
struct LocalModelChecks {
    static func main() async {
        do {
            let engine = ApertusEngine(modelURL: URL(fileURLWithPath: CommandLine.arguments[1]))
            print("PASS  " + (try await ApertusFlowCheck.run(engine: engine)))

            // A pre-cancelled request must stop before touching a missing model.
            let missingEngine = ApertusEngine(modelURL: nil)
            let cancelled = Task {
                withUnsafeCurrentTask { $0?.cancel() }
                return try await missingEngine.classify("Book a car")
            }
            do {
                _ = try await cancelled.value
                print("FAIL  A cancelled inference returned a result")
                exit(1)
            } catch is CancellationError {
                print("PASS  Cancelled inference")
            }
        } catch {
            print("FAIL  " + error.localizedDescription)
            exit(1)
        }
    }
}
