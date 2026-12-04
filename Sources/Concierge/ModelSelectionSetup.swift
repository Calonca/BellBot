import LocalAuthentication
import SwiftUI
import UniformTypeIdentifiers

struct ModelSelectionSetup: View {
    let engine: ApertusEngine
    let close: () -> Void
    @ObservedObject private var webUI = HybridUISetting.shared
    @State private var key = ""
    @State private var configured: Bool?
    @State private var status: String?
    @State private var confirmation = false
    @State private var authentication: LAContext?
    @State private var speechAddress = ""
    @State private var speechToken = ""
    @State private var speechHost: String?
    @State private var eightBInstalled = LocalEightBWeights.isInstalled
    @ObservedObject private var downloads = DefaultModelDownloads.shared
    @State private var showingImporter = false
    @State private var showingModelTest = false
    @State private var importProgress = 0
    @State private var importError: String?
    @State private var importTask: Task<Void, Never>?

    var body: some View {
        NavigationStack {
            Form {
                if HybridBundle.index != nil {
                    Section("Guest interface") {
                        Toggle("Use web UI", isOn: Binding(get: { webUI.enabled }, set: webUI.set))
                            .accessibilityIdentifier("useWebUI")
                    }
                    .disabled(authentication != nil || importTask != nil)
                }
                SignedIssuerSetupSection()
                Section {
                    Label(eightBInstalled ? "Installed on this iPad" : "Not installed · 5.06 GB",
                          systemImage: eightBInstalled ? "checkmark.circle" : "internaldrive")
                    DefaultModelRow(model: DefaultModels.eightB)
                    if importTask != nil {
                        ProgressView(value: Double(importProgress), total: 100) {
                            Text("Importing and verifying · \(importProgress)%")
                        }
                        Button("Cancel import") { importTask?.cancel() }
                    } else {
                        Button(eightBInstalled ? "Replace GGUF from Files" : "Import GGUF from Files") {
                            showingImporter = true
                        }
                    }
                    if let importError { Text(importError) }
                } header: {
                    Text("Offline Apertus 8B")
                } footer: {
                    Text("BellBot downloads this model on its own while the hotel sets up and the first guest registers. " + LocalApertusModel.eightBModelURL.lastPathComponent + " can also come from Files.")
                }
                .disabled(authentication != nil)
                Section("Model tests") {
                    Button("Choose a model to test") { showingModelTest = true }
                        .disabled(importTask != nil || authentication != nil)
                }
                Section("Keera API key") {
                    if let configured {
                        Label(configured ? "Key saved on this iPad" : "No key configured",
                              systemImage: configured ? "key.fill" : "key")
                    }
                    SecureField("Enter a new API key", text: $key)
                        .autocorrectionDisabled().textInputAutocapitalization(.never)
                        .privacySensitive()
                    Button(configured == true ? "Replace key" : "Save key") { update(removing: false) }
                        .disabled(key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    if configured == true {
                        Button("Remove key", role: .destructive) { confirmation = true }
                    }
                }
                .disabled(authentication != nil)
                Section("Hotel speech service") {
                    if let speechHost { Label("Saved service · \(speechHost)", systemImage: "waveform") }
                    TextField("HTTPS service address", text: $speechAddress)
                        .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                    SecureField("Speech service access key", text: $speechToken)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().privacySensitive()
                    Button("Save speech service", action: saveSpeech)
                        .disabled(speechAddress.isEmpty || speechToken.isEmpty)
                }
                .disabled(authentication != nil)
                if let status { Text(status) }
            }
            .navigationTitle("Operator setup")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Done", action: close) }
            }
            .onChange(of: downloads.states) { _, _ in eightBInstalled = LocalEightBWeights.isInstalled }
            .onAppear {
                downloads.start()
                eightBInstalled = LocalEightBWeights.isInstalled
                do { configured = try KeeraKeyStore.isConfigured() }
                catch { status = error.localizedDescription }
                if let service = try? HotelSpeechService.configured() {
                    speechHost = service.baseURL.host
                    speechAddress = service.baseURL.absoluteString
                }
            }
            .confirmationDialog("Remove the saved Keera key?", isPresented: $confirmation) {
                Button("Remove key", role: .destructive) { update(removing: true) }
            }
            .fileImporter(isPresented: $showingImporter, allowedContentTypes: [.data],
                          onCompletion: importModel)
            .sheet(isPresented: $showingModelTest) {
                LocalModelTestView(selection: .localDefault, engine: engine)
            }
            .onDisappear {
                importTask?.cancel()
                authentication?.invalidate()
                authentication = nil
                key = ""
                speechToken = ""
            }
        }
    }

    private func importModel(_ selection: Result<URL, Error>) {
        guard importTask == nil else { return }
        importError = nil
        switch selection {
        case .failure(let error):
            if (error as NSError).domain != NSCocoaErrorDomain || (error as NSError).code != NSUserCancelledError {
                importError = error.localizedDescription
            }
        case .success(let url):
            // One writer at a time: the automatic download pauses while Files supplies the model.
            downloads.cancel(DefaultModels.eightB)
            importProgress = 0
            importTask = Task { @MainActor in
                defer {
                    eightBInstalled = LocalEightBWeights.isInstalled
                    importTask = nil
                }
                do {
                    try await LocalEightBWeights.shared.install(from: url) { percent in
                        Task { @MainActor in importProgress = percent }
                    }
                } catch is CancellationError {
                    importError = "Import cancelled."
                } catch {
                    importError = error.localizedDescription
                }
            }
        }
    }

    private func saveSpeech() {
        guard authentication == nil,
              let url = URL(string: speechAddress.trimmingCharacters(in: .whitespacesAndNewlines)) else { return }
        let service = HotelSpeechService(baseURL: url, token: speechToken.trimmingCharacters(in: .whitespacesAndNewlines))
        let context = LAContext()
        authentication = context
        Task { @MainActor in
            defer { if authentication === context { authentication = nil } }
            let allowed = (try? await context.evaluatePolicy(.deviceOwnerAuthentication,
                localizedReason: "Authorize the service that processes the hotel’s guest audio.")) == true
            guard authentication === context else { return }
            guard allowed else { status = "Device owner verification is required to change the speech service."; return }
            do {
                try service.save()
                speechHost = url.host
                speechToken = ""
                status = "Speech service saved."
            } catch { status = error.localizedDescription }
        }
    }

    private func update(removing: Bool) {
        guard authentication == nil else { return }
        let context = LAContext()
        authentication = context
        status = nil
        Task { @MainActor in
            defer { if authentication === context { authentication = nil } }
            let authorized = (try? await context.evaluatePolicy(.deviceOwnerAuthentication,
                localizedReason: "Authorize changing the Keera API key on this iPad.")) == true
            guard authentication === context else { return }
            guard authorized else { status = "Device owner verification is required to change the key."; return }
            do {
                if removing { try KeeraKeyStore.remove() }
                else { try KeeraKeyStore.save(key.trimmingCharacters(in: .whitespacesAndNewlines)) }
                configured = !removing
                key = ""
                status = removing ? "Key removed." : "Key saved."
            } catch { status = error.localizedDescription }
        }
    }
}
