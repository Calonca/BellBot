import SwiftUI

extension LocalApertusModel {
    var shortLabel: String { self == .eightB ? "8B" : "Mini" }
    var displayName: String { self == .eightB ? "Apertus v1.5 8B" : "Apertus Mini" }
}

struct LocalModelTestView: View {
    let model: LocalApertusModel
    let engine: ApertusEngine
    var receiptID: UUID? = nil
    @Environment(\.dismiss) private var dismiss
    @State private var reply = ""
    @State private var elapsed: TimeInterval?
    @State private var error: String?
    private let prompt = "In which Swiss city is Basel SBB station? Answer with the city name."

    var body: some View {
        NavigationStack {
            List {
                Section("On this iPad") { Text(model.displayName) }
                Section("Test prompt") { Text(prompt) }
                Section("Reply") {
                    if let error {
                        Text(error)
                    } else if let elapsed {
                        Text(reply).textSelection(.enabled)
                        Text(String(format: "Completed in %.1f seconds", elapsed)).foregroundStyle(.secondary)
                    } else {
                        ProgressView("Running local inference…")
                    }
                }
            }
            .navigationTitle("Model test")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Done") { dismiss() } }
        }
        .task {
            let start = ProcessInfo.processInfo.systemUptime
            do {
                let answer = try await engine.reply(to: prompt, localModel: model)
                try Task.checkCancellation()
                reply = answer
                elapsed = ProcessInfo.processInfo.systemUptime - start
                try writeReceipt("Reply: " + answer, since: start)
            } catch {
                if !Task.isCancelled {
                    self.error = error.localizedDescription
                    try? writeReceipt("Error: " + error.localizedDescription, since: start)
                }
            }
        }
    }

    private func writeReceipt(_ outcome: String, since start: TimeInterval) throws {
        guard let receiptID else { return }
        let url = URL.documentsDirectory.appendingPathComponent("model-test-" + receiptID.uuidString + ".txt")
        let seconds = ProcessInfo.processInfo.systemUptime - start
        let report = [model.displayName, prompt, outcome, String(format: "%.2f seconds", seconds)]
        try report.joined(separator: "\n").write(to: url, atomically: true, encoding: .utf8)
    }
}
