import AVFoundation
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
    @State private var tunedInstalled = LocalEightBWeights.tunedIsInstalled
    /// Which 8B the Files importer writes: the base one or the BellBot-tuned one.
    @State private var importTarget = LocalApertusModel.eightB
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
                    Label(eightBInstalled ? "Installed on this iPad" : "Not installed · \(ByteCountFormatter.string(fromByteCount: DefaultModels.eightB.totalBytes, countStyle: .file))",
                          systemImage: eightBInstalled ? "checkmark.circle" : "internaldrive")
                    Text("Memory: \(MemoryDiagnostics.shortSummary())")
                        .font(.footnote).foregroundStyle(.secondary)
                    DefaultModelRow(model: DefaultModels.eightB)
                    if importTask != nil, importTarget == .eightB {
                        ProgressView(value: Double(importProgress), total: 100) {
                            Text("Importing and verifying · \(importProgress)%")
                        }
                        Button("Cancel import") { importTask?.cancel() }
                    } else {
                        Button(eightBInstalled ? "Replace GGUF from Files" : "Import GGUF from Files") {
                            importTarget = .eightB
                            showingImporter = true
                        }
                        .disabled(importTask != nil)
                    }
                    if let importError, importTarget == .eightB { Text(importError) }
                } header: {
                    Text("Offline Apertus 8B")
                } footer: {
                    Text("BellBot downloads this model on its own while the hotel sets up and the first guest registers. " + LocalApertusModel.eightBModelURL.lastPathComponent + " can also come from Files.")
                }
                .disabled(authentication != nil)
                Section {
                    Label(tunedInstalled ? "Installed on this iPad" : "Not installed · \(ByteCountFormatter.string(fromByteCount: DefaultModels.tunedEightB.totalBytes, countStyle: .file))",
                          systemImage: tunedInstalled ? "checkmark.circle" : "internaldrive")
                    if importTask != nil, importTarget == .tunedEightB {
                        ProgressView(value: Double(importProgress), total: 100) {
                            Text("Importing and verifying · \(importProgress)%")
                        }
                        Button("Cancel import") { importTask?.cancel() }
                    } else {
                        Button(tunedInstalled ? "Replace tuned GGUF from Files" : "Import tuned GGUF from Files") {
                            importTarget = .tunedEightB
                            showingImporter = true
                        }
                        .disabled(importTask != nil)
                    }
                    if let importError, importTarget == .tunedEightB { Text(importError) }
                } header: {
                    Text(DefaultModels.tunedEightB.title)
                } footer: {
                    Text("Apertus v1.5 8B fine-tuned for BellBot. Import " + LocalApertusModel.tunedEightBModelURL.lastPathComponent + " from Files (for example a USB drive); it is checked against its SHA-256. Then choose it in the model picker.")
                }
                .disabled(authentication != nil)
                SpeechModelsSection()
                Section("Model tests") {
                    Button("Choose a model to test") { showingModelTest = true }
                        .disabled(importTask != nil || authentication != nil)
                }
                VoiceNoiseProbe()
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
                tunedInstalled = LocalEightBWeights.tunedIsInstalled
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
            let tuned = importTarget == .tunedEightB
            if !tuned { downloads.cancel(DefaultModels.eightB) }
            importProgress = 0
            importTask = Task { @MainActor in
                defer {
                    eightBInstalled = LocalEightBWeights.isInstalled
                    tunedInstalled = LocalEightBWeights.tunedIsInstalled
                    importTask = nil
                }
                do {
                    try await (tuned ? LocalEightBWeights.tuned : LocalEightBWeights.shared).install(from: url) { percent in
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

/// The room’s own noise, read by the same on-device model the guest microphone uses.
///
/// Host experiments showed the earlier Whisper tiny.en turning ordinary room noise into the single word
/// “You”. Parakeet replaced it and is unmeasured on room noise; the guest flow refuses a turn nobody
/// spoke into, and this is the operator’s way to judge the transcription itself on the iPad. It records three seconds with the operator silent and prints the words that come back.
private struct VoiceNoiseProbe: View {
    @State private var running = false
    @State private var outcome: String?
    @State private var error: String?
    @State private var task: Task<Void, Never>?

    var body: some View {
        Section {
            Button(running ? "Recording 3 s — stay silent" : "Run noise probe") { run() }
                .disabled(running)
                .accessibilityIdentifier("runNoiseProbe")
            if let outcome {
                Text(outcome)
                    .accessibilityIdentifier("noiseProbeOutcome")
                    .privacySensitive()
            }
            if let error {
                Text(error)
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("noiseProbeError")
            }
        } header: {
            Text("Noise probe")
        } footer: {
            Text("Records three seconds with nobody talking and shows what the guest microphone’s speech model returns. A single word here is the room being heard as speech. Nothing leaves the iPad.")
        }
        .onDisappear {
            task?.cancel()
            task = nil
        }
    }

    private func run() {
        guard task == nil else { return }
        error = nil
        outcome = nil
        running = true
        task = Task { @MainActor in
            defer {
                running = false
                task = nil
            }
            let session = AVAudioSession.sharedInstance()
            let url = FileManager.default.temporaryDirectory
                .appendingPathComponent("noise-probe-" + UUID().uuidString + ".wav")
            defer { try? FileManager.default.removeItem(at: url) }
            do {
                try session.setCategory(.record, mode: .measurement)
                try session.setActive(true)
                // The guest path’s own container: 16 kHz mono 16-bit PCM, the same input `OfflineSpeech` reads.
                let recorder = try AVAudioRecorder(url: url, settings: [
                    AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 16_000,
                    AVNumberOfChannelsKey: 1, AVLinearPCMBitDepthKey: 16,
                    AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false
                ])
                guard recorder.record(forDuration: 3) else { throw VoiceError.recording }
                try await Task.sleep(for: .milliseconds(3_200))
                recorder.stop()
                try? session.setActive(false, options: .notifyOthersOnDeactivation)
                let text = try await OfflineSpeech.transcribe(url)
                outcome = "“" + text + "” — " + verdict(for: text)
            } catch is CancellationError {
                try? session.setActive(false, options: .notifyOthersOnDeactivation)
            } catch {
                try? session.setActive(false, options: .notifyOthersOnDeactivation)
                self.error = error.localizedDescription
            }
        }
    }

    private func verdict(for text: String) -> String {
        let words = text.split { !$0.isLetter && !$0.isNumber }
        if words.isEmpty { return "no words: the guard held." }
        if words.count == 1 {
            return "one word from silence. This is the reported bug: the 0.85 no-speech guard did not fire."
        }
        return String(words.count) + " words from silence. The turn must not be sent anywhere."
    }
}
