import Foundation
import SwiftUI
import UIKit
import os

@main
struct ApertusDeviceTestApp: App {
    @StateObject private var test = DeviceTest()

    var body: some Scene {
        WindowGroup {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    Text("Apertus 8B on iPad").font(.title.bold())
                    Text(test.message).font(.body.monospaced()).textSelection(.enabled)
                }
                .padding(32)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .task { await test.start() }
        }
    }
}

private final class DeviceReceipt: Sendable {
    let runID = ProcessInfo.processInfo.environment["APERTUS_RUN_ID"] ?? UUID().uuidString
    let directory = URL.documentsDirectory
    let started = ProcessInfo.processInfo.systemUptime

    func entry(_ message: String) -> String {
        let elapsed = Int(ProcessInfo.processInfo.systemUptime - started)
        return "RUN_ID=\(runID)\n\(message)\nElapsed \(elapsed)s · Available app memory \(os_proc_available_memory() / 1_048_576) MiB"
    }

    func write(_ message: String, file: String) throws {
        try message.write(to: directory.appendingPathComponent(file), atomically: true, encoding: .utf8)
    }
}

@MainActor
private final class DeviceTest: ObservableObject {
    @Published var message = "Starting the on-device test…"
    private var didStart = false

    func start() async {
        guard !didStart else { return }
        didStart = true
        UIApplication.shared.isIdleTimerDisabled = true
        defer { UIApplication.shared.isIdleTimerDisabled = false }

        let receipt = DeviceReceipt()
        let progress: @Sendable (String) -> Void = { [weak self] stage in
            let entry = receipt.entry(stage)
            try? receipt.write(entry, file: "progress.txt")
            Task { @MainActor [weak self] in self?.message = entry }
        }
        let device = UIDevice.current
        let environment = "\(device.model) · \(device.systemName) \(device.systemVersion) · \(ProcessInfo.processInfo.physicalMemory / 1_048_576) MiB physical memory"
        let result: String
        do {
            try receipt.write(receipt.entry("Starting\n" + environment), file: "progress.txt")
            let url = try await DeviceModelWeights.prepare(status: progress)
            let output = try await Task.detached(priority: .userInitiated) {
                try OnDeviceAssessment.run(modelURL: url, status: progress)
            }.value
            result = receipt.entry("PASS\n" + environment + "\n" + output)
        } catch {
            result = receipt.entry("FAIL\n" + environment + "\n" + error.localizedDescription)
        }
        do {
            try receipt.write(result, file: "result.txt")
            message = result
        } catch {
            message = result + "\nUnable to save the receipt: " + error.localizedDescription
        }
    }
}
