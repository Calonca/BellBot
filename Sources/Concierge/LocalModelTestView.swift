import SwiftUI

extension EnvironmentValues {
    @Entry var localGuestServicesOnly = false
}

extension LocalApertusModel {
    var shortLabel: String {
        switch self {
        case .mini: return "Mini"
        case .eightB: return DefaultModels.eightB.short
        case .tunedEightB: return DefaultModels.tunedEightB.short
        }
    }
    var displayName: String {
        switch self {
        case .mini: return "Apertus Mini"
        case .eightB: return "Apertus v1.5 8B"
        case .tunedEightB: return DefaultModels.tunedEightB.title
        }
    }
    var installed: Bool {
        switch self {
        case .mini: return Bundle.main.url(forResource: "ApertusMini", withExtension: "gguf") != nil
        case .eightB: return LocalEightBWeights.isInstalled
        case .tunedEightB: return LocalEightBWeights.tunedIsInstalled
        }
    }
    /// The picker row, on the iPad and in the web UI (BRIDGE.md `pickerLabel`).
    var pickerLabel: String {
        switch self {
        case .mini: return installed ? "Apertus Mini 1.5B · On this iPad" : "Apertus Mini · Missing from app"
        case .eightB: return installed ? "Apertus v1.5 8B · On this iPad" : "Apertus v1.5 8B · Downloading for this iPad"
        case .tunedEightB: return displayName + (installed ? " · On this iPad" : " · Import from Files")
        }
    }
    /// What the pickers offer. The bundled Mini stays the engine's fallback but is not a choice.
    static let pickable: [LocalApertusModel] = [.eightB, .tunedEightB]
}

enum BellBotModel: Hashable {
    case local(LocalApertusModel)
    case cloud(KeeraModel)

    /// Declared once, in `DefaultModels`: which model the app runs when nobody chose one.
    static var localDefault: Self { DefaultModels.selection }
    static var forcedOffline: Bool { ProcessInfo.processInfo.environment["BELLBOT_FORCE_OFFLINE"] == "1" }
    var local: LocalApertusModel? {
        guard case .local(let model) = self else { return nil }
        return model
    }
    var cloud: KeeraModel? {
        guard case .cloud(let model) = self else { return nil }
        return model
    }
    var available: Bool { local?.installed ?? !Self.forcedOffline }
}

@Observable @MainActor
final class BellBotCatalog {
    static let shared = BellBotCatalog()
    private(set) var models = Array(KeeraModel.allCases)
    private(set) var refreshing = false
    private(set) var error: String?

    func refresh() async {
        guard !BellBotModel.forcedOffline, !refreshing else { return }
        refreshing = true
        defer { refreshing = false }
        do {
            models = try await KeeraClient().availableModels(apiKey: KeeraKeyStore.read())
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }
}

struct BellBotModelPicker: View {
    @Binding var selection: BellBotModel
    private let catalog = BellBotCatalog.shared
    @Environment(\.localGuestServicesOnly) private var localOnly

    var body: some View {
        Picker("Model", selection: $selection) {
            ForEach(LocalApertusModel.pickable, id: \.self) { local in
                Text(local.pickerLabel).tag(BellBotModel.local(local)).disabled(!local.installed)
            }
            if !localOnly {
                ForEach(catalog.models) { model in
                    Text(model.label + (BellBotModel.forcedOffline ? " · Cloud offline" : " · Keera cloud"))
                        .tag(BellBotModel.cloud(model)).disabled(BellBotModel.forcedOffline)
                }
            }
        }
        .onChange(of: catalog.models) { _, models in
            if let model = selection.cloud, !models.contains(model) { selection = .localDefault }
        }
    }
}

struct LocalModelTestView: View {
    @State private var selection: BellBotModel
    let engine: ApertusEngine
    let receiptID: UUID?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.localGuestServicesOnly) private var localOnly
    @State private var reply = ""
    @State private var elapsed: TimeInterval?
    @State private var error: String?
    @State private var requestID: UUID?
    @State private var hasStartedReceipt = false
    private let catalog = BellBotCatalog.shared

    init(selection: BellBotModel, engine: ApertusEngine, receiptID: UUID? = nil) {
        _selection = State(initialValue: receiptID == nil ? selection : .local(.eightB))
        self.engine = engine
        self.receiptID = receiptID
    }

    var body: some View {
        NavigationStack {
            List {
                Section("Model") {
                    if receiptID != nil {
                        Text(LocalApertusModel.eightB.displayName)
                    } else {
                        BellBotModelPicker(selection: $selection)
                        Text("Memory: \(MemoryDiagnostics.shortSummary())")
                            .font(.footnote).foregroundStyle(.secondary)
                        if !localOnly {
                            Button(catalog.refreshing ? "Refreshing Keera models…" : "Refresh Keera models") {
                                Task { await catalog.refresh() }
                            }
                            .disabled(catalog.refreshing || BellBotModel.forcedOffline)
                            if let error = catalog.error { Text(error).foregroundStyle(.secondary) }
                        }
                    }
                }
                .disabled(requestID != nil)
                Section("Test prompt") {
                    Text(KeeraClient.testPrompt)
                    if receiptID == nil {
                        Button(selection.cloud == nil ? "Run test on this iPad" : "Send test prompt to Keera") {
                            clearResult()
                            requestID = UUID()
                        }
                        .disabled(requestID != nil || !selection.available || catalog.refreshing)
                    }
                }
                if requestID != nil || error != nil || elapsed != nil {
                    Section("Reply") {
                        if let error { Text(error) }
                        else if let elapsed {
                            Text(reply).textSelection(.enabled)
                            Text(String(format: "Completed in %.1f seconds", elapsed)).foregroundStyle(.secondary)
                        } else {
                            ProgressView(selection.cloud == nil ? "Running local inference…" : "Waiting for Keera…")
                        }
                    }
                }
            }
            .navigationTitle("Model test")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Done") { dismiss() } }
        }
        .onChange(of: selection) { _, _ in clearResult() }
        .onAppear {
            if let receiptID, !hasStartedReceipt {
                hasStartedReceipt = true
                requestID = receiptID
            }
        }
        .task(id: requestID) { [requestID] in
            guard requestID != nil else { return }
            await run()
        }
    }

    private func clearResult() {
        reply = ""
        elapsed = nil
        error = nil
    }

    private func run() async {
        let start = ProcessInfo.processInfo.systemUptime
        defer { requestID = nil }
        do {
            let answer: String
            switch selection {
            case .local(let model):
                answer = try await engine.reply(to: KeeraClient.testPrompt, localModel: model)
            case .cloud(let model):
                guard receiptID == nil, !localOnly, !BellBotModel.forcedOffline else { return }
                answer = try await KeeraClient().testReply(model: model, apiKey: KeeraKeyStore.read())
            }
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

    private func writeReceipt(_ outcome: String, since start: TimeInterval) throws {
        guard let receiptID else { return }
        let url = URL.documentsDirectory.appendingPathComponent("model-test-" + receiptID.uuidString + ".txt")
        let seconds = ProcessInfo.processInfo.systemUptime - start
        let report = [LocalApertusModel.eightB.displayName, KeeraClient.testPrompt, outcome, String(format: "%.2f seconds", seconds)]
        try report.joined(separator: "\n").write(to: url, atomically: true, encoding: .utf8)
    }
}
