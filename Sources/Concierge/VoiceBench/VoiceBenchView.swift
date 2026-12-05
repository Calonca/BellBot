import SwiftUI
import UIKit

/// Developer screen: download open text-to-speech models, run them on this iPad and compare speed and memory.
struct VoiceBenchView: View {
    @ObservedObject private var downloader = ModelDownloader.shared
    @StateObject private var player = VoiceBenchPlayer()
    @State private var worker = VoiceBenchWorker()
    @State private var selectedID = VoiceModelCatalog.guestDefault.id
    @State private var compute = VoiceCompute.cpu
    @State private var language = VoiceLanguage.en
    @State private var voiceKey = ""
    @State private var text = VoicePresets.phrases(for: .en)[0]
    @State private var loadedID: VoiceModelID?
    @State private var loadedCompute: VoiceCompute?
    @State private var loadReport: LoadReport?
    @State private var footprintAfterUnload: UInt64?
    @State private var busy: String?
    @State private var job: Task<Void, Never>?
    @State private var error: String?
    @State private var runs: [VoiceBenchRun] = []
    @State private var footprintNow = MemoryProbe.footprint()

    private var spec: VoiceModelSpec { VoiceModelCatalog.spec(selectedID) }
    private var voices: [VoiceOption] { spec.voices.filter { $0.languages.contains(language) } }
    private var voice: VoiceOption? { voices.first { $0.key == voiceKey } ?? voices.first }
    private var isLoaded: Bool { selectedID == .system || loadedID == selectedID }

    var body: some View {
        Form {
            modelSection
            if let error {
                Section { Text(error).foregroundStyle(.red).accessibilityIdentifier("voiceBenchError") }
            }
            if spec.isAvailable {
                if selectedID != .system {
                    filesSection
                    engineSection
                }
                textSection
            }
            if let run = runs.first { resultSection(run) }
            if !runs.isEmpty { historySection }
        }
        .navigationTitle("Voice models")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear {
            VoiceModelCatalog.all.filter { !$0.files.isEmpty }.forEach(downloader.refresh)
            footprintNow = MemoryProbe.footprint()
        }
        .onChange(of: selectedID) { _, _ in
            error = nil
            if !spec.files.isEmpty { downloader.refresh(spec) }
        }
        .onDisappear {
            job?.cancel()
            player.stop()
            let worker = worker
            Task { await worker.unload() }
        }
    }

    // MARK: Sections

    private var modelSection: some View {
        Section {
            Picker("Model", selection: $selectedID) {
                ForEach(VoiceModelCatalog.choices) { Text($0.name).tag($0.id) }
            }
            .disabled(busy != nil)
            Text(spec.summary).font(.footnote).foregroundStyle(.secondary)
            if let reason = spec.unavailableReason {
                Label("Not available on-device yet", systemImage: "exclamationmark.triangle")
                Text(reason).font(.footnote)
            }
        } header: {
            Text("Model")
        } footer: {
            Text("App memory now: \(MemoryProbe.format(footprintNow)) · system allows \(MemoryProbe.format(MemoryProbe.available())) more")
        }
    }

    private var filesSection: some View {
        Section("Files") {
            switch downloader.state(of: spec) {
            case .missing(let bytes):
                Label("Not downloaded · \(ModelDownloader.format(bytes)) to download", systemImage: "icloud.and.arrow.down")
                Button("Download \(ModelDownloader.format(bytes))") { downloader.download(spec) }
            case .downloading(let done, let total, let file):
                ProgressView(value: Double(done), total: Double(max(total, 1))) {
                    Text("\(ModelDownloader.format(done)) of \(ModelDownloader.format(total)) · \(file)")
                }
                Button("Pause") { downloader.cancel(spec.id) }
            case .verifying(let file):
                ProgressView("Checking \(file)…")
                Button("Pause") { downloader.cancel(spec.id) }
            case .ready(let bytes):
                Label("Downloaded · \(ModelDownloader.format(bytes))", systemImage: "checkmark.circle")
            case .failed(let message):
                Text(message)
                Button("Download") { downloader.download(spec) }
            }
            if case .ready = downloader.state(of: spec) {
                Button("Delete files", role: .destructive) {
                    unloadIfNeeded()
                    downloader.delete(spec)
                }
                .disabled(busy != nil)
            } else if case .failed = downloader.state(of: spec), VoiceBenchStorage.bytesOnDisk(for: spec.id) > 0 {
                Button("Delete partial files", role: .destructive) { downloader.delete(spec) }
            }
        }
    }

    private var engineSection: some View {
        Section {
            Picker("Run on", selection: $compute) {
                ForEach([VoiceCompute.cpu, .coreML]) { Text($0.rawValue).tag($0) }
            }
            .pickerStyle(.segmented)
            .disabled(busy != nil)
            if isLoaded, let loadedCompute {
                Label("Loaded on \(loadedCompute.rawValue)", systemImage: "memorychip")
                if let loadReport { loadStats(loadReport) }
                Button("Unload") { unloadIfNeeded() }.disabled(busy != nil)
            } else {
                Button("Load") { load() }
                    .disabled(busy != nil || !isReady)
            }
            if let footprintAfterUnload, !isLoaded {
                Text("After unload: \(MemoryProbe.format(footprintAfterUnload))").foregroundStyle(.secondary)
            }
            if let busy {
                HStack {
                    ProgressView()
                    Text(busy)
                    Spacer()
                    Button("Cancel") { job?.cancel() }
                }
            }
        } header: {
            Text("Engine")
        } footer: {
            Text(spec.computeNote)
        }
    }

    private var textSection: some View {
        Section("Text") {
            Picker("Language", selection: $language) {
                ForEach(VoiceLanguage.allCases) { language in
                    Text(language.label).tag(language)
                }
            }
            .pickerStyle(.segmented)
            .onChange(of: language) { _, new in
                text = VoicePresets.phrases(for: new)[0]
                voiceKey = voices.first?.key ?? ""
            }
            if voices.isEmpty {
                Text("\(spec.name) has no \(language.label) voice.").foregroundStyle(.secondary)
            } else if selectedID == .system {
                LabeledContent("Voice", value: "iPad default")
            } else {
                Picker("Voice", selection: Binding(get: { voice?.key ?? "" }, set: { voiceKey = $0 })) {
                    ForEach(voices) { Text($0.name).tag($0.key) }
                }
            }
            Menu("Preset phrases") {
                ForEach(VoicePresets.phrases(for: language), id: \.self) { phrase in
                    Button(phrase) { text = phrase }
                }
            }
            TextEditor(text: $text)
                .frame(minHeight: 88)
                .autocorrectionDisabled()
            if selectedID == .system, let busy { ProgressView(busy) }
            HStack {
                Button {
                    synthesize()
                } label: {
                    Label("Play", systemImage: "play.fill").frame(maxWidth: .infinity, minHeight: 44)
                }
                .buttonStyle(.borderedProminent)
                .accessibilityIdentifier("voiceBenchPlay")
                .disabled(busy != nil || !isLoaded || voice == nil
                          || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                Button {
                    job?.cancel()
                    player.stop()
                } label: {
                    Label("Stop", systemImage: "stop.fill").frame(maxWidth: .infinity, minHeight: 44)
                }
                .buttonStyle(.bordered)
                .disabled(!player.isPlaying && busy == nil)
            }
        }
    }

    private func resultSection(_ run: VoiceBenchRun) -> some View {
        Section {
            Grid(alignment: .leading, horizontalSpacing: 24, verticalSpacing: 6) {
                GridRow { stat("Synthesis", seconds(run.synthesisSeconds)); stat("Audio", seconds(run.audioSeconds)) }
                GridRow {
                    stat("Real-time factor", String(format: "%.2f", run.realTimeFactor))
                    if let rate = run.tokensPerSecond {
                        stat("Tokens/s", String(format: "%.1f (%d)", rate, run.output.generatedTokens ?? 0))
                    } else {
                        stat("\(run.output.inputUnitName.capitalized)/s", String(format: "%.0f", run.unitsPerSecond))
                    }
                }
                GridRow {
                    stat("Load", run.loadSeconds.map(seconds) ?? "–")
                    stat("RAM before load", MemoryProbe.format(run.footprintBeforeLoad))
                }
                GridRow {
                    stat("RAM after load", MemoryProbe.format(run.footprintAfterLoad))
                    stat("Peak in synthesis", MemoryProbe.format(run.peakDuringRun))
                }
            }
            if let note = run.output.note { Text(note).font(.footnote).foregroundStyle(.secondary) }
        } header: {
            Text("Last run · \(run.model) · \(run.compute.rawValue)")
                .accessibilityIdentifier("voiceBenchLastRun")
        } footer: {
            Text("Real-time factor = synthesis time ÷ audio length; below 1 is faster than real time. RAM is the app's physical footprint, as in Xcode.")
        }
    }

    private var historySection: some View {
        Section {
            ForEach(runs) { run in
                Button {
                    do {
                        try player.play(run.output.samples, sampleRate: run.output.sampleRate)
                        error = nil
                    } catch {
                        self.error = error.localizedDescription
                    }
                } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("\(run.model) · \(run.compute.rawValue) · \(run.language.label) · \(run.voice)")
                        Text(historyLine(run)).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                        Text(run.text).font(.caption).lineLimit(1).foregroundStyle(.secondary)
                    }
                }
                .tint(.primary)
            }
            Button("Copy history as CSV") {
                UIPasteboard.general.string = ([VoiceBenchRun.csvHeader] + runs.reversed().map(\.csvLine)).joined(separator: "\n")
            }
            Button("Clear history", role: .destructive) { runs = [] }
        } header: {
            Text("History · tap a run to replay it")
        }
    }

    // MARK: Actions

    private var isReady: Bool {
        if case .ready = downloader.state(of: spec) { return true }
        return false
    }

    private func load() {
        let spec = spec
        let compute = compute
        error = nil
        player.stop()
        busy = "Loading \(spec.name)…"
        job = Task {
            defer { busy = nil; footprintNow = MemoryProbe.footprint() }
            do {
                let report = try await worker.load(spec, compute: compute)
                loadedID = spec.id
                loadedCompute = compute
                loadReport = report
                footprintAfterUnload = nil
            } catch {
                loadedID = nil
                loadedCompute = nil
                self.error = error.localizedDescription
            }
        }
    }

    private func unloadIfNeeded() {
        player.stop()
        loadedID = nil
        loadedCompute = nil
        loadReport = nil
        let worker = worker
        Task {
            // Give autoreleased buffers a moment to go before measuring.
            let after = await worker.unload()
            try? await Task.sleep(nanoseconds: 300_000_000)
            footprintAfterUnload = MemoryProbe.footprint() ?? after
            footprintNow = footprintAfterUnload
        }
    }

    private func synthesize() {
        guard let voice, let runCompute = selectedID == .system ? VoiceCompute.system : loadedCompute else { return }
        let spec = spec
        let language = language
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let loadReport = selectedID == .system ? nil : self.loadReport
        error = nil
        player.stop()
        busy = "Synthesizing…"
        job = Task {
            defer { busy = nil; footprintNow = MemoryProbe.footprint() }
            do {
                let result = try await worker.synthesize(model: spec.id, text: text, language: language, voice: voice)
                try Task.checkCancellation()
                let run = VoiceBenchRun(model: spec.name, compute: runCompute, language: language, voice: voice.name,
                                        text: text, loadSeconds: loadReport?.seconds, synthesisSeconds: result.seconds,
                                        output: result.output, footprintBeforeLoad: loadReport?.footprintBefore,
                                        footprintAfterLoad: loadReport?.footprintAfter,
                                        footprintBeforeRun: result.before, peakDuringRun: result.peak)
                runs.insert(run, at: 0)
                if runs.count > 40 { runs.removeLast() }
                try player.play(run.output.samples, sampleRate: run.output.sampleRate)
            } catch is CancellationError {
                self.error = "Cancelled."
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    // MARK: Formatting

    private func loadStats(_ report: LoadReport) -> some View {
        Grid(alignment: .leading, horizontalSpacing: 24, verticalSpacing: 6) {
            GridRow { stat("Load time", seconds(report.seconds)); stat("Peak while loading", MemoryProbe.format(report.peak)) }
            GridRow { stat("RAM before", MemoryProbe.format(report.footprintBefore)); stat("RAM after", MemoryProbe.format(report.footprintAfter)) }
        }
    }

    private func stat(_ title: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(title).font(.caption).foregroundStyle(.secondary)
            Text(value).font(.body.monospacedDigit())
        }
    }

    private func seconds(_ value: Double) -> String { String(format: "%.2f s", value) }

    private func historyLine(_ run: VoiceBenchRun) -> String {
        var parts = [String(format: "synth %.2f s", run.synthesisSeconds), String(format: "audio %.2f s", run.audioSeconds),
                     String(format: "RTF %.2f", run.realTimeFactor)]
        if let rate = run.tokensPerSecond { parts.append(String(format: "%.1f tok/s", rate)) }
        parts.append("peak " + MemoryProbe.format(run.peakDuringRun))
        return parts.joined(separator: " · ")
    }
}
