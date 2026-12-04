import SwiftUI

private let paper = Color(red: 0.965, green: 0.956, blue: 0.928)
private let ink = Color(red: 0.10, green: 0.19, blue: 0.16)
private let pine = Color(red: 0.10, green: 0.29, blue: 0.23)
private let muted = Color(red: 0.30, green: 0.36, blue: 0.31)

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
    let localModel: LocalApertusModel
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
    @State private var showingHistory = false
    @State private var showingEditor = false
    @State private var voiceDraft = false
    @State private var readVoiceReplies = true
    @FocusState private var composing: Bool
    @Environment(\.dynamicTypeSize) private var textSize
    @Environment(\.localGuestServicesOnly) private var localOnly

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
        Group {
            if showingHistory {
                history
            } else {
                GeometryReader { geo in
                    if textSize.isAccessibilitySize || geo.size.height < 420 {
                        ScrollView {
                            VStack(spacing: 0) {
                                characterStage.frame(height: max(250, geo.size.height * 0.42))
                                controls
                            }
                        }
                    } else {
                        VStack(spacing: 0) {
                            characterStage
                            controls
                        }
                    }
                }
            }
        }
        .background(ink)
        .foregroundStyle(ink)
        .tint(pine)
        .sheet(isPresented: $showingEditor) {
            NavigationStack {
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        TextField("Message BellBot", text: $draft, axis: .vertical)
                            .lineLimit(2...6).focused($composing).padding(14)
                            .background(.background, in: RoundedRectangle(cornerRadius: 16))
                        sendButton
                    }
                    .padding(24)
                }
                .background(paper)
                .navigationTitle(voiceDraft ? "Review transcript" : "Type a message")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { showingEditor = false } } }
                .onAppear { if !voiceDraft { composing = true } }
            }
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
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
        .onChange(of: localModel) { _, _ in cancel() }
    }

    private var characterStage: some View {
        ZStack {
            BellBotAvatar(mood: mood)
                .accessibilityHidden(true)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(ink)
        .overlay(alignment: .top) {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("BellBot").font(.system(.title, design: .rounded).weight(.bold))
                    Text("\(BaselWalkingGuide.hotelName) · Basel").font(.subheadline)
                }
                .accessibilityElement(children: .combine)
                .padding(.horizontal, 12).padding(.vertical, 7)
                .background(.black.opacity(0.60), in: RoundedRectangle(cornerRadius: 14))
                Spacer()
                Button { showingHistory = true } label: {
                    Image(systemName: "text.bubble").frame(width: 44, height: 44)
                        .background(.black.opacity(0.60), in: Circle())
                }
                .accessibilityLabel("Conversation history")
                .disabled(voice.state == .recording || voice.state == .transcribing)
                voiceOptions
            }
            .foregroundStyle(.white)
            .padding(.horizontal, 22).padding(.top, 12)
        }
    }

    private var controls: some View {
        VStack(spacing: 10) {
            HStack(spacing: 7) {
                Circle().fill(voice.state == .recording ? Color.orange : pine).frame(width: 8, height: 8)
                Text(status).font(.subheadline.weight(.medium))
            }
            .accessibilityElement(children: .combine)

            if !notice.isEmpty {
                Text(notice).font(.callout).multilineTextAlignment(.center)
            }
            if let reply = lines.last, !reply.guest {
                Text(reply.text).font(.body).lineLimit(2).multilineTextAlignment(.center)
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 16) { replyControls(reply) }
                    VStack { replyControls(reply) }
                }
            }

            ViewThatFits(in: .horizontal) {
                HStack(spacing: 14) { voiceButton; typeButton; placesMenu }
                VStack(spacing: 8) { voiceButton; typeButton; placesMenu }
            }
            if voice.state == .recording || voice.state == .recorded {
                Button("Discard recording") { audio?.cancel(); voice.stop() }
            }
            if working { Button("Cancel response", action: cancel) }
            Text(voice.useHotelSpeech ? "Hotel speech service" : "Voice stays on this iPad.")
                .font(.caption).foregroundStyle(muted)
        }
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 20).padding(.vertical, 13)
        .background(paper)
    }

    @ViewBuilder
    private func replyControls(_ reply: ChatLine) -> some View {
        if let action = reply.action {
            Button { open(action) } label: {
                Text(buttonTitle(action)).foregroundStyle(.white)
            }.buttonStyle(.borderedProminent)
        }
        Button { play(reply.text) } label: {
            Label(voice.state == .speaking ? "Stop playback" : "Read aloud", systemImage: "speaker.wave.2")
                .frame(minHeight: 44)
        }
        .disabled(working || (voice.state != .idle && voice.state != .speaking) || audio != nil)
    }

    private var voiceButton: some View {
        Button(action: toggleRecording) {
            Label(voiceButtonTitle, systemImage: voice.state == .recording ? "stop.fill" : "mic.fill")
                .font(.headline).padding(.horizontal, 12).frame(minHeight: 47)
                .foregroundStyle(.white)
        }
        .buttonStyle(.borderedProminent).buttonBorderShape(.capsule)
        .disabled(working || voice.state == .speaking || voice.state == .transcribing || audio != nil)
        .accessibilityHint(voice.state == .idle && !working ? "Starts a voice recording for you to review." : "")
    }

    private var voiceButtonTitle: String {
        switch voice.state {
        case .idle, .speaking: return "Talk to BellBot"
        case .recording: return "Finish recording"
        case .recorded: return "Transcribe recording"
        case .transcribing: return "Transcribing"
        }
    }

    private var typeButton: some View {
        Button { showingEditor = true } label: {
            Label(draft.isEmpty ? "Type" : "Edit draft", systemImage: "keyboard").frame(minHeight: 44)
        }
        .disabled(working || voice.state != .idle)
    }

    private var placesMenu: some View {
        Menu {
            Button("Explore the map", systemImage: "map") { open(.map("")) }
            Button("Find nearby places", systemImage: "mappin.and.ellipse") { prepare("Find a place nearby", "What would you like to find nearby?", prefix: "Find nearby ") }
            Button("Get directions", systemImage: "arrow.triangle.turn.up.right.diamond") { prepare("Get directions", "Where would you like directions to?", prefix: "Directions to ") }
            Button("Arrange a ride", systemImage: "car") { prepare("Arrange a ride", "Where would you like the ride to take you?", prefix: "Arrange a ride to ") }
            Button("View stay", systemImage: "bed.double") { onStay() }
        } label: {
            Label("Guest requests", systemImage: "bell").frame(minHeight: 44)
        }
        .disabled(working || voice.state != .idle)
    }

    private var voiceOptions: some View {
        Menu {
            Toggle("Read voice replies aloud", isOn: $readVoiceReplies)
            if !localOnly, ProcessInfo.processInfo.environment["BELLBOT_FORCE_OFFLINE"] != "1" {
                Toggle("Send audio and reply text to hotel speech service", isOn: $voice.useHotelSpeech)
            }
        } label: {
            Image(systemName: "slider.horizontal.3").frame(width: 44, height: 44)
                .background(.black.opacity(0.60), in: Circle())
        }
        .accessibilityLabel("Voice options")
        .disabled(working || voice.state != .idle || audio != nil)
    }

    private var history: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button { showingHistory = false } label: {
                Label("Back to BellBot", systemImage: "chevron.backward").frame(minHeight: 44)
            }
            Text("Conversation").font(.title.bold()).accessibilityAddTraits(.isHeader)
            if lines.isEmpty {
                Text("Your conversation will appear here.").foregroundStyle(muted)
                Spacer()
            } else {
                ScrollViewReader { reader in
                    ScrollView {
                        VStack(spacing: 14) {
                            ForEach(lines) { line in messageRow(line).id(line.id) }
                        }
                    }
                    .onAppear { if let id = lines.last?.id { reader.scrollTo(id, anchor: .bottom) } }
                }
            }
        }
        .padding(20).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading).background(paper)
    }

    private func prepare(_ title: String, _ question: String, prefix: String) {
        lines.append(.init(guest: true,text: title))
        lines.append(.init(guest: false,text: question))
        draft = prefix
        voiceDraft = false
        showingEditor = true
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

    private var sendButton: some View {
        Button(action: working ? cancel : send) {
            Label(working ? "Cancel" : model == nil ? "Send" : "Send to Keera", systemImage: working ? "xmark" : "arrow.up")
                .font(.subheadline.weight(.semibold)).padding(.horizontal,14).frame(minHeight: 44)
                .foregroundStyle(.white)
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
        showingEditor = false
        working = true
        let history = lines.suffix(6).map { WayfinderTurn(guest: $0.guest, text: $0.text) }
        let shouldSpeak = voiceDraft && readVoiceReplies && !UIAccessibility.isVoiceOverRunning
        voiceDraft = false
        lines.append(.init(guest: true,text: text))
        request = Task { @MainActor in
            do {
                let action = try await WayfinderRouter().route(text, model: model, engine: engine, history: history, localModel: localModel)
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
                    showingEditor = true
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
