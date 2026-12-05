import Foundation

enum VoiceModelID: String, CaseIterable, Sendable {
    case system = "ipad-system"
    case kokoroInt8 = "kokoro-v1.0-int8"
    case kokoroFP32 = "kokoro-v1.0-fp32"
    case chatterboxQ4 = "chatterbox-mtl-q4"
    case chatterboxCommunity = "chatterbox-mtl-q4lm-fp32"
    case qwen3 = "qwen3-tts"
    /// Speech recognition, not a voice: downloaded through the same pinned files and `ModelDownloader`.
    case parakeetUltra = "parakeet-ultra-coreml"
    /// BellBot's German voice (Kokoro has none): Piper thorsten, beside the resident Kokoro voice.
    case piperGerman = "piper-de-thorsten-medium"
}

struct VoiceModelSpec: Identifiable {
    let id: VoiceModelID
    let name: String
    let summary: String
    let computeNote: String
    let voices: [VoiceOption]
    let files: [RemoteFile]
    let makeEngine: (() throws -> VoiceEngine)?
    let unavailableReason: String?

    var isAvailable: Bool { id == .system || makeEngine != nil }
    var totalBytes: Int64 { files.reduce(0) { $0 + $1.size } }
}

enum VoiceModelCatalog {
    /// Apple's closed system voice, for comparison only. BellBot speaks with open-weights voices at runtime, so
    /// this is hidden unless a developer turns it on: launch argument `-BellBotDevSystemVoice YES`.
    static let system = VoiceModelSpec(
        id: .system, name: "iPad system voice (dev only, closed)",
        summary: "Dev comparison only: Apple's closed voice. BellBot never uses it for guests.",
        computeNote: "", voices: [VoiceOption(key: "default", name: "iPad default", languages: Set(VoiceLanguage.allCases))],
        files: [], makeEngine: nil, unavailableReason: nil)

    static let all: [VoiceModelSpec] = [system, kokoroInt8, kokoroFP32, chatterboxQ4, chatterboxCommunity, qwen3]

    /// Off by default; the launch argument `-BellBotDevSystemVoice YES` turns it on for one launch.
    static var systemVoiceAllowed: Bool { UserDefaults.standard.bool(forKey: "BellBotDevSystemVoice") }

    /// What the voice screen offers: the open models, plus the system voice only when a developer allowed it.
    static var choices: [VoiceModelSpec] { all.filter { $0.id != .system || systemVoiceAllowed } }

    /// BellBot's voice on the iPad: Kokoro v1.0 int8, speaker af_heart, on the CPU. It sounds far more natural
    /// than the compact system voice, needs 160 MB (fp32: 372 MB), has no token loop, and keeps all speech on the
    /// iPad. Chatterbox's CPU token loop is too slow for live replies, and Qwen3-TTS has no engine here.
    /// The app downloads it at launch (`GuestVoiceDefault`); until it arrives, replies are text only (no closed voice).
    static let guestDefault = kokoroInt8
    static let guestDefaultVoiceKey = "3" // af_heart (US, female)

    static func spec(_ id: VoiceModelID) -> VoiceModelSpec {
        all.first { $0.id == id }!
    }

    // MARK: Kokoro

    /// Speaker IDs of Kokoro v1.0 in sherpa-onnx's voices.bin (54 voices). Kokoro has no German voice:
    /// for German the English voices read espeak-ng's German phonemes.
    private static let kokoroVoices: [VoiceOption] = {
        let english: Set<VoiceLanguage> = [.en, .de]
        return [
            VoiceOption(key: "3", name: "af_heart (US, female)", languages: english),
            VoiceOption(key: "2", name: "af_bella (US, female)", languages: english),
            VoiceOption(key: "9", name: "af_sarah (US, female)", languages: english),
            VoiceOption(key: "16", name: "am_michael (US, male)", languages: english),
            VoiceOption(key: "15", name: "am_liam (US, male)", languages: english),
            VoiceOption(key: "21", name: "bf_emma (UK, female)", languages: english),
            VoiceOption(key: "26", name: "bm_george (UK, male)", languages: english),
            VoiceOption(key: "30", name: "ff_siwis (French, female)", languages: [.fr]),
            VoiceOption(key: "35", name: "if_sara (Italian, female)", languages: [.it]),
            VoiceOption(key: "36", name: "im_nicola (Italian, male)", languages: [.it]),
        ]
    }()

    private static let kokoroSummary = "Kokoro-82M v1.0 (hexgrad, Apache-2.0) via sherpa-onnx 1.13.8 with espeak-ng (GPL-3.0) for phonemes. One ONNX graph, no token loop: speed is shown as characters per second. EN, FR, IT voices; no German voice (German uses an English voice)."
    private static let kokoroCompute = "Kokoro runs inside sherpa-onnx with 4 threads. Core ML hands supported operators to the Neural Engine or GPU; the int8 model's quantized operators stay on the CPU."

    static let kokoroInt8 = VoiceModelSpec(
        id: .kokoroInt8, name: "Kokoro v1.0 · int8", summary: kokoroSummary, computeNote: kokoroCompute,
        voices: kokoroVoices, files: VoiceModelFiles.kokoroInt8,
        makeEngine: KokoroEngine.runtimeAvailable ? { KokoroEngine(modelFile: "model.int8.onnx") } : nil,
        unavailableReason: KokoroEngine.runtimeAvailable ? nil : runtimeMissing)

    static let kokoroFP32 = VoiceModelSpec(
        id: .kokoroFP32, name: "Kokoro v1.0 · fp32", summary: kokoroSummary, computeNote: kokoroCompute,
        voices: kokoroVoices, files: VoiceModelFiles.kokoroFP32,
        makeEngine: KokoroEngine.runtimeAvailable ? { KokoroEngine(modelFile: "model.onnx") } : nil,
        unavailableReason: KokoroEngine.runtimeAvailable ? nil : runtimeMissing)

    // MARK: Chatterbox

    private static let chatterboxVoices = [
        VoiceOption(key: "default_voice.wav", name: "Built-in reference voice", languages: Set(VoiceLanguage.allCases)),
    ]
    private static let chatterboxCompute = "The token loop (embedding + language model, KV cache kept in ONNX Runtime) always runs on the CPU with 4 threads. Core ML only applies to the speech encoder and the decoder."
    private static let chatterboxQ4Graphs = [
        "embed_tokens": "onnx/embed_tokens.onnx", "speech_encoder": "onnx/speech_encoder.onnx",
        "language_model": "onnx/language_model.onnx", "conditional_decoder": "onnx/conditional_decoder.onnx",
    ]
    private static let chatterboxCommunityGraphs = [
        "embed_tokens": "onnx/embed_tokens.onnx", "speech_encoder": "onnx/speech_encoder.onnx",
        "language_model": "onnx/language_model_q4.onnx", "conditional_decoder": "onnx/conditional_decoder.onnx",
    ]
    private static var chatterboxRuntime: Bool { BBChatterboxRunner.runtimeAvailable() }

    static let chatterboxQ4 = VoiceModelSpec(
        id: .chatterboxQ4, name: "Chatterbox Multilingual · q4",
        summary: "Resemble AI Chatterbox Multilingual (MIT), all four graphs 4-bit (community export, MIT). Greedy token loop with repetition penalty 1.2, no CFG, 24 kHz. Tokens/s counts generated speech tokens (25 per second of audio).",
        computeNote: chatterboxCompute, voices: chatterboxVoices, files: VoiceModelFiles.chatterboxQ4,
        makeEngine: chatterboxRuntime ? { ChatterboxEngine(graphs: chatterboxQ4Graphs) } : nil,
        unavailableReason: chatterboxRuntime ? nil : runtimeMissing)

    static let chatterboxCommunity = VoiceModelSpec(
        id: .chatterboxCommunity, name: "Chatterbox Multilingual · q4 LM + fp32",
        summary: "Official ONNX export (onnx-community, MIT): 4-bit language model with the fp32 embedding, speech encoder and decoder. Larger than the all-q4 build; use it to check whether q4 costs quality.",
        computeNote: chatterboxCompute, voices: chatterboxVoices, files: VoiceModelFiles.chatterboxCommunity,
        makeEngine: chatterboxRuntime ? { ChatterboxEngine(graphs: chatterboxCommunityGraphs) } : nil,
        unavailableReason: chatterboxRuntime ? nil : runtimeMissing)

    // MARK: Qwen3-TTS

    static let qwen3 = VoiceModelSpec(
        id: .qwen3, name: "Qwen3-TTS 0.6B",
        summary: "Qwen3-TTS 12 Hz (Alibaba Qwen, Apache-2.0): talker LM + 15-step code predictor + codec decoder, 10 languages including DE, FR, IT.",
        computeNote: "", voices: [], files: [], makeEngine: nil,
        unavailableReason: "ONNX exports exist (onnx-community, and a mobile int4 build of about 0.8 GB), but nobody has a Swift loop for them: running one means porting the two-level generation loop (talker KV cache, 15-codebook predictor, streaming codec) first. The ready Swift packages use Core ML or MLX and need iOS 18, while this app targets iOS 17.")

    // MARK: German voice

    /// Piper de_DE thorsten medium (Thorsten Müller's dataset, CC0; Piper MIT) in sherpa-onnx's export: a native German
    /// speaker for German replies, where Kokoro would read German with an English voice. Not in `all`: it is not a
    /// voice-screen choice but the German half of the guest voice, downloaded after Kokoro (`GuestVoiceDefault`).
    static let germanVoice = VoiceModelSpec(
        id: .piperGerman, name: "Piper thorsten (German) · medium",
        summary: "Piper VITS de_DE-thorsten-medium (MIT; voice data CC0) via sherpa-onnx, phonemized by espeak-ng from the Kokoro files. 22 kHz.",
        computeNote: "One VITS graph on the CPU, 4 threads.",
        voices: [VoiceOption(key: "0", name: "thorsten (German, male)", languages: [.de])],
        files: VoiceModelFiles.piperGerman,
        makeEngine: KokoroEngine.runtimeAvailable ? {
            PiperEngine(modelFile: "de_DE-thorsten-medium.onnx",
                        espeakData: VoiceBenchStorage.directory(for: .kokoroInt8).appendingPathComponent("espeak-ng-data"))
        } : nil,
        unavailableReason: KokoroEngine.runtimeAvailable ? nil : runtimeMissing)

    // MARK: Speech recognition

    /// What the guest says, on the iPad: Parakeet Ultra (moondream, CC-BY-4.0, a post-training of NVIDIA Parakeet TDT
    /// 0.6B v3) as FluidInference's Core ML build, run by FluidAudio on the Neural Engine. 25 languages, including
    /// DE, FR, IT, and the iPad's only speech-to-text. Not a voice, so it is not in `all`; `ParakeetSpeech` downloads
    /// it at launch, and voice input is unavailable until it is ready.
    static let speechRecognition = VoiceModelSpec(
        id: .parakeetUltra, name: "Parakeet Ultra 0.6B · Core ML",
        summary: "Parakeet Ultra (moondream, CC-BY-4.0) on NVIDIA Parakeet TDT 0.6B v3 (CC-BY-4.0), Core ML build by FluidInference, run by FluidAudio (Apache-2.0).",
        computeNote: "Encoder, decoder and joint on the Neural Engine; the mel preprocessor on the CPU.",
        voices: [], files: VoiceModelFiles.parakeetUltra, makeEngine: nil, unavailableReason: nil)

    private static let runtimeMissing = "This build has no ONNX Runtime / sherpa-onnx. Run scripts/prepare-voice-bench.sh and link the frameworks (src/voice-bench/INTEGRATION.md)."
}
