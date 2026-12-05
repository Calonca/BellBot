import AVFoundation
import Foundation

enum TurnChange: Equatable {
    case none
    case speechStarted(bargeIn: Bool)
    case endpoint
    case resumed
}

/// Who may open a turn. The always-on microphone hears the whole lobby; a turn starts only when the
/// speech is close (loud enough) and, while the kiosk camera is watching, a face is in front of it.
/// Words after the start are not gated, so a guest's quieter end of a sentence still counts.
@MainActor
enum SpeechGate {
    /// The kiosk camera's presence: true or false while it watches, nil when it cannot (no gate then).
    static var facePresent: Bool?
    /// Minimum RMS for the frames that open a turn. ~0.015 is a guest at arm's length speaking normally;
    /// someone across the room lands well under it. `defaults write … BellBotSpeechOnsetLevel -float 0.01` tunes it.
    static var onsetLevel: Float {
        let set = UserDefaults.standard.float(forKey: "BellBotSpeechOnsetLevel")
        return set > 0 ? set : 0.015
    }
    static func mayOpenTurn(level: Float) -> Bool {
        level >= onsetLevel && facePresent != false
    }
}

/// Energy gate with an adaptive floor, so a quiet room and a busy lobby both work.
struct EnergyVoiceDetector {
    private(set) var floor: Float = 0.005
    var ratio: Float = 2.8
    var minimum: Float = 0.0035

    mutating func reset() { floor = 0.005 }

    /// The floor falls quickly towards a quieter room and rises slowly towards speech, so a long
    /// answer does not lift it above the guest's next, quieter words.
    mutating func isVoiced(level: Float, multiplier: Float = 1) -> Bool {
        let voiced = level > max(minimum, floor * ratio * multiplier)
        floor += (min(level, 0.08) - floor) * (voiced ? 0.0008 : 0.05)
        floor = max(floor, 0.0012)
        return voiced
    }
}

/// Decides when the guest has finished a turn, and when they only paused.
///
/// 400 ms of silence ends the turn: long enough not to cut a sentence at its comma, short enough to
/// feel like a person listening. Silenced turns stay resumable for a grace window, because a guest
/// who draws breath mid-thought must not be sent twice.
struct TurnGate {
    var endpointSilence: TimeInterval = 0.4
    var minimumVoiced: TimeInterval = 0.12
    var bargeInVoiced: TimeInterval = 0.3

    private(set) var hasSpeech = false
    private(set) var ended = false
    private var voiced: TimeInterval = 0
    private var silent: TimeInterval = 0

    mutating func reset() {
        hasSpeech = false
        ended = false
        voiced = 0
        silent = 0
    }

    mutating func advance(voiced isVoiced: Bool, step: TimeInterval, playing: Bool) -> TurnChange {
        if isVoiced {
            voiced += step
            silent = 0
            if ended {
                ended = false
                hasSpeech = true
                voiced = 0
                return .resumed
            }
            if !hasSpeech, voiced >= (playing ? bargeInVoiced : minimumVoiced) {
                hasSpeech = true
                voiced = 0
                return .speechStarted(bargeIn: playing)
            }
            return .none
        }
        voiced = 0
        guard hasSpeech else { return .none }
        silent += step
        guard !ended, silent >= endpointSilence else { return .none }
        ended = true
        return .endpoint
    }
}

/// 16-bit mono PCM in a WAVE container: what `OfflineSpeech` reads and what the hotel service accepts.
enum PulseCodeWave {
    static func data(_ samples: [Float], sampleRate: Int) -> Data {
        var data = Data(capacity: 44 + samples.count * 2)
        func put(_ value: UInt32) {
            var little = value.littleEndian
            withUnsafeBytes(of: &little) { data.append(contentsOf: $0) }
        }
        func put16(_ value: UInt16) {
            var little = value.littleEndian
            withUnsafeBytes(of: &little) { data.append(contentsOf: $0) }
        }
        let bytes = UInt32(samples.count * 2)
        data.append(contentsOf: Array("RIFF".utf8))
        put(36 + bytes)
        data.append(contentsOf: Array("WAVEfmt ".utf8))
        put(16)
        put16(1)
        put16(1)
        put(UInt32(sampleRate))
        put(UInt32(sampleRate * 2))
        put16(2)
        put16(16)
        data.append(contentsOf: Array("data".utf8))
        put(bytes)
        for sample in samples {
            let finite = sample.isFinite ? max(-1, min(1, sample)) : 0
            put16(UInt16(bitPattern: Int16(finite * 32_767)))
        }
        return data
    }
}

/// One NSLog line per conversation turn, for the live on-device protocol in
/// `docs/live-voice-test.md`. Off unless the launched app carries `BELLBOT_VOICE_TRACE=1`, so an
/// ordinary build pays nothing and a live test needs no Instruments session.
///
/// `start` is on the session's own clock. `end` is how long the guest spoke before the endpoint.
/// `silence`, `transcribe`, `answer` and `lastAudio` are all milliseconds after that endpoint, which
/// is the moment the guest stopped talking and therefore the only wait they can feel.
struct VoiceTrace {
    /// On unless BELLBOT_VOICE_TRACE=0: each turn is one line in the system log and in Documents/voice-trace.log.
    static let enabled = ProcessInfo.processInfo.environment["BELLBOT_VOICE_TRACE"] != "0"
    /// Captured once, so `start` reads as milliseconds on the session's clock.
    private static let origin = ProcessInfo.processInfo.systemUptime
    static let format = "BellBot voice turn id=%@ start=%ldms end=%ldms silence=%ldms transcribe=%ldms answer=%ldms lastAudio=%ldms clauses=%ld interrupted=%@ clause=%ld peak=%.3f voiced=%.2f text=%@"

    private(set) var id = UUID()
    private var start: TimeInterval = 0
    private var endpoint: TimeInterval?
    private var lastVoiced: TimeInterval?
    private var transcription: TimeInterval?
    private var firstAudio: TimeInterval?
    private var lastAudio: TimeInterval?
    private var clauses = 0
    private var interrupted = false
    private var interruptedClause = 0
    private var peak: Float = 0
    private var frames = 0
    private var voicedFrames = 0
    private var text = ""
    private var logged = false

    init() {}

    mutating func begin(at now: TimeInterval) {
        self = VoiceTrace()
        start = now
    }

    mutating func frame(level: Float, voiced: Bool, at now: TimeInterval) {
        peak = max(peak, level)
        frames += 1
        if voiced {
            voicedFrames += 1
            lastVoiced = now
        }
    }

    mutating func heardEndpoint(at now: TimeInterval) {
        if endpoint == nil { endpoint = now }
    }

    /// The guest only paused inside the grace window: the turn is still the same turn. The abandoned
    /// read logs its own line first; the answer that follows has to log one too.
    mutating func heardResume() {
        endpoint = nil
        logged = false
    }

    mutating func transcribed(_ text: String, at now: TimeInterval) {
        self.text = text
        transcription = now
    }

    mutating func speakPlanned(clauses count: Int) { clauses = count }

    mutating func playedClause(at now: TimeInterval) {
        if firstAudio == nil { firstAudio = now }
        lastAudio = now
    }

    mutating func interrupted(atClause clause: Int) {
        interrupted = true
        interruptedClause = clause
    }

    mutating func flush() {
        guard !logged else { return }
        logged = true
        // A turn nobody spoke into has no endpoint and no transcript, only a level: it is still
        // worth one line, because that is what the room's noise looks like.
        guard Self.enabled, frames > 0 || endpoint != nil || firstAudio != nil else { return }
        // Locals, so no closure below can be read as capturing a mutating self.
        let base = start
        let end = endpoint
        let voicedAt = lastVoiced
        let transcribedAt = transcription
        let firstAt = firstAudio
        let lastAt = lastAudio
        let line = String(format: Self.format, id.uuidString,
              Int((base - Self.origin) * 1_000),
              end.map { Int(($0 - base) * 1_000) } ?? -1,
              (end.flatMap { edge in voicedAt.map { edge - $0 } }).map { Int($0 * 1_000) } ?? -1,
              (end.flatMap { edge in transcribedAt.map { $0 - edge } }).map { Int($0 * 1_000) } ?? -1,
              (end.flatMap { edge in firstAt.map { $0 - edge } }).map { Int($0 * 1_000) } ?? -1,
              (end.flatMap { edge in lastAt.map { $0 - edge } }).map { Int($0 * 1_000) } ?? -1,
              clauses,
              interrupted ? "yes" : "no",
              interruptedClause,
              peak,
              frames > 0 ? Float(voicedFrames) / Float(frames) : 0,
              text.isEmpty ? "—" : text)
        NSLog("%@", line)
        Self.append("\(Date()) " + line + "\n")
    }

    private static func append(_ line: String) {
        let url = URL.documentsDirectory.appendingPathComponent("voice-trace.log")
        if let handle = try? FileHandle(forWritingTo: url) {
            handle.seekToEndOfFile(); handle.write(Data(line.utf8)); try? handle.close()
        } else {
            try? Data(line.utf8).write(to: url)
        }
    }
}

/// Carries the microphone's samples from the audio thread to the main actor. The tap only appends;
/// nothing on the audio thread touches view state, so a slow frame cannot cause a dropout.
private final class MicrophoneQueue: @unchecked Sendable {
    private let lock = NSLock()
    private var pending: [Float] = []
    private let converter: AVAudioConverter
    private let target: AVAudioFormat
    private let limit: Int

    init?(from format: AVAudioFormat, to target: AVAudioFormat, limit: Int) {
        guard let converter = AVAudioConverter(from: format, to: target) else { return nil }
        self.converter = converter
        self.target = target
        self.limit = limit
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        guard buffer.frameLength > 0 else { return }
        let capacity = Double(buffer.frameLength) * target.sampleRate / buffer.format.sampleRate + 64
        guard let output = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: AVAudioFrameCount(capacity)) else { return }
        var supplied = false
        var error: NSError?
        let status = converter.convert(to: output, error: &error) { _, state in
            if supplied {
                state.pointee = .noDataNow
                return nil
            }
            supplied = true
            state.pointee = .haveData
            return buffer
        }
        guard status != .error, output.frameLength > 0, let channel = output.floatChannelData?[0] else { return }
        let samples = UnsafeBufferPointer(start: channel, count: Int(output.frameLength))
        lock.lock()
        pending.append(contentsOf: samples)
        if pending.count > limit { pending.removeFirst(pending.count - limit) }
        lock.unlock()
    }

    func drain() -> [Float] {
        lock.lock()
        defer { lock.unlock() }
        let samples = pending
        pending.removeAll(keepingCapacity: true)
        return samples
    }
}

/// The audio plane for the guest's conversation: one engine holds the microphone and the speaker open
/// together, under the system's voice processing, so the robot hears the guest while it talks and can
/// stop the moment the guest takes the floor.
@MainActor
final class ConversationAudioPlane {
    /// Reply audio, one clause at a time. `nil` means the clause had no voice to play.
    typealias Synthesizer = (String) async throws -> (samples: [Float], sampleRate: Int)?

    /// A voice that only speaks (the check-in prompts) never opens the microphone: iOS gives an app one
    /// echo-cancelled input, and the conversation's voice needs it.
    var listens = true
    /// The conversation's engine starts once and keeps running: with the 8B resident, iOS refuses to start a
    /// fresh audio engine (avfaudio 'nope'), so stop and idle only reset the turn, never the engine.
    var keepAlive = false
    var onSpeechStarted: ((Bool) -> Void)?
    var onEndpoint: (() -> Void)?
    var onResumed: (() -> Void)?
    var onLevel: ((Float) -> Void)?
    /// BellBot's own voice level (0…1), about 30 times a second while it plays: the page's mouth follows it.
    var onSpeechLevel: ((Float) -> Void)?
    /// Five seconds in and nothing said: the microphone stays open and the screen only shows that we wait.
    var onStandby: (() -> Void)?
    /// The turn was opened but nothing was ever said, and the standby window ran out.
    var onSilence: (() -> Void)?

    private(set) var isRunning = false
    private(set) var isCapturing = false
    private(set) var isSpeaking = false

    private var engine = AVAudioEngine()
    private var player = AVAudioPlayerNode()
    private var queue: MicrophoneQueue?
    private var attached = false
    private var tapped = false
    private var drain: Task<Void, Never>?

    private var gate = TurnGate()
    private var detector = EnergyVoiceDetector()
    private var frames: [Float] = []
    private var preRoll: [Float] = []
    private var partial: [Float] = []
    private var gateUntil: TimeInterval = 0
    private var idleUntil: TimeInterval?
    private var lastLevel: TimeInterval = 0
    private var captureBegan: TimeInterval = 0
    private var standbyUntil: TimeInterval?
    private var heardEnd = false
    /// The one NSLog line this turn will print, if BELLBOT_VOICE_TRACE is on.
    private var trace = VoiceTrace()
    private var guestTookFloor = false
    private var nudging = false
    private var playID = 0
    private var playbackFinish: ((Bool) -> Void)?
    private var routeObserver: Task<Void, Never>?

    static let sampleRate = 16_000
    private static let gateAfterPlayback = 0.6
    private static let preRollSeconds = 1.0
    private static let maximumTurn = 30.0
    private static let idleTimeout = 5.0
    private static let standbyAfter = 5.0
    private static let standbyLimit = 55.0

    // MARK: Lifecycle

    func start() throws {
        // A reply played before the guest allowed the microphone left no tap behind, and voice
        // processing can only be switched on while the engine is stopped.
        if listens, isRunning, !tapped, AVAudioApplication.shared.recordPermission == .granted { stop(force: true) }
        // The app has one audio session and two voices: one that deactivated it halts this engine's I/O while
        // isRunning still says yes. Rebuild instead of trusting it (starting it again fails with 'nope').
        if isRunning, !engine.isRunning { stop() }
        guard !isRunning else {
            hold()
            return
        }
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .voiceChat,
                                options: [.defaultToSpeaker, .allowBluetooth, .duckOthers])
        try session.setActive(true)
        // Voice processing must be on before the input format is read: enabling it swaps the node's
        // format for the one the echo canceller uses. Without it the robot hears itself.
        if listens, AVAudioApplication.shared.recordPermission == .granted, !tapped {
            // Switching voice processing on rewires the engine's I/O; on an engine that already played a
            // reply it raises an Objective-C exception that aborts the app. Start from a fresh engine and
            // enable it before anything else is connected.
            if attached {
                engine = AVAudioEngine()
                player = AVAudioPlayerNode()
                attached = false
                routedFormat = nil
            }
            let node = engine.inputNode
            // Without echo cancellation the guest is still heard; only interruption suffers, because
            // the robot's own voice comes back through the microphone.
            let hasInput = node.inputFormat(forBus: 0).channelCount > 0
            tapped = hasInput && (installTap(on: node, voiceProcessing: true) || installTap(on: node, voiceProcessing: false))
        }
        if !attached {
            engine.attach(player)
            engine.connect(player, to: engine.mainMixerNode, format: nil)
            attached = true
        }
        engine.prepare()
        do {
            try engine.start()
        } catch {
            let session = AVAudioSession.sharedInstance()
            let route = session.currentRoute.outputs.map(\.portType.rawValue).joined(separator: ",")
            HybridBridge.logFailure("audio.engineStart category=\(session.category.rawValue) mode=\(session.mode.rawValue) otherAudio=\(session.isOtherAudioPlaying) route=\(route) inputs=\(session.currentRoute.inputs.count) listens=\(listens)", error)
            // A voice-processing engine that will not start (a reply's rewiring, a route change, memory held by
            // the local model): rebuild it plainly and try once more, so the guest is still heard and answered.
            if tapped { engine.inputNode.removeTap(onBus: 0) }
            tapped = false
            engine = AVAudioEngine()
            player = AVAudioPlayerNode()
            attached = false
            routedFormat = nil
            if listens, AVAudioApplication.shared.recordPermission == .granted {
                let node = engine.inputNode
                tapped = node.inputFormat(forBus: 0).channelCount > 0 && installTap(on: node, voiceProcessing: false)
            }
            engine.attach(player)
            engine.connect(player, to: engine.mainMixerNode, format: nil)
            attached = true
            engine.prepare()
            try engine.start()
        }
        isRunning = true
        startDrain()
        watchRouteChanges()
        hold()
    }

    private func installTap(on node: AVAudioInputNode, voiceProcessing: Bool) -> Bool {
        do {
            if voiceProcessing { try node.setVoiceProcessingEnabled(true) }
            let format = node.outputFormat(forBus: 0)
            guard format.sampleRate > 0, format.channelCount > 0,
                  let target = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Double(Self.sampleRate),
                                             channels: 1, interleaved: false),
                  let queue = MicrophoneQueue(from: format, to: target, limit: Self.sampleRate * 40) else {
                return false
            }
            self.queue = queue
            node.installTap(onBus: 0, bufferSize: 1_024, format: format) { buffer, _ in queue.append(buffer) }
            return true
        } catch {
            return false
        }
    }

    /// A route change stops and reconfigures the engine by itself; a playback waiting on a buffer that
    /// will never play would hold the turn for ever.
    private func watchRouteChanges() {
        guard routeObserver == nil else { return }
        let changes = NotificationCenter.default.notifications(named: .AVAudioEngineConfigurationChange, object: engine)
        routeObserver = Task { [weak self] in
            for await _ in changes {
                guard let self else { return }
                self.stopSpeaking()
                if self.isRunning, !self.engine.isRunning { try? self.engine.start() }
            }
        }
    }

    func stop(force: Bool = false) {
        if !force, keepAlive, isRunning, engine.isRunning {
            suspend()
            idleUntil = nil
            return
        }
        trace.flush()
        if tapped { engine.inputNode.removeTap(onBus: 0) }
        tapped = false
        queue = nil
        drain?.cancel()
        drain = nil
        routeObserver?.cancel()
        routeObserver = nil
        playID += 1
        player.stop()
        finishPlayback(false)
        if engine.isRunning { engine.stop() }
        routedFormat = nil
        isRunning = false
        isCapturing = false
        isSpeaking = false
        frames = []
        preRoll = []
        partial = []
        idleUntil = nil
        // The session stays active: the app's other voice may be using it, and deactivating it under a running
        // engine is what made the next reply fail with avfaudio 'nope'.
    }

    /// Ends the turn's audio but keeps the engine for a moment, so the next turn does not pay the
    /// session setup again.
    func suspend() {
        trace.flush()
        isCapturing = false
        guestTookFloor = false
        frames = []
        preRoll = []
        heardEnd = false
        standbyUntil = nil
        gate.reset()
        stopSpeaking()
        idleUntil = ProcessInfo.processInfo.systemUptime + 2
    }

    // MARK: The turn

    func beginTurn() throws {
        try start()
        if !tapped, AVAudioApplication.shared.recordPermission == .granted {
            stop(force: true)
            try start()
        }
        guard tapped else {
            throw AVAudioApplication.shared.recordPermission == .granted ? VoiceError.recording : VoiceError.microphone
        }
        frames = []
        preRoll = []
        partial = []
        gate.reset()
        detector.reset()
        heardEnd = false
        gateUntil = 0
        standbyUntil = nil
        captureBegan = ProcessInfo.processInfo.systemUptime
        trace.begin(at: captureBegan)
        isCapturing = true
        idleUntil = ProcessInfo.processInfo.systemUptime + Self.maximumTurn + 10
    }

    /// Keeps the microphone open after a reply, on the same sixty-second abandon a standby turn gets.
    func holdStandby() {
        isCapturing = false
        frames = []
        heardEnd = false
        gate.reset()
        let now = ProcessInfo.processInfo.systemUptime
        standbyUntil = now + Self.standbyLimit
        idleUntil = now + Self.standbyLimit + 10
    }

    /// Snapshots the turn so far as a 16 kHz mono WAV. Capture continues, so a guest who only drew
    /// breath can still take the turn back inside the resume window.
    func endTurn() -> URL? {
        guard !frames.isEmpty else { return nil }
        let data = PulseCodeWave.data(frames, sampleRate: Self.sampleRate)
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".wav")
        do {
            try data.write(to: url, options: .atomic)
            return url
        } catch {
            return nil
        }
    }

    /// The turn so far (16 kHz mono), for live captions while the guest is still talking.
    func turnSamples() -> [Float]? { isCapturing && !frames.isEmpty ? frames : nil }

    /// The transcript the turn produced, so the trace can carry it on the same line.
    func recordTranscript(_ text: String) {
        trace.transcribed(text, at: ProcessInfo.processInfo.systemUptime)
    }

    func cancelTurn() {
        isCapturing = false
        frames = []
        preRoll = []
        gate.reset()
        heardEnd = false
        standbyUntil = nil
    }

    // MARK: Speaking

    /// Speaks the clauses in order, synthesizing the next while the current one plays.
    /// Returns true when the guest took the floor back, false when the reply finished or was stopped.
    func speak(clauses: [String], synthesize: @escaping Synthesizer) async throws -> Bool {
        guestTookFloor = false
        // A cold voice can take longer to synthesize than the idle window: do not stop the engine
        // under the first clause.
        idleUntil = ProcessInfo.processInfo.systemUptime + Self.maximumTurn + Self.idleTimeout
        let spoken = clauses.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        guard !spoken.isEmpty else { return false }
        trace.speakPlanned(clauses: spoken.count)
        defer { trace.flush() }
        var next = Task { try await synthesize(spoken[0]) }
        defer { next.cancel() }
        var index = 0
        while index < spoken.count {
            let audio: (samples: [Float], sampleRate: Int)?
            do {
                audio = try await next.value
            } catch {
                if Task.isCancelled { return guestTookFloor }
                throw error
            }
            if index + 1 < spoken.count {
                let clause = spoken[index + 1]
                next = Task { try await synthesize(clause) }
            }
            if let audio, !audio.samples.isEmpty {
                let finished = try await play(audio.samples, sampleRate: audio.sampleRate)
                trace.playedClause(at: ProcessInfo.processInfo.systemUptime)
                if !finished {
                    trace.interrupted(atClause: index + 1)
                    return guestTookFloor
                }
            }
            index += 1
        }
        return guestTookFloor
    }

    /// One line of the dead-air nudge. It does not open a turn: the state stays on standby and the
    /// gate ignores its own audio, so it can never come back as speech.
    func nudge(clauses: [String], synthesize: @escaping Synthesizer) async throws {
        nudging = true
        defer {
            nudging = false
            // The nudge must not shorten the standby deadline it was spoken inside.
            if standbyUntil != nil { idleUntil = ProcessInfo.processInfo.systemUptime + Self.standbyLimit + 10 }
        }
        _ = try await speak(clauses: clauses, synthesize: synthesize)
    }

    func stopSpeaking() {
        guard isSpeaking || playbackFinish != nil else { return }
        playID += 1
        player.stop()
        finishPlayback(false)
        // The guest has the floor: their own voice must not be damped by the post-playback gate.
        gateUntil = 0
    }

    private func play(_ samples: [Float], sampleRate: Int) async throws -> Bool {
        if !isRunning { try start() }
        guard let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Double(sampleRate),
                                         channels: 1, interleaved: false),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)),
              let channel = buffer.floatChannelData?[0] else { return false }
        var peak: Float = 0
        for (index, sample) in samples.enumerated() {
            let finite = sample.isFinite ? max(-1, min(1, sample)) : 0
            peak = max(peak, abs(finite))
            channel[index] = finite
        }
        guard peak > 0 else { return true }
        buffer.frameLength = AVAudioFrameCount(samples.count)
        finishPlayback(false)
        do {
            try route(format)
        } catch {
            HybridBridge.logFailure("audio.route", error)
            // The engine stopped under the reply (rewiring with echo cancellation on): restart the plane once.
            stop(force: true)
            try start()
            try route(format)
        }
        player.stop()
        playID += 1
        let id = playID
        isSpeaking = true
        idleUntil = ProcessInfo.processInfo.systemUptime + Self.idleTimeout + 30
        meterSpeech(samples, sampleRate: sampleRate, id: id)
        return await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
            playbackFinish = { finished in continuation.resume(returning: finished) }
            player.scheduleBuffer(buffer, at: nil, options: [], completionCallbackType: .dataPlayedBack) { [weak self] _ in
                Task { @MainActor in self?.finishPlayback(true, id: id) }
            }
            player.play()
        }
    }

    /// Connects the player for this buffer's format, only when it changed: rewiring a running
    /// voice-processing engine can stop it.
    private func route(_ format: AVAudioFormat) throws {
        if routedFormat != format || !engine.isRunning {
            engine.disconnectNodeOutput(player)
            engine.connect(player, to: engine.mainMixerNode, format: format)
            routedFormat = format
        }
        if !engine.isRunning {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetooth, .duckOthers])
            try session.setActive(true)
            try engine.start()
        }
    }
    private var routedFormat: AVAudioFormat?
    /// Plays the clip's loudness envelope (33 ms windows) alongside the audio, for the face's lip sync.
    private func meterSpeech(_ samples: [Float], sampleRate: Int, id: Int) {
        guard onSpeechLevel != nil else { return }
        let window = max(1, sampleRate / 30)
        var envelope: [Float] = []
        envelope.reserveCapacity(samples.count / window + 1)
        var index = 0
        while index < samples.count {
            let end = min(samples.count, index + window)
            var sum: Float = 0
            for sample in samples[index..<end] { sum += sample * sample }
            envelope.append(min(1, (sum / Float(end - index)).squareRoot() * 5))
            index = end
        }
        let start = ProcessInfo.processInfo.systemUptime
        Task { @MainActor [weak self] in
            while let self, self.playID == id, self.isSpeaking {
                let frame = Int((ProcessInfo.processInfo.systemUptime - start) * 30)
                guard frame < envelope.count else { break }
                self.onSpeechLevel?(envelope[frame])
                try? await Task.sleep(for: .milliseconds(33))
            }
            self?.onSpeechLevel?(0)
        }
    }

    private func finishPlayback(_ finished: Bool, id: Int? = nil) {
        // Stopping the player also calls the buffer's completion: only the current buffer may end it.
        if let id, id != playID { return }
        isSpeaking = false
        gateUntil = ProcessInfo.processInfo.systemUptime + Self.gateAfterPlayback
        guard let resume = playbackFinish else { return }
        playbackFinish = nil
        resume(finished)
    }

    // MARK: Listening

    private func startDrain() {
        guard drain == nil else { return }
        drain = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(40))
                guard let self, self.isRunning else { return }
                self.read()
            }
        }
    }

    private func read() {
        let now = ProcessInfo.processInfo.systemUptime
        if let idleUntil, !isCapturing, !isSpeaking, now > idleUntil {
            if keepAlive { self.idleUntil = nil } else { stop(); return }
        }
        // A capture nobody spoke into is not a turn: it drops back to standby, microphone still open,
        // because a noise-only recording reads back as a word and the router would answer it. A barge-in
        // only begins from detected speech, so `hasSpeech` is already true there.
        if isCapturing, !gate.hasSpeech, now - captureBegan > Self.standbyAfter {
            cancelTurn()
            standbyUntil = now + Self.standbyLimit
            idleUntil = standbyUntil.map { $0 + 10 }
            onStandby?()
        }
        // Sixty seconds of dead air: the microphone goes cold, with no goodbye.
        if let deadline = standbyUntil, !isCapturing, !isSpeaking, now > deadline {
            standbyUntil = nil
            onSilence?()
            stop()
            return
        }
        let drained = queue?.drain() ?? []
        guard !drained.isEmpty else { return }
        var samples = partial
        samples.append(contentsOf: drained)
        partial = []
        let size = Int(Double(Self.sampleRate) * 0.02)
        var index = 0
        while index + size <= samples.count {
            frame(Array(samples[index..<(index + size)]), now: now)
            index += size
        }
        if index < samples.count { partial = Array(samples[index...]) }
    }

    private func frame(_ samples: [Float], now: TimeInterval) {
        var sum: Float = 0
        for sample in samples { sum += sample * sample }
        let level = (sum / Float(samples.count)).squareRoot()
        if now - lastLevel >= 0.05 {
            lastLevel = now
            onLevel?(min(1, level * 14))
        }
        let gated = now < gateUntil
        let heard = detector.isVoiced(level: level, multiplier: gated ? 3 : 1)
        // Before a turn has speech, only close speech with a face in view may open it (SpeechGate).
        let voiced = heard && (gate.hasSpeech || SpeechGate.mayOpenTurn(level: level))
        trace.frame(level: level, voiced: voiced, at: now)
        append(samples)
        let playing = isSpeaking
        // The nudge is the robot's own voice: it must never look like the guest taking the floor.
        guard !nudging else { return }
        switch gate.advance(voiced: voiced, step: Double(samples.count) / Double(Self.sampleRate), playing: playing) {
        case .speechStarted(let bargeIn):
            if bargeIn {
                guestTookFloor = true
                stopSpeaking()
            }
            beginCapture(keeping: preRoll)
            onSpeechStarted?(bargeIn)
        case .endpoint:
            guard !heardEnd else { return }
            heardEnd = true
            trace.heardEndpoint(at: now)
            onEndpoint?()
        case .resumed:
            heardEnd = false
            trace.heardResume()
            idleUntil = ProcessInfo.processInfo.systemUptime + Self.maximumTurn + 10
            onResumed?()
        case .none:
            break
        }
    }

    private func append(_ samples: [Float]) {
        if isCapturing {
            frames.append(contentsOf: samples)
            if Double(frames.count) >= Self.maximumTurn * Double(Self.sampleRate) {
                isCapturing = false
                // The frame cap only ends a turn that was actually spoken; silence is left to the
                // five-second rule in `read()`, which has already fired by now.
                if !heardEnd, gate.hasSpeech {
                    heardEnd = true
                    onEndpoint?()
                }
            }
        } else {
            preRoll.append(contentsOf: samples)
            let limit = Int(Self.preRollSeconds * Double(Self.sampleRate))
            if preRoll.count > limit { preRoll.removeFirst(preRoll.count - limit) }
        }
    }

    private func beginCapture(keeping seed: [Float]) {
        guard !isCapturing else { return }
        frames = seed
        preRoll = []
        heardEnd = false
        standbyUntil = nil
        captureBegan = ProcessInfo.processInfo.systemUptime
        isCapturing = true
        idleUntil = ProcessInfo.processInfo.systemUptime + Self.maximumTurn + 10
    }

    private func hold() {
        idleUntil = ProcessInfo.processInfo.systemUptime + Self.idleTimeout
    }
}
