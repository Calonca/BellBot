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

struct WayfinderChatView<ModelControl: View>: View {
    let model: KeeraModel?
    let localModel: LocalApertusModel
    let engine: ApertusEngine
    let onRide: (String) -> Void
    let onStay: () -> Void
    let onGuestServices: () -> Void
    let onLock: () -> Void
    @ViewBuilder let modelControl: () -> ModelControl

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
    @State private var dismissedReply: UUID?
    @State private var filling: Task<Void, Never>?
    @State private var finishing = false
    @State private var warmedAt: Date?
    #if BELLBOT_TEST_GUEST
    @Environment(\.guestJourney) private var journey
    #endif
    @State private var readVoiceReplies = true
    @FocusState private var composing: Bool
    @Environment(\.dynamicTypeSize) private var textSize
    @Environment(\.localGuestServicesOnly) private var localOnly

    private var mood: BellBotAvatar.Mood {
        switch voice.state {
        case .recording, .standby: return .listening
        case .speaking: return .speaking
        case .transcribing, .preparingSpeech: return .thinking
        default: return working ? .thinking : .ready
        }
    }

    private var status: String {
        switch voice.state {
        case .recording: return "Listening"
        case .standby: return "Waiting for you"
        case .recorded: return "Recording ready"
        case .transcribing: return "Transcribing"
        case .preparingSpeech: return "Preparing voice"
        case .speaking: return "Speaking"
        case .idle: return working ? "Thinking" : "Ready to help"
        }
    }

    var body: some View {
        GeometryReader { geo in
            let compact = geo.size.width < 760 || textSize >= .xxLarge
            let inset: CGFloat = geo.size.width < 600 ? 16 : 32
            VStack(spacing: 0) {
                stageHeader(compact: compact)
                Spacer(minLength: 8)
                stageControls(compact: compact, portrait: geo.size.height > geo.size.width, short: geo.size.height < 530)
            }
            .padding(.horizontal, inset)
            .padding(.top, 12)
            .padding(.bottom, 10)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background {
            // The canvas keeps the listening posture, dimmed: the guest is not being recorded yet.
            BellBotAvatar(mood: mood)
                .opacity(voice.state == .standby ? 0.55 : 1)
                .ignoresSafeArea().accessibilityHidden(true)
        }
        .foregroundStyle(.white)
        .tint(.white)
        .buttonStyle(.plain)
        .sheet(isPresented: $showingHistory) {
            history
                .foregroundStyle(ink)
                .tint(pine)
                .preferredColorScheme(.light)
                .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showingEditor) {
            NavigationStack {
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        TextField("Message BellBot", text: $draft, axis: .vertical)
                            .lineLimit(2...6).focused($composing).padding(14)
                            .accessibilityIdentifier("guestDraft")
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
            .preferredColorScheme(.light)
            .foregroundStyle(ink).tint(pine)
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .sheet(item: $map) { item in
            NavigationStack {
                WayfinderMap(action: item.action)
                    .foregroundStyle(.primary)
                    .padding()
                    .navigationTitle("Places")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { map = nil } } }
            }
            .tint(pine)
        }
        .onAppear {
            #if BELLBOT_TEST_GUEST
            voice.journey = journey
            #endif
            // A guest can interrupt a reply without ever pressing Talk, so that turn is theirs too.
            voice.turnHandler = { Task { @MainActor in await self.answerVoiceTurn() } }
        }
        .onDisappear {
            // The handler holds the screen, so the voice must not outlive it.
            voice.turnHandler = nil
            cancel()
            voice.shutdown()
        }
        .onChange(of: model) { _, _ in cancel() }
        .onChange(of: localModel) { _, _ in cancel() }
    }

    private let mint = Color(red: 0.56, green: 0.96, blue: 0.90)
    private let glass = Color(red: 0.06, green: 0.105, blue: 0.17)
    private let stationRequest = "Directions to Basel SBB"
    private let cafeRequest = "Find a nearby café"

    /// Standby is a guest who has not spoken yet, not a busy screen: they may type instead.
    private var canSubmit: Bool {
        !working && (voice.state == .idle || voice.state == .standby) && audio == nil
    }
    private var isPlayback: Bool { voice.state == .preparingSpeech || voice.state == .speaking }

    private func stageHeader(compact: Bool) -> some View {
        HStack(spacing: 10) {
            HStack(spacing: 12) {
                Image(systemName: "bell.fill")
                    .font(.system(size: 20, weight: .medium))
                    .foregroundStyle(mint)
                    .frame(width: 42, height: 42)
                    .background(mint.opacity(0.09), in: RoundedRectangle(cornerRadius: 13))
                    .overlay { RoundedRectangle(cornerRadius: 13).strokeBorder(mint.opacity(0.3)) }
                VStack(alignment: .leading, spacing: 2) {
                    Text("BellBot").font(.system(.title2, design: .rounded, weight: .bold))
                    if !compact { Text("\(BaselWalkingGuide.hotelName) · Basel").font(.subheadline).foregroundStyle(.white.opacity(0.72)) }
                }
            }
            .accessibilityElement(children: .combine)
            Spacer(minLength: 4)
            if compact {
                modelControl().labelStyle(.iconOnly).frame(minWidth: 44, minHeight: 44)
            } else {
                modelControl()
                    .labelStyle(.titleAndIcon)
                    .lineLimit(1)
                    .font(.subheadline.weight(.medium))
                    .padding(.horizontal, 15).frame(minHeight: 44)
                    .stageCapsule()
            }
            Menu {
                Button("Stay and car dashboard", systemImage: "bed.double", action: onGuestServices)
                placesMenuItems
                Divider()
                Toggle("Read voice replies aloud", isOn: $readVoiceReplies)
                if !localOnly, ProcessInfo.processInfo.environment["BELLBOT_FORCE_OFFLINE"] != "1" {
                    Toggle("Send audio and reply text to hotel speech service", isOn: $voice.useHotelSpeech)
                        .disabled(!canSubmit)
                }
                Divider()
                Button("End session", systemImage: "lock", action: onLock)
            } label: {
                Image(systemName: "ellipsis")
                    .font(.headline).frame(width: 44, height: 44).stageCapsule()
            }
            .accessibilityLabel("Guest services")
        }
    }

    @ViewBuilder
    private func stageControls(compact: Bool, portrait: Bool, short: Bool) -> some View {
        let reply = lines.last.flatMap { !$0.guest && $0.id != dismissedReply ? $0 : nil }
        let showSuggestions = reply == nil && notice.isEmpty && canSubmit
        VStack(spacing: short ? 4 : 12) {
            if !notice.isEmpty {
                HStack {
                    Text(notice).font(.callout).lineLimit(3)
                    Button { notice = "" } label: { Image(systemName: "xmark").frame(width: 44, height: 44) }
                        .accessibilityLabel("Dismiss notice")
                }.padding(.leading, 14).stageCapsule()
            } else if let reply {
                replyBar(reply)
            }
            if portrait && !compact {
                if showSuggestions { suggestions.padding(.bottom, 18) }
                voiceButton(portrait: true)
            } else if !compact && !short {
                ZStack {
                    if showSuggestions { suggestions }
                    voiceButton(portrait: false)
                }
            } else {
                if showSuggestions {
                    ScrollView(.horizontal) { suggestions }
                    .scrollIndicators(.hidden)
                    .fixedSize(horizontal: false, vertical: true)
                }
                voiceButton(portrait: false)
            }
            HStack {
                Button { showingEditor = true } label: {
                    Label(draft.isEmpty ? "Type a message" : "Edit draft", systemImage: "keyboard")
                        .frame(minHeight: 44)
                }
                .accessibilityIdentifier("guestCompose")
                .disabled(!canSubmit)
                Spacer(minLength: 6)
                if voice.state == .recording || voice.state == .recorded {
                    Button("Discard", action: cancel)
                        .frame(minHeight: 44).accessibilityLabel("Discard recording")
                }
                Spacer(minLength: 6)
                Button { showingHistory = true } label: {
                    Label("History", systemImage: "clock.arrow.circlepath").frame(minHeight: 44)
                }
                .accessibilityLabel("Conversation history")
                .accessibilityIdentifier("guestHistory")
                .disabled(voice.state == .recording || voice.state == .transcribing)
            }
            .font(.subheadline.weight(.medium))
            .foregroundStyle(.white.opacity(0.8))
        }
    }

    private var suggestions: some View {
        HStack(spacing: 6) {
            suggestion(stationRequest, icon: "tram.fill", id: "guestStation")
            Spacer(minLength: 0)
            suggestion(cafeRequest, icon: "cup.and.saucer.fill", id: "guestCafe")
        }
    }

    private func suggestion(_ title: String, icon: String, id: String) -> some View {
        Button { submit(title) } label: {
            HStack(spacing: 10) {
                Image(systemName: icon).foregroundStyle(mint)
                Text(title).font(.callout.weight(.medium))
                Image(systemName: "arrow.up.right").font(.caption.weight(.semibold)).foregroundStyle(.white.opacity(0.6))
            }
            .padding(.horizontal, 16).frame(minHeight: 48).stageCapsule()
        }
        .accessibilityIdentifier(id)
    }

    private func replyBar(_ reply: ChatLine) -> some View {
        VStack(spacing: 3) {
            Button { showingHistory = true } label: {
                Text(reply.text).font(.body).lineLimit(2).multilineTextAlignment(.center)
            }
            HStack(spacing: 18) {
                if let action = reply.action {
                    Button { open(action) } label: {
                        Label(buttonTitle(action), systemImage: "arrow.up.right").frame(minHeight: 44)
                    }.accessibilityIdentifier("guestReplyAction")
                }
                if !isPlayback {
                    Button { play(reply) } label: {
                        Image(systemName: "speaker.wave.2").frame(minWidth: 44, minHeight: 44)
                    }
                    .accessibilityLabel("Read aloud").accessibilityIdentifier("guestReadAloud")
                    .disabled(!canSubmit)
                }
                Button { dismissedReply = reply.id } label: {
                    Image(systemName: "xmark").frame(minWidth: 44, minHeight: 44)
                }.accessibilityLabel("Dismiss reply")
            }
            .font(.subheadline.weight(.semibold)).foregroundStyle(mint)
        }
        .padding(.horizontal, 16).padding(.top, 10)
        .frame(maxWidth: 540)
        .background(glass, in: RoundedRectangle(cornerRadius: 22))
        .overlay { RoundedRectangle(cornerRadius: 22).strokeBorder(.white.opacity(0.15)) }
    }

    private func voiceButton(portrait: Bool) -> some View {
        VStack(spacing: 8) {
            Button {
                if working || isPlayback || voice.state == .transcribing { cancel() }
                else { toggleRecording() }
            } label: {
                if portrait {
                    VStack(spacing: 10) {
                        Image(systemName: voiceSymbol)
                            .font(.system(size: 31, weight: .semibold))
                            .foregroundStyle(glass)
                            .frame(width: 76, height: 76)
                            .background(mint, in: Circle())
                            .padding(5)
                            .overlay { Circle().strokeBorder(mint.opacity(0.42)) }
                        Text(voiceButtonTitle).font(.headline)
                    }
                } else {
                    Label(voiceButtonTitle, systemImage: voiceSymbol)
                        .font(.headline.weight(.semibold))
                        .foregroundStyle(glass)
                        .padding(.horizontal, 22).frame(minHeight: 56)
                        .background(mint, in: Capsule())
                        .padding(4)
                        .overlay { Capsule().strokeBorder(mint.opacity(0.33)) }
                }
            }
            .accessibilityIdentifier("guestVoice")
            .disabled(audio != nil && voice.state == .idle)
            HStack(spacing: 6) {
                Circle().fill(voice.state == .recording ? Color.orange : mint).frame(width: 6, height: 6)
                Text(voice.state == .idle && !working ? (voice.useHotelSpeech ? "Hotel speech service" : "On-device voice") : status)
                    .font(.caption.weight(.medium)).foregroundStyle(.white.opacity(0.76))
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(status)
            .accessibilityIdentifier("guestState")
            if voice.state == .standby {
                Text("Take your time — speak whenever you are ready.")
                    .font(.caption.weight(.medium)).foregroundStyle(.white.opacity(0.6))
                    .multilineTextAlignment(.center)
                    .accessibilityIdentifier("guestStandbyHint")
            }
        }
    }

    private var voiceSymbol: String {
        if voice.state == .standby { return "mic.fill" }
        if voice.state == .idle && !working { return "mic.fill" }
        return voice.state == .recorded ? "waveform" : "stop.fill"
    }

    private var voiceButtonTitle: String {
        switch voice.state {
        case .idle: return working ? "Cancel response" : "Talk to BellBot"
        case .standby: return "Talk to BellBot"
        case .preparingSpeech, .speaking: return "Stop playback"
        case .recording: return "Finish recording"
        case .recorded: return "Transcribe recording"
        case .transcribing: return "Cancel transcription"
        }
    }

    @ViewBuilder
    private var placesMenuItems: some View {
        Group {
            Button("Explore the map", systemImage: "map") { open(.map("")) }
            Button("Find nearby places", systemImage: "mappin.and.ellipse") { prepare("Find a place nearby", "What would you like to find nearby?", prefix: "Find nearby ") }
            Button("Get directions", systemImage: "arrow.triangle.turn.up.right.diamond") { prepare("Get directions", "Where would you like directions to?", prefix: "Directions to ") }
            Button("Arrange a ride", systemImage: "car") { prepare("Arrange a ride", "Where would you like the ride to take you?", prefix: "Arrange a ride to ") }
            Button("View stay", systemImage: "bed.double") { onStay() }
        }.disabled(!canSubmit)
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
                Button { if isPlayback { cancel() } else { play(line) } } label: {
                    Label(isPlayback ? "Stop playback" : "Read aloud", systemImage: "speaker.wave.2")
                        .font(.caption).frame(minHeight: 44)
                }
                .disabled(!canSubmit && !isPlayback)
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
        .accessibilityIdentifier("guestSend")
        .disabled(!working && (draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                              || (voice.state != .idle && voice.state != .standby)))
    }

    private func send() {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard canSubmit, !text.isEmpty else { return }
        let shouldSpeak = voiceDraft && readVoiceReplies && !UIAccessibility.isVoiceOverRunning
        draft = ""
        submit(text, readAloud: shouldSpeak, restoreDraftOnFailure: true)
        voiceDraft = false
    }

    private func submit(_ text: String, readAloud: Bool = false, restoreDraftOnFailure: Bool = false) {
        guard canSubmit else { return }
        // A typed turn ends the standby first: the nudge goes with it and the microphone closes, so
        // the words the guest chose are the turn and nothing is listening behind it.
        if voice.state == .standby { voice.stop() }
        notice = ""
        composing = false
        showingEditor = false
        working = true
        if readAloud { hold(text) }
        #if BELLBOT_TEST_GUEST
        let submittedTranscript = restoreDraftOnFailure && voiceDraft
        #endif
        let history = lines.suffix(6).map { WayfinderTurn(guest: $0.guest, text: $0.text) }
        lines.append(.init(guest: true,text: text))
        request = Task { @MainActor in
            do {
                let action = try await WayfinderRouter().route(text, model: model, engine: engine, history: history, localModel: localModel.runnable)
                try Task.checkCancellation()
                respond(action)
                #if BELLBOT_TEST_GUEST
                if submittedTranscript { voice.transcriptReply = lines.last?.id }
                #endif
                if readAloud, let reply = lines.last { play(reply) }
            } catch {
                guard !Task.isCancelled else { return }
                notice = error.localizedDescription
                if restoreDraftOnFailure && draft.isEmpty { draft = text }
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
        if !finish { prewarmKeera() }
        audio = Task { @MainActor in
            defer { if !Task.isCancelled { audio = nil } }
            do {
                if finish {
                    try await reviewTranscript()
                } else {
                    // The plane ends the turn on 400 ms of silence and answers it without a tap.
                    try await voice.startRecording {
                        Task { @MainActor in await answerVoiceTurn() }
                    }
                }
            } catch {
                if !Task.isCancelled { notice = error.localizedDescription }
            }
        }
    }

    private func reviewTranscript() async throws {
        guard !finishing else { return }
        finishing = true
        defer { finishing = false }
        let transcription = try await voice.finishRecording()
        try Task.checkCancellation()
        draft += (draft.isEmpty || draft.last?.isWhitespace == true ? "" : " ") + transcription
        voiceDraft = true
        showingEditor = true
    }

    /// The guest paused: read what they said and answer it.
    private func answerVoiceTurn() async {
        guard !finishing, voice.state == .recorded || voice.state == .recording, audio == nil else { return }
        finishing = true
        defer { finishing = false }
        do {
            let text = try await voice.finishRecording()
            guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
            if canSubmit {
                voiceDraft = true
                submit(text, readAloud: true)
                voiceDraft = false
            } else {
                // A request already running must not swallow the guest's words.
                draft += (draft.isEmpty || draft.last?.isWhitespace == true ? "" : " ") + text
                voiceDraft = true
            }
        } catch is CancellationError {
            return
        } catch {
            if !Task.isCancelled { notice = error.localizedDescription }
        }
    }

    /// Says something inside the guest's two seconds of patience while a slower model thinks.
    /// The lines are fixed templates chosen by the request's shape, never generated, and they stop
    /// the moment the answer arrives. Nothing here claims that anything has happened yet.
    private func hold(_ request: String) {
        filling?.cancel()
        let lines = SpokenReply.holds(for: request)
        filling = Task { @MainActor in
            // A quick local answer needs no hold: give it the first quarter second to arrive.
            try? await Task.sleep(for: .milliseconds(250))
            for line in lines {
                guard !Task.isCancelled, working, voice.state == .idle else { return }
                try? await voice.speak(line)
            }
        }
    }

    /// Opens the Keera route and TLS session while the guest is still speaking, so the 70B is not
    /// paying for a handshake when its answer is due.
    private func prewarmKeera() {
        guard model != nil, !localOnly, ProcessInfo.processInfo.environment["BELLBOT_FORCE_OFFLINE"] != "1",
              warmedAt.map({ Date().timeIntervalSince($0) > 90 }) ?? true,
              let key = try? KeeraKeyStore.read() else { return }
        warmedAt = Date()
        Task { await KeeraClient.prewarm(apiKey: key) }
    }

    private func play(_ reply: ChatLine) {
        filling?.cancel()
        filling = nil
        if voice.state == .speaking { audio?.cancel(); audio = nil; voice.stop(); return }
        guard audio == nil else { return }
        notice = ""
        audio = Task { @MainActor in
            defer { if !Task.isCancelled { audio = nil } }
            do { try await voice.speak(reply.text, replyID: reply.id) }
            catch { if !Task.isCancelled { notice = error.localizedDescription } }
        }
    }

    private func cancel() {
        request?.cancel()
        request = nil
        filling?.cancel()
        filling = nil
        working = false
        audio?.cancel()
        audio = nil
        voice.stop()
    }
}

private extension View {
    func stageCapsule() -> some View {
        background(Color(red: 0.075, green: 0.12, blue: 0.19).opacity(0.92), in: Capsule())
            .overlay { Capsule().strokeBorder(.white.opacity(0.18)) }
    }
}
