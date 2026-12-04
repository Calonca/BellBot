import SwiftUI

private let paper = Color(red: 0.965, green: 0.956, blue: 0.928)
private let ink = Color(red: 0.10, green: 0.19, blue: 0.16)
private let pine = Color(red: 0.10, green: 0.29, blue: 0.23)
private let muted = Color(red: 0.30, green: 0.36, blue: 0.31)
private let rule = Color(red: 0.80, green: 0.81, blue: 0.75)

private struct ChatLine: Identifiable {
    let id = UUID()
    let guest: Bool
    let text: String
    var action: WayfinderAction?
}

private struct MapSelection: Identifiable {
    let id = UUID()
    let action: WayfinderAction
}

struct WayfinderChatView: View {
    let model: KeeraModel?
    let engine: ApertusEngine
    let onRide: (String) -> Void
    let onStay: () -> Void

    @StateObject private var voice = WayfinderVoice()
    @State private var draft = ""
    @State private var lines: [ChatLine] = []
    @State private var map: MapSelection?
    @State private var request: Task<Void, Never>?
    @State private var audio: Task<Void, Never>?
    @State private var working = false
    @State private var notice = ""
    @State private var voiceDraft = false
    @State private var readVoiceReplies = true
    @FocusState private var composing: Bool
    @Environment(\.dynamicTypeSize) private var textSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var mood: BellBotAvatar.Mood {
        switch voice.state {
        case .recording: return .listening
        case .speaking: return .speaking
        case .transcribing: return .thinking
        default: return working ? .thinking : .ready
        }
    }

    private var status: String {
        switch voice.state {
        case .recording: return "Listening"
        case .recorded: return "Recording ready"
        case .transcribing: return "Transcribing"
        case .speaking: return "Speaking"
        case .idle: return working ? "Thinking" : "Ready to help"
        }
    }

    var body: some View {
        GeometryReader { geo in
            // Keyboard presentation changes the available height. Keep the focused editor in the same hierarchy.
            let sideBySide = geo.size.width >= 1050 && !textSize.isAccessibilitySize
            let compact = geo.size.height < 560 || textSize.isAccessibilitySize
            Group {
                if sideBySide {
                    HStack(spacing: 0) {
                        VStack(alignment: .leading, spacing: 0) {
                            identity.padding(26)
                            BellBotAvatar(mood: mood).accessibilityHidden(true)
                        }
                        .frame(width: min(geo.size.width * 0.37, 460))
                        .background(ink)
                        conversation
                    }
                } else {
                    VStack(spacing: 0) {
                        if !composing {
                            HStack(spacing: 0) {
                                identity.padding(.horizontal, compact ? 16 : 25)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                if !textSize.isAccessibilitySize {
                                    BellBotAvatar(mood: mood)
                                        .frame(width: max(135,geo.size.width * 0.43))
                                        .accessibilityHidden(true)
                                }
                            }
                            .frame(height: textSize.isAccessibilitySize ? nil : compact ? 112 : min(geo.size.height * 0.24, 240))
                            .padding(.vertical, textSize.isAccessibilitySize ? 8 : 0)
                            .background(ink)
                        }
                        conversation
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(paper)
        .foregroundStyle(ink)
        .tint(pine)
        .sheet(item: $map) { item in
            NavigationStack {
                WayfinderMap(action: item.action)
                    .padding()
                    .navigationTitle("Places")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { map = nil } } }
            }
        }
        .onDisappear { cancel() }
        .onChange(of: model) { _, _ in cancel() }
    }

    private var identity: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label("Hotel concierge", systemImage: "bell.and.waves.left.and.right")
                .font(.subheadline.weight(.medium)).foregroundStyle(Color(red: 0.84, green: 0.81, blue: 0.66))
            Text("BellBot").font(.system(.largeTitle, design: .serif)).foregroundStyle(.white)
            HStack(spacing: 8) {
                Circle().fill(Color(red: 0.66,green: 0.87,blue: 0.73)).frame(width: 7,height: 7)
                Text(status).font(.subheadline).foregroundStyle(.white)
            }.accessibilityElement(children: .combine)
        }
    }

    private var conversation: some View {
        VStack(alignment: .leading, spacing: 0) {
            ScrollViewReader { reader in
                ScrollView {
                    VStack(alignment: .leading, spacing: 17) {
                        Text(lines.isEmpty ? "Where would you like to go?" : "Your conversation")
                            .font(.system(.largeTitle, design: .serif))
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityAddTraits(.isHeader)
                        if lines.isEmpty {
                            Text("Choose a request or tell me what you have in mind.")
                                .foregroundStyle(muted)
                            VStack(spacing: 0) {
                                starter("map", "Explore the map", .map(""))
                                starter("mappin.and.ellipse", "Find a place nearby", .nearby(""))
                                starter("arrow.triangle.turn.up.right.diamond", "Get directions", .navigate(""))
                                starter("car", "Arrange a ride", .ride(""))
                            }
                            .overlay(alignment: .top) { rule.frame(height: 1) }
                        } else {
                            ForEach(lines) { line in messageRow(line).id(line.id) }
                        }
                        if working { Label("Thinking…", systemImage: "ellipsis.bubble").foregroundStyle(muted) }
                        Color.clear.frame(height: 1).id("bottom")
                    }
                    .padding(.horizontal, 24).padding(.vertical, 21)
                    .frame(maxWidth: 840, alignment: .leading).frame(maxWidth: .infinity)
                }
                .scrollDismissesKeyboard(.interactively)
                .onChange(of: lines.count) { _, _ in
                    if reduceMotion { reader.scrollTo("bottom", anchor: .bottom) }
                    else { withAnimation(.easeOut(duration: 0.2)) { reader.scrollTo("bottom", anchor: .bottom) } }
                }
            }
            composer
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(paper)
    }

    private func starter(_ symbol: String, _ title: String, _ action: WayfinderAction) -> some View {
        Button {
            switch action {
            case .map: lines.append(.init(guest: true,text: title)); respond(.map(""))
            case .nearby: prepare(title, "What would you like to find nearby?", prefix: "Find nearby ")
            case .navigate: prepare(title, "Where would you like directions to?", prefix: "Directions to ")
            case .ride: prepare(title, "Where would you like the ride to take you?", prefix: "Arrange a ride to ")
            default: break
            }
        } label: {
            HStack(spacing: 14) {
                Image(systemName: symbol).font(.title3).foregroundStyle(pine).frame(width: 29)
                Text(title).font(.body.weight(.medium))
                Spacer()
                Image(systemName: "arrow.up.right").font(.caption.weight(.medium)).foregroundStyle(muted)
            }
            .padding(.vertical, 12).frame(minHeight: 48)
            .contentShape(Rectangle())
            .overlay(alignment: .bottom) { rule.frame(height: 1) }
        }
        .buttonStyle(.plain)
    }

    private func prepare(_ title: String, _ question: String, prefix: String) {
        lines.append(.init(guest: true,text: title))
        lines.append(.init(guest: false,text: question))
        draft = prefix
        composing = true
    }

    private func messageRow(_ line: ChatLine) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(line.guest ? "You" : "BellBot")
                .font(.caption.weight(.semibold)).foregroundStyle(line.guest ? .white.opacity(0.85) : muted)
            Text(line.text).textSelection(.enabled)
            if let action = line.action {
                Button { open(action) } label: {
                    Label(buttonTitle(action), systemImage: "arrow.up.right").font(.subheadline.weight(.semibold))
                        .frame(minHeight: 44)
                }
            }
            if !line.guest {
                Button { play(line.text) } label: {
                    Label(voice.state == .speaking ? "Stop playback" : "Read aloud", systemImage: "speaker.wave.2")
                        .font(.caption).frame(minHeight: 44)
                }
                .disabled(working || (voice.state != .idle && voice.state != .speaking))
                .accessibilityHint(voice.useHotelSpeech ? "Uses the hotel speech service." : "Uses the voice on this iPad.")
            }
        }
        .padding(14)
        .foregroundStyle(line.guest ? .white : ink)
        .background(line.guest ? pine : Color.white.opacity(0.75), in: RoundedRectangle(cornerRadius: 16))
        .frame(maxWidth: .infinity, alignment: line.guest ? .trailing : .leading)
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !notice.isEmpty { Text(notice).font(.callout).foregroundStyle(ink) }
            if voice.state == .recording || voice.state == .recorded {
                HStack {
                    Label(status, systemImage: "waveform")
                    Spacer()
                    Button("Discard") { audio?.cancel(); voice.stop() }
                }.font(.callout)
            }
            TextField("Message BellBot", text: $draft, axis: .vertical)
                .lineLimit(1...3).focused($composing).padding(.horizontal,14).padding(.vertical,12)
                .background(.white, in: RoundedRectangle(cornerRadius: 12))
                .overlay { RoundedRectangle(cornerRadius: 12).stroke(rule, lineWidth: 1) }
            ViewThatFits(in: .horizontal) {
                HStack { microphone; Spacer(); sendButton }
                VStack(alignment: .leading) { microphone; sendButton }
            }
            HStack {
                Text(voice.useHotelSpeech ? "Voice uses the hotel speech service." : "Voice stays on this iPad.")
                    .font(.caption).foregroundStyle(muted)
                Spacer()
                Menu {
                    Toggle("Read voice replies aloud", isOn: $readVoiceReplies)
                    if ProcessInfo.processInfo.environment["BELLBOT_FORCE_OFFLINE"] != "1" {
                        Toggle("Send audio and reply text to hotel speech service", isOn: $voice.useHotelSpeech)
                    }
                } label: {
                    Image(systemName: "slider.horizontal.3").frame(minWidth: 44, minHeight: 44)
                }
                .accessibilityLabel("Voice options")
                .disabled(working || voice.state != .idle || audio != nil)
            }
        }
        .padding(.horizontal, 24).padding(.vertical, 12)
        .frame(maxWidth: 840).frame(maxWidth: .infinity)
        .overlay(alignment: .top) { rule.frame(height: 1) }
    }

    private var microphone: some View {
        Button(action: toggleRecording) {
            Label(voice.state == .recording ? "Finish recording" : voice.state == .recorded ? "Transcribe recording" : "Record voice",
                  systemImage: voice.state == .recording ? "stop.circle" : "mic")
                .font(.subheadline.weight(.medium)).frame(minHeight: 44)
        }
        .disabled(working || voice.state == .transcribing || voice.state == .speaking || audio != nil)
    }

    private var sendButton: some View {
        Button(action: working ? cancel : send) {
            Label(working ? "Cancel" : model == nil ? "Send" : "Send to Keera", systemImage: working ? "xmark" : "arrow.up")
                .font(.subheadline.weight(.semibold)).padding(.horizontal,14).frame(minHeight: 44)
        }
        .buttonStyle(.borderedProminent).tint(pine)
        .disabled(!working && (draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || voice.state != .idle))
    }

    private func send() {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !working, !text.isEmpty else { return }
        draft = ""
        notice = ""
        composing = false
        working = true
        let history = lines.suffix(6).map { WayfinderTurn(guest: $0.guest, text: $0.text) }
        let shouldSpeak = voiceDraft && readVoiceReplies && !UIAccessibility.isVoiceOverRunning
        voiceDraft = false
        lines.append(.init(guest: true,text: text))
        request = Task { @MainActor in
            do {
                let action = try await WayfinderRouter().route(text, model: model, engine: engine, history: history)
                try Task.checkCancellation()
                respond(action)
                if shouldSpeak, let reply = lines.last?.text { play(reply) }
            } catch {
                guard !Task.isCancelled else { return }
                notice = error.localizedDescription
                if draft.isEmpty { draft = text }
            }
            working = false
            request = nil
        }
    }

    private func respond(_ action: WayfinderAction) {
        let text: String
        switch action {
        case .map(let place): text = place.isEmpty ? "Open the map to explore the area." : "Open the map to look for \(place)."
        case .nearby(let place): text = "Search the map for \(place) nearby."
        case .navigate(let place): text = "View directions to \(place)."
        case .ride(let place): text = "Review your ride to \(place) and choose a pickup time."
        case .stay: text = "Open your stay details to review your reservation."
        case .clarify(let message), .reply(let message):
            lines.append(.init(guest: false,text: message))
            return
        }
        lines.append(.init(guest: false,text: text,action: action))
    }

    private func buttonTitle(_ action: WayfinderAction) -> String {
        switch action {
        case .map: return "Open map"
        case .nearby: return "See nearby places"
        case .navigate: return "View directions"
        case .ride: return "Review ride"
        case .stay: return "View stay"
        case .clarify, .reply: return "Reply"
        }
    }

    private func open(_ action: WayfinderAction) {
        composing = false
        switch action {
        case .ride(let destination): onRide(destination)
        case .stay: onStay()
        case .map, .nearby, .navigate: map = MapSelection(action: action)
        case .clarify, .reply: composing = true
        }
    }

    private func toggleRecording() {
        let finish = voice.state == .recording || voice.state == .recorded
        notice = ""
        audio = Task { @MainActor in
            defer { if !Task.isCancelled { audio = nil } }
            do {
                if finish {
                    let transcription = try await voice.finishRecording()
                    try Task.checkCancellation()
                    draft += (draft.isEmpty || draft.last?.isWhitespace == true ? "" : " ") + transcription
                    voiceDraft = true
                    notice = "Review your message before sending."
                } else {
                    try await voice.startRecording()
                }
            } catch {
                if !Task.isCancelled { notice = error.localizedDescription }
            }
        }
    }

    private func play(_ text: String) {
        if voice.state == .speaking { audio?.cancel(); audio = nil; voice.stop(); return }
        guard audio == nil else { return }
        notice = ""
        audio = Task { @MainActor in
            defer { if !Task.isCancelled { audio = nil } }
            do { try await voice.speak(text) }
            catch { if !Task.isCancelled { notice = error.localizedDescription } }
        }
    }

    private func cancel() {
        request?.cancel()
        request = nil
        working = false
        audio?.cancel()
        audio = nil
        voice.stop()
    }
}
