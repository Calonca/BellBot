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
    enum State { case idle, recording, recorded, transcribing, preparingSpeech, speaking }
    @Published private(set) var state = State.idle
    @Published var useHotelSpeech = false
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
    private var kokoroPlayer: VoiceBenchPlayer?
    private var kokoroPreparation: Task<SynthesisOutput?, Error>?
    private var requestSession: URLSession?
    private var attempt = UUID()
    private var audioIsActive = false
    private var interruptionObserver: AnyCancellable?

    override init() {
        super.init()
        interruptionObserver = NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] notification in
                guard let self, self.audioIsActive || self.state == .preparingSpeech || self.kokoroPlayer?.isPlaying == true,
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
        guard state == .recording || state == .recorded, let url = recordingURL else { throw VoiceError.recording }
        endCapture()
        state = .transcribing
        let current = attempt
        defer { if current == attempt { stop() } }
        let text: String
        if recordingUsesHotelSpeech {
            let data = try Data(contentsOf: url)
            discardRecording()
            guard data.count > 44 else { throw VoiceError.empty }
            text = try await transcribe(data)
        } else {
            text = try await OfflineSpeech.transcribe(url)
        }
        guard current == attempt, !Task.isCancelled else { throw CancellationError() }
        #if BELLBOT_TEST_GUEST
        if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { journey?.record(.transcriptReady) }
        #endif
        return text
    }

    func speak(_ text: String, replyID: UUID? = nil) async throws {
        stop()
        #if BELLBOT_TEST_GUEST
        playingTranscriptReply = replyID != nil && replyID == transcriptReply
        #endif
        let current = attempt
        state = .preparingSpeech
        do {
            let data: Data?
            if useHotelSpeech {
                data = try await synthesize(text)
            } else {
                let preparation = Task { try await VoiceBenchWorker.guestVoice.synthesizeGuestReply(text) }
                kokoroPreparation = preparation
                let output = try? await withTaskCancellationHandler {
                    try await preparation.value
                } onCancel: {
                    preparation.cancel()
                }
                guard current == attempt, !Task.isCancelled else { throw CancellationError() }
                kokoroPreparation = nil
                if let output {
                    let playback = VoiceBenchPlayer()
                    kokoroPlayer = playback
                    try playback.play(output.samples, sampleRate: output.sampleRate) { [weak self] in
                        guard let self, self.attempt == current else { return }
                        NSLog("BellBot Kokoro playback completed")
                        #if BELLBOT_TEST_GUEST
                        if self.playingTranscriptReply { self.journey?.record(.replyPlaybackFinished) }
                        #endif
                        self.stop()
                    }
                    state = .speaking
                    return
                }
                data = nil
            }
            guard current == attempt, !Task.isCancelled else { throw CancellationError() }
            let audio = AVAudioSession.sharedInstance()
            try audio.setCategory(.playback, mode: .spokenAudio)
            try audio.setActive(true)
            audioIsActive = true
            guard let data else {
                let utterance = try OfflineSpeech.utterance(for: text)
                let synth = AVSpeechSynthesizer()
                synth.usesApplicationAudioSession = true
                synth.delegate = self
                synthesizer = synth
                synth.speak(utterance)
                return
            }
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

    func stop() {
        clearEndpointMonitor()
        attempt = UUID()
        kokoroPreparation?.cancel()
        kokoroPreparation = nil
        kokoroPlayer?.stop()
        kokoroPlayer = nil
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
