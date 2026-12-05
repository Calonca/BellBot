import AVFoundation
import Combine
import Foundation
import Security
import SwiftUI

struct HotelSpeechService: Codable {
    let baseURL: URL
    let token: String

    private var isValid: Bool {
        baseURL.scheme?.lowercased() == "https" && baseURL.host?.isEmpty == false &&
        baseURL.user == nil && baseURL.password == nil && baseURL.query == nil && baseURL.fragment == nil &&
        (1...1024).contains(token.utf8.count) && !token.contains(where: { $0.isWhitespace })
    }

    private static let item: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "BellBot.Speech",
        kSecAttrAccount as String: "hotel-service"
    ]

    static func configured() throws -> Self {
        var query = item
        query[kSecReturnData as String] = true
        var value: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &value)
        if status == errSecItemNotFound { throw VoiceError.unconfigured }
        guard status == errSecSuccess, let data = value as? Data,
              let config = try? JSONDecoder().decode(Self.self, from: data), config.isValid else {
            throw VoiceError.configuration
        }
        return config
    }

    func save() throws {
        guard isValid else { throw VoiceError.configuration }
        let values: [String: Any] = [
            kSecValueData as String: try JSONEncoder().encode(self),
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        ]
        var status = SecItemAdd(Self.item.merging(values) { _, new in new } as CFDictionary, nil)
        if status == errSecDuplicateItem {
            status = SecItemUpdate(Self.item as CFDictionary, values as CFDictionary)
        }
        guard status == errSecSuccess else { throw VoiceError.configuration }
    }

    static let bootstrapError: String? = {
        let variable = "BELLBOT_SPEECH_BOOTSTRAP"
        guard let input = ProcessInfo.processInfo.environment[variable] else { return nil }
        unsetenv(variable)
        do { try JSONDecoder().decode(Self.self, from: Data(input.utf8)).save(); return nil }
        catch { return "Could not configure the hotel speech service. Check Operator setup." }
    }()
}

private final class SpeechRedirectPolicy: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

@MainActor
final class WayfinderVoice: NSObject, ObservableObject, @preconcurrency AVAudioRecorderDelegate, @preconcurrency AVAudioPlayerDelegate, @preconcurrency AVSpeechSynthesizerDelegate {
    enum State { case idle, recording, recorded, transcribing, standby, preparingSpeech, speaking }
    @Published private(set) var state = State.idle
    @Published var useHotelSpeech = false
    /// The language the guest speaks, read from each on-device transcript (`GuestLanguage`). A transcript with no
    /// clear language keeps the current one. BellBot's voice reads replies in it.
    private(set) var guestLanguage = VoiceLanguage.en
    private(set) static var requestingMicrophonePermission = false
    private var recordingUsesHotelSpeech = false
    private var synthesizer: AVSpeechSynthesizer?
    #if BELLBOT_TEST_GUEST
    weak var journey: GuestJourneyEvidence?
    var transcriptReply: UUID?
    private var playingTranscriptReply = false
    #endif
    private var recorder: AVAudioRecorder?
    private var endpointMonitor: Task<Void, Never>?
    private var onEndpoint: (() -> Void)?
    private var recordingURL: URL?
    private var player: AVAudioPlayer?
    /// The guest's conversation audio: one engine holds the microphone and the speaker open together.
    private let plane = ConversationAudioPlane()
    private var planeConfigured = false
    /// The turn's finish, kept across a reply so an interruption is read like any other turn.
    /// A screen sets this once, so an interruption works before the guest ever presses Talk.
    var turnHandler: (() -> Void)?
    /// Speech level, about twenty times a second, while the guest talks.
    var onLevel: ((Float) -> Void)?
    /// BellBot's own playback level while it talks (lip sync).
    var onSpeechLevel: ((Float) -> Void)?
    /// The guest spoke again inside the grace window: their turn is not over.
    var onResume: (() -> Void)?
    /// Live caption: the turn so far, read again about every 0.7 s while the guest talks (Parakeet on the Neural
    /// Engine reads a few seconds in well under that).
    var onPartial: ((String) -> Void)?
    private var partialTask: Task<Void, Never>?
    /// The last caption and how many samples it read: a turn that ended with no new audio reuses it as the transcript.
    private var lastPartial: (count: Int, text: String)?
    private var requestSession: URLSession?
    private var attempt = UUID()
    /// The one line spoken into dead air. Cancelled the moment the guest, the screen or the clock moves.
    private var nudge: Task<Void, Never>?
    private var audioIsActive = false
    private var interruptionObserver: AnyCancellable?

    override init() {
        super.init()
        interruptionObserver = NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] notification in
                guard let self, self.audioIsActive || self.state == .preparingSpeech || self.plane.isSpeaking,
                      let type = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                      type == AVAudioSession.InterruptionType.began.rawValue else { return }
                if self.state == .recording {
                    self.endCapture()
                } else {
                    self.stop()
                }
            }
    }

    func startRecording(onEndpoint: (() -> Void)? = nil) async throws {
        stop()
        recordingUsesHotelSpeech = useHotelSpeech
        // On the iPad only Parakeet reads speech: until it has downloaded and loaded, the guest types.
        if !recordingUsesHotelSpeech && !ParakeetSpeech.isReady {
            ParakeetSpeech.start()
            throw VoiceError.missingModel
        }
        if recordingUsesHotelSpeech {
            try requireRemoteAccess()
            _ = try HotelSpeechService.configured()
        }
        let current = attempt
        let granted: Bool
        if AVAudioApplication.shared.recordPermission == .undetermined {
            Self.requestingMicrophonePermission = true
            granted = await AVAudioApplication.requestRecordPermission()
            Self.requestingMicrophonePermission = false
        } else {
            granted = AVAudioApplication.shared.recordPermission == .granted
        }
        guard current == attempt, !Task.isCancelled else { throw CancellationError() }
        guard granted else { throw VoiceError.microphone }
        // The screen's handler must survive a recording that did not bring its own.
        if let onEndpoint { turnHandler = onEndpoint }
        if !recordingUsesHotelSpeech {
            do {
                configurePlane()
                try plane.beginTurn()
            } catch {
                stop()
                throw error
            }
            state = .recording
            startPartials()
            #if BELLBOT_TEST_GUEST
            journey?.record(.microphoneStarted)
            #endif
            return
        }
        let audio = AVAudioSession.sharedInstance()
        do {
            try audio.setCategory(.record, mode: .default)
            try audio.setActive(true)
            audioIsActive = true
            let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".wav")
            recordingURL = url
            let capture = try AVAudioRecorder(url: url, settings: [
                AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 16_000,
                AVNumberOfChannelsKey: 1, AVLinearPCMBitDepthKey: 16,
                AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false
            ])
            recorder = capture
            capture.delegate = self
            capture.isMeteringEnabled = onEndpoint != nil
            guard capture.record(forDuration: 30) else { throw VoiceError.recording }
            state = .recording
            self.onEndpoint = onEndpoint
            if onEndpoint != nil { monitorSilence(in: capture) }
            #if BELLBOT_TEST_GUEST
            journey?.record(.microphoneStarted)
            #endif
        } catch {
            stop()
            throw error
        }
    }

    func finishRecording() async throws -> String {
        guard state == .recording || state == .recorded else { throw VoiceError.recording }
        let current = attempt
        do {
            let text: String
            if recordingUsesHotelSpeech {
                guard let url = recordingURL else { throw VoiceError.recording }
                endCapture()
                state = .transcribing
                let data = try Data(contentsOf: url)
                discardRecording()
                guard data.count > 44 else { throw VoiceError.empty }
                text = try await transcribe(data)
            } else {
                stopPartials()
                let heard = plane.turnSamples()?.count ?? -1
                state = .transcribing
                guard let url = plane.endTurn() else { throw VoiceError.empty }
                defer { try? FileManager.default.removeItem(at: url) }
                // Nothing new since the last caption: it already is the transcript.
                if let last = lastPartial, last.count == heard, !last.text.isEmpty { text = last.text }
                else { text = try await OfflineSpeech.transcribe(url) }
                lastPartial = nil
                // The one-line turn trace needs the words the turn produced.
                plane.recordTranscript(text)
                if let language = GuestLanguage.guess(text) { guestLanguage = language }
            }
            guard current == attempt, !Task.isCancelled else { throw CancellationError() }
            #if BELLBOT_TEST_GUEST
            if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { journey?.record(.transcriptReady) }
            #endif
            if current == attempt { stop() }
            return text
        } catch {
            if current == attempt { stop() }
            throw error
        }
    }

    /// Set before a check-in prompt: that one line does not leave the microphone on standby afterwards.
    var nextSpeakIsPrompt = false

    func speak(_ text: String, replyID: UUID? = nil) async throws {
        let isPrompt = nextSpeakIsPrompt
        nextSpeakIsPrompt = false
        stop()
        #if BELLBOT_TEST_GUEST
        playingTranscriptReply = replyID != nil && replyID == transcriptReply
        #endif
        let current = attempt
        state = .preparingSpeech
        do {
            if !useHotelSpeech && !VoiceBenchWorker.hasInstalledGuestVoice {
                // Open voices only: until the Kokoro guest voice has downloaded (its progress is in
                // models.downloads), the reply is text only. No fallback to the system voice.
                GuestVoiceDefault.start()
                stop()
                return
            }
            if !useHotelSpeech {
                // Clause by clause: the first words leave while the rest is still being synthesized,
                // and the microphone stays open so the guest can take the floor back.
                configurePlane()
                try plane.start()
                state = .speaking
                let language = guestLanguage
                let interrupted = try await plane.speak(clauses: SpokenReply.clauses(text)) { clause in
                    try await Self.synthesizeClause(clause, language: language)
                }
                guard current == attempt else { throw CancellationError() }
                if interrupted {
                    state = .recording
                    return
                }
                #if BELLBOT_TEST_GUEST
                if playingTranscriptReply { journey?.record(.replyPlaybackFinished) }
                #endif
                if Self.standbyAfterReply && ParakeetSpeech.isReady && listens && !isPrompt {
                    // The guest may simply answer: the microphone stays open on the same clock.
                    plane.holdStandby()
                    state = .standby
                    scheduleNudge()
                } else {
                    stop()
                }
                return
            }
            let data = try await synthesize(text)
            guard current == attempt, !Task.isCancelled else { throw CancellationError() }
            let audio = AVAudioSession.sharedInstance()
            try audio.setCategory(.playback, mode: .spokenAudio)
            try audio.setActive(true)
            audioIsActive = true
            let playback = try AVAudioPlayer(data: data)
            player = playback
            playback.delegate = self
            guard playback.play() else { throw VoiceError.invalidAudio }
            state = .speaking
        } catch {
            if current == attempt { stop() }
            throw error
        }
    }

    /// One nudge, one line, a quarter of the way into the guest's patience. The text claims nothing
    /// and asks nothing, because it is not a reply.
    private static let nudgeAfter: TimeInterval = 15
    private static let nudgeLine = "No rush — I'm still here whenever you're ready."
    /// Whether a reply that finished uninterrupted leaves the microphone open on standby, so the
    /// guest can simply answer. Typing ends it, so the keyboard is never held shut. One line to stop.
    private static let standbyAfterReply = true

    /// Opens the microphone without opening a turn: presence puts the plane into standby and the
    /// guest's first word takes it from there, through the same path a barge-in uses. Idempotent, and
    /// it leaves the screen's `turnHandler` alone: nothing here may start a recording.
    func arm() throws {
        guard state == .idle else { return }
        // On the iPad only Parakeet reads speech: until it has downloaded and loaded, standby stays shut and
        // the guest types, exactly as `startRecording` refuses a turn.
        if !useHotelSpeech && !ParakeetSpeech.isReady {
            ParakeetSpeech.start()
            return
        }
        configurePlane()
        try plane.start()
        plane.holdStandby()
        state = .standby
    }

    /// Ends the conversation's audio completely: no microphone, no echo cancellation, no engine.
    func shutdown() {
        stop()
        plane.stop()
    }

    private func configurePlane() {
        guard !planeConfigured else { return }
        planeConfigured = true
        plane.onLevel = { [weak self] level in self?.onLevel?(level) }
        plane.onSpeechLevel = { [weak self] level in self?.onSpeechLevel?(level) }
        plane.onSpeechStarted = { [weak self] _ in
            guard let self else { return }
            // Standing by, the guest's first word simply opens their turn: the plane already holds the
            // pre-roll, so nothing they said before the gate noticed is lost.
            if self.state == .standby {
                self.cancelNudge()
                self.state = .recording
                return
            }
            // The microphone can only open a turn that a screen asked for; anything else is discarded.
            guard self.state == .recording || self.state == .speaking || self.state == .preparingSpeech else {
                self.plane.cancelTurn()
                return
            }
        }
        plane.onEndpoint = { [weak self] in
            guard let self, self.state == .recording else { return }
            guard let handler = self.turnHandler else {
                // Nothing is waiting for this turn: let the microphone go rather than hold the floor.
                self.state = .idle
                self.plane.suspend()
                return
            }
            self.state = .recorded
            handler()
        }
        plane.onStandby = { [weak self] in
            guard let self else { return }
            // Five seconds of a turn nobody spoke into: the microphone stays open, and the screen only
            // says that we are waiting. Nothing is transcribed, announced or asked for.
            self.state = .standby
            self.scheduleNudge()
        }
        plane.onSilence = { [weak self] in
            guard let self else { return }
            // A minute of dead air: the microphone goes cold, with no goodbye. Silence is not a
            // failed turn, so nothing is said about it.
            self.cancelNudge()
            self.state = .idle
            self.plane.suspend()
        }
        plane.onResumed = { [weak self] in
            guard let self, self.state == .transcribing || self.state == .recorded else { return }
            // The guest only paused. A transcribing read is already in flight and is abandoned;
            // a recorded turn has not started, so there is nothing to withdraw.
            if self.state == .transcribing { self.attempt = UUID() }
            self.state = .recording
            self.onResume?()
        }
    }

    private func scheduleNudge() {
        cancelNudge()
        nudge = Task { [weak self] in
            try? await Task.sleep(for: .seconds(Self.nudgeAfter))
            guard !Task.isCancelled, let self, self.state == .standby else { return }
            await self.speakNudge()
        }
    }

    private func cancelNudge() {
        nudge?.cancel()
        nudge = nil
    }

    /// Played through the plane as clauses, the same way a reply is, but the state stays `.standby`: the
    /// nudge is not an answer, opens no turn, and its own audio never reaches the gate.
    private func speakNudge() async {
        nudge = nil
        guard state == .standby else { return }
        let language = guestLanguage
        do {
            configurePlane()
            try plane.start()
            try await plane.nudge(clauses: SpokenReply.clauses(Self.nudgeLine)) { clause in
                try await Self.synthesizeClause(clause, language: language)
            }
        } catch {
            // A nudge that could not be spoken is not something the guest needs to be told about.
        }
    }

    /// One clause of the reply, in the resident open guest voice (Kokoro). Never the iPad's own (closed) voice:
    /// a clause the guest voice cannot render is skipped, and the reply's text stays on screen.
    private static func synthesizeClause(_ text: String, language: VoiceLanguage) async throws -> (samples: [Float], sampleRate: Int)? {
        guard let output = try? await VoiceBenchWorker.guestVoice.synthesizeGuestReply(text, language: language),
              !output.samples.isEmpty else { return nil }
        return (output.samples, output.sampleRate)
    }

    func audioRecorderDidFinishRecording(_ recorder: AVAudioRecorder, successfully flag: Bool) {
        guard recorder === self.recorder, state == .recording else { return }
        if flag { completeAutomatically() } else { stop() }
    }

    func audioRecorderEncodeErrorDidOccur(_ recorder: AVAudioRecorder, error: Error?) {
        if recorder === self.recorder { stop() }
    }

    private func monitorSilence(in capture: AVAudioRecorder) {
        endpointMonitor = Task { [weak self, weak capture] in
            var consecutiveVoicedSamples = 0
            var lastVoice: TimeInterval?
            while !Task.isCancelled {
                do { try await Task.sleep(for: .milliseconds(80)) } catch { return }
                guard let self, let capture, capture === self.recorder,
                      self.state == .recording, capture.isRecording else { return }
                capture.updateMeters()
                let time = capture.currentTime
                if capture.averagePower(forChannel: 0) >= -42 {
                    consecutiveVoicedSamples += 1
                    if consecutiveVoicedSamples >= 2 || lastVoice != nil { lastVoice = time }
                } else {
                    consecutiveVoicedSamples = 0
                    if let lastVoice, time - lastVoice >= 1.2 {
                        self.completeAutomatically()
                        return
                    }
                }
            }
        }
    }

    private func completeAutomatically() {
        let notify = onEndpoint
        endCapture()
        notify?()
    }

    private func clearEndpointMonitor() {
        endpointMonitor?.cancel()
        endpointMonitor = nil
        onEndpoint = nil
    }

    private func endCapture() {
        clearEndpointMonitor()
        recorder?.delegate = nil
        recorder?.stop()
        recorder = nil
        deactivateAudio()
        state = .recorded
    }

    func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        guard player === self.player else { return }
        #if BELLBOT_TEST_GUEST
        if flag && playingTranscriptReply { journey?.record(.replyPlaybackFinished) }
        #endif
        stop()
    }

    func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
        if player === self.player { stop() }
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance) {
        if synthesizer === self.synthesizer { state = .speaking }
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        guard synthesizer === self.synthesizer else { return }
        #if BELLBOT_TEST_GUEST
        if playingTranscriptReply { journey?.record(.replyPlaybackFinished) }
        #endif
        stop()
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        if synthesizer === self.synthesizer { stop() }
    }

    /// Stops and gives the audio engine back: iOS runs one echo-cancelling unit per app, so the check-in prompt's
    /// voice and the chat's voice must never both hold one (the second fails with avfaudio 'nope').
    /// False for a voice that only speaks: its plane never opens the microphone.
    var listens: Bool {
        get { plane.listens }
        set { plane.listens = newValue }
    }

    /// Starts the conversation's audio engine now and keeps it running (see ConversationAudioPlane.keepAlive):
    /// at launch, before the local model takes its memory.
    func warmAudio() throws {
        plane.keepAlive = true
        configurePlane()
        try plane.start()
    }

    func releaseAudio() {
        stop()
        plane.stop()
    }

    private func startPartials() {
        stopPartials()
        lastPartial = nil
        partialTask = Task { [weak self] in
            var readCount = 0
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(700))
                guard let self, !Task.isCancelled, self.state == .recording else { return }
                // At least 0.3 s of audio, and 0.4 s more than the last read.
                guard let samples = self.plane.turnSamples(), samples.count >= 4_800,
                      samples.count - readCount >= 6_400 else { continue }
                readCount = samples.count
                guard let text = try? await OfflineSpeech.transcribePartial(samples), !Task.isCancelled,
                      self.state == .recording else { continue }
                self.lastPartial = (samples.count, text)
                if !text.isEmpty { self.onPartial?(text) }
            }
        }
    }

    private func stopPartials() {
        partialTask?.cancel()
        partialTask = nil
    }

    func stop() {
        stopPartials()
        clearEndpointMonitor()
        cancelNudge()
        attempt = UUID()
        // The plane keeps its engine for a moment, so the next turn needs no session setup.
        plane.suspend()
        requestSession?.invalidateAndCancel()
        requestSession = nil
        recorder?.delegate = nil
        recorder?.stop()
        recorder = nil
        synthesizer?.delegate = nil
        synthesizer?.stopSpeaking(at: .immediate)
        synthesizer = nil
        player?.delegate = nil
        player?.stop()
        player = nil
        discardRecording()
        deactivateAudio()
        state = .idle
    }

    private func discardRecording() {
        if let recordingURL { try? FileManager.default.removeItem(at: recordingURL) }
        recordingURL = nil
    }

    private func deactivateAudio() {
        guard audioIsActive else { return }
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        audioIsActive = false
    }

    @discardableResult
    func checkService() async throws -> String {
        let transcript = try await OfflineSpeech.check()
        let words = transcript.lowercased().split { !$0.isLetter }
        guard words == OfflineSpeech.testSentence.lowercased().split(whereSeparator: { !$0.isLetter }) else {
            throw VoiceError.empty
        }
        return transcript
    }

    private func requireRemoteAccess() throws {
        guard ProcessInfo.processInfo.environment["BELLBOT_FORCE_OFFLINE"] != "1" else { throw VoiceError.offlineOnly }
    }

    private func synthesize(_ text: String) async throws -> Data {
        let body = try JSONEncoder().encode(["text": text])
        return try await send(path: "v1/speech/synthesize", type: "application/json", body: body)
    }

    private func transcribe(_ data: Data) async throws -> String {
        struct Transcript: Decodable { let text: String }
        let result = try await send(path: "v1/speech/transcriptions", type: "audio/wav", body: data)
        let text = try JSONDecoder().decode(Transcript.self, from: result).text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { throw VoiceError.empty }
        return text
    }

    private func send(path: String, type: String, body: Data) async throws -> Data {
        try requireRemoteAccess()
        let config = try HotelSpeechService.configured()
        let url = config.baseURL.appendingPathComponent(path)
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue(type, forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer " + config.token, forHTTPHeaderField: "Authorization")
        // Daytona's preview proxy consumes Authorization before forwarding the request.
        request.setValue("Bearer " + config.token, forHTTPHeaderField: "X-BellBot-Authorization")
        request.httpBody = body
        request.timeoutInterval = 90
        let options = URLSessionConfiguration.ephemeral
        options.httpShouldSetCookies = false
        options.urlCredentialStorage = nil
        options.urlCache = nil
        let session = URLSession(configuration: options, delegate: SpeechRedirectPolicy(), delegateQueue: nil)
        requestSession = session
        defer {
            session.finishTasksAndInvalidate()
            if requestSession === session { requestSession = nil }
        }
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse, http.url == url else { throw VoiceError.configuration }
        guard http.statusCode == 200 else { throw VoiceError.unavailable(http.statusCode) }
        return data
    }
}
