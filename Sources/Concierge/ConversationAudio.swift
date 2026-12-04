import AVFoundation
import Foundation

enum TurnChange: Equatable {
    case none
    case speechStarted(bargeIn: Bool)
    case endpoint
    case resumed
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

/// 16-bit mono PCM in a WAVE container: what Whisper reads and what the hotel service accepts.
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

    var onSpeechStarted: ((Bool) -> Void)?
    var onEndpoint: (() -> Void)?
    var onResumed: (() -> Void)?
    var onLevel: ((Float) -> Void)?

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
    private var heardEnd = false
    private var guestTookFloor = false
    private var playID = 0
    private var playbackFinish: ((Bool) -> Void)?
    private var routeObserver: Task<Void, Never>?

    static let sampleRate = 16_000
    private static let gateAfterPlayback = 0.6
    private static let preRollSeconds = 1.0
    private static let maximumTurn = 30.0
    private static let idleTimeout = 5.0

    // MARK: Lifecycle

    func start() throws {
        // A reply played before the guest allowed the microphone left no tap behind, and voice
        // processing can only be switched on while the engine is stopped.
        if isRunning, !tapped, AVAudioApplication.shared.recordPermission == .granted { stop() }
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
        if AVAudioApplication.shared.recordPermission == .granted, !tapped {
            // Switching voice processing on rewires the engine's I/O; on an engine that already played a
            // reply it raises an Objective-C exception that aborts the app. Start from a fresh engine and
            // enable it before anything else is connected.
            if attached {
                engine = AVAudioEngine()
                player = AVAudioPlayerNode()
                attached = false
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
        try engine.start()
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

    func stop() {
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
        isRunning = false
        isCapturing = false
        isSpeaking = false
        frames = []
        preRoll = []
        partial = []
        idleUntil = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    /// Ends the turn's audio but keeps the engine for a moment, so the next turn does not pay the
    /// session setup again.
    func suspend() {
        isCapturing = false
        guestTookFloor = false
        frames = []
        preRoll = []
        heardEnd = false
        gate.reset()
        stopSpeaking()
        idleUntil = ProcessInfo.processInfo.systemUptime + 2
    }

    // MARK: The turn

    func beginTurn() throws {
        try start()
        guard tapped else { throw VoiceError.microphone }
        frames = []
        preRoll = []
        partial = []
        gate.reset()
        detector.reset()
        heardEnd = false
        gateUntil = 0
        isCapturing = true
        idleUntil = ProcessInfo.processInfo.systemUptime + Self.maximumTurn + 10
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

    func cancelTurn() {
        isCapturing = false
        frames = []
        preRoll = []
        gate.reset()
        heardEnd = false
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
                if !finished { return guestTookFloor }
            }
            index += 1
        }
        return guestTookFloor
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
        engine.disconnectNodeOutput(player)
        engine.connect(player, to: engine.mainMixerNode, format: format)
        if !engine.isRunning { try engine.start() }
        player.stop()
        playID += 1
        let id = playID
        isSpeaking = true
        idleUntil = ProcessInfo.processInfo.systemUptime + Self.idleTimeout + 30
        return await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
            playbackFinish = { finished in continuation.resume(returning: finished) }
            player.scheduleBuffer(buffer, at: nil, options: [], completionCallbackType: .dataPlayedBack) { [weak self] _ in
                Task { @MainActor in self?.finishPlayback(true, id: id) }
            }
            player.play()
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
        let voiced = detector.isVoiced(level: level, multiplier: gated ? 3 : 1)
        append(samples)
        let playing = isSpeaking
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
            onEndpoint?()
        case .resumed:
            heardEnd = false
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
                if !heardEnd {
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
        isCapturing = true
        idleUntil = ProcessInfo.processInfo.systemUptime + Self.maximumTurn + 10
    }

    private func hold() {
        idleUntil = ProcessInfo.processInfo.systemUptime + Self.idleTimeout
    }
}
