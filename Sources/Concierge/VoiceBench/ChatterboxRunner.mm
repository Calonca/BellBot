#import "ChatterboxRunner.h"

#include <chrono>
#include <cstring>
#include <exception>
#include <memory>
#include <string>
#include <vector>

#if __has_include(<onnxruntime/onnxruntime_cxx_api.h>)
#define BB_HAS_ORT 1
#include <onnxruntime/onnxruntime_cxx_api.h>
#include <onnxruntime/coreml_provider_factory.h>
#else
#define BB_HAS_ORT 0
#endif

static NSError *BBError(NSString *message) {
    return [NSError errorWithDomain:@"VoiceBench.Chatterbox" code:1
                           userInfo:@{NSLocalizedDescriptionKey: message}];
}

#if BB_HAS_ORT

// Token IDs of the speech vocabulary (T3 config of Chatterbox Multilingual).
static const int64_t kStartSpeech = 6561;
static const int64_t kStopSpeech = 6562;

static Ort::Env &SharedEnv() {
    static Ort::Env env(ORT_LOGGING_LEVEL_WARNING, "voice-bench");
    return env;
}

static double Now() {
    return std::chrono::duration<double>(std::chrono::steady_clock::now().time_since_epoch()).count();
}

static std::vector<std::string> InputNames(Ort::Session &session) {
    Ort::AllocatorWithDefaultOptions allocator;
    std::vector<std::string> names;
    for (size_t i = 0; i < session.GetInputCount(); i++) {
        names.emplace_back(session.GetInputNameAllocated(i, allocator).get());
    }
    return names;
}

static std::vector<std::string> OutputNames(Ort::Session &session) {
    Ort::AllocatorWithDefaultOptions allocator;
    std::vector<std::string> names;
    for (size_t i = 0; i < session.GetOutputCount(); i++) {
        names.emplace_back(session.GetOutputNameAllocated(i, allocator).get());
    }
    return names;
}

static std::vector<const char *> CStrings(const std::vector<std::string> &names) {
    std::vector<const char *> pointers;
    for (const auto &name : names) pointers.push_back(name.c_str());
    return pointers;
}

static Ort::MemoryInfo &CPUMemory() {
    static Ort::MemoryInfo info = Ort::MemoryInfo::CreateCpu(OrtArenaAllocator, OrtMemTypeDefault);
    return info;
}

#endif

@implementation BBChatterboxRunner {
#if BB_HAS_ORT
    std::unique_ptr<Ort::Session> _embed;
    std::unique_ptr<Ort::Session> _encoder;
    std::unique_ptr<Ort::Session> _lm;
    std::unique_ptr<Ort::Session> _decoder;
    std::vector<std::string> _embedOutputs;
    std::vector<std::string> _encoderOutputs;
    std::vector<std::string> _decoderOutputs;
    std::vector<std::string> _lmOutputs;    // logits, then present.N.key / present.N.value
    std::vector<std::string> _lmInputs;     // inputs_embeds, attention_mask, then past names matching _lmOutputs[1...]
    int64_t _kvHeads;
    int64_t _headDim;
    // Reference voice: audio_features, audio_tokens, speaker_embeddings, speaker_features.
    std::vector<Ort::Value> _voice;
#endif
}

+ (BOOL)runtimeAvailable {
    return BB_HAS_ORT ? YES : NO;
}

- (nullable instancetype)initWithPaths:(NSDictionary<NSString *, NSString *> *)paths
                                coreML:(BOOL)coreML
                               threads:(int)threads
                                 error:(NSError **)error {
#if BB_HAS_ORT
    self = [super init];
    if (!self) return nil;
    for (NSString *key in @[@"embed_tokens", @"speech_encoder", @"language_model", @"conditional_decoder"]) {
        if (paths[key] == nil) {
            if (error) *error = BBError([NSString stringWithFormat:@"Missing path for %@.", key]);
            return nil;
        }
    }
    try {
        auto options = [threads](bool useCoreML) {
            Ort::SessionOptions options;
            options.SetIntraOpNumThreads(threads);
            options.SetGraphOptimizationLevel(GraphOptimizationLevel::ORT_ENABLE_ALL);
            // Shapes change every step (KV cache), so memory patterns would not be reused.
            options.DisableMemPattern();
            if (useCoreML) {
                Ort::ThrowOnError(OrtSessionOptionsAppendExecutionProvider_CoreML(options, COREML_FLAG_CREATE_MLPROGRAM));
            }
            return options;
        };
        Ort::SessionOptions cpu = options(false);
        Ort::SessionOptions accelerated = options(coreML);
        _embed = std::make_unique<Ort::Session>(SharedEnv(), paths[@"embed_tokens"].fileSystemRepresentation, cpu);
        _encoder = std::make_unique<Ort::Session>(SharedEnv(), paths[@"speech_encoder"].fileSystemRepresentation, accelerated);
        _lm = std::make_unique<Ort::Session>(SharedEnv(), paths[@"language_model"].fileSystemRepresentation, cpu);
        _decoder = std::make_unique<Ort::Session>(SharedEnv(), paths[@"conditional_decoder"].fileSystemRepresentation, accelerated);

        _embedOutputs = OutputNames(*_embed);
        _encoderOutputs = OutputNames(*_encoder);
        _decoderOutputs = OutputNames(*_decoder);
        _lmOutputs = OutputNames(*_lm);
        if (_encoderOutputs.size() != 4 || _embedOutputs.empty() || _decoderOutputs.empty() || _lmOutputs.size() < 3) {
            if (error) *error = BBError(@"Unexpected graph outputs. Are these the Chatterbox Multilingual ONNX files?");
            return nil;
        }
        _lmInputs = {"inputs_embeds", "attention_mask"};
        for (size_t i = 1; i < _lmOutputs.size(); i++) {
            std::string name = _lmOutputs[i];
            const std::string prefix = "present.";
            if (name.rfind(prefix, 0) != 0) {
                if (error) *error = BBError([NSString stringWithFormat:@"Unexpected language model output %s.", name.c_str()]);
                return nil;
            }
            _lmInputs.push_back("past_key_values." + name.substr(prefix.size()));
        }

        // KV layout [batch, heads, past, head_dim]; only Float32 caches (q4 and fp32 language models).
        _kvHeads = 16;
        _headDim = 64;
        std::vector<std::string> declared = InputNames(*_lm);
        for (size_t i = 0; i < declared.size(); i++) {
            if (declared[i] != _lmInputs[2]) continue;
            auto type = _lm->GetInputTypeInfo(i);
            auto info = type.GetTensorTypeAndShapeInfo();
            if (info.GetElementType() != ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT) {
                if (error) *error = BBError(@"This language model keeps its KV cache in float16. Use the q4 or fp32 language model.");
                return nil;
            }
            auto shape = info.GetShape();
            if (shape.size() == 4 && shape[1] > 0) _kvHeads = shape[1];
            if (shape.size() == 4 && shape[3] > 0) _headDim = shape[3];
        }
    } catch (const std::exception &exception) {
        if (error) *error = BBError([NSString stringWithFormat:@"ONNX Runtime: %s", exception.what()]);
        return nil;
    }
    return self;
#else
    if (error) *error = BBError(@"This build has no ONNX Runtime. Run scripts/prepare-voice-bench.sh and link it (see src/voice-bench/INTEGRATION.md).");
    return nil;
#endif
}

- (BOOL)setReferenceVoice:(NSData *)samples error:(NSError **)error {
#if BB_HAS_ORT
    try {
        std::vector<float> audio(samples.length / sizeof(float));
        if (audio.empty()) {
            if (error) *error = BBError(@"The reference voice is empty.");
            return NO;
        }
        memcpy(audio.data(), samples.bytes, audio.size() * sizeof(float));
        int64_t shape[2] = {1, (int64_t)audio.size()};
        Ort::Value input = Ort::Value::CreateTensor<float>(CPUMemory(), audio.data(), audio.size(), shape, 2);
        const char *inputNames[] = {"audio_values"};
        auto outputNames = CStrings(_encoderOutputs);
        _voice = _encoder->Run(Ort::RunOptions{nullptr}, inputNames, &input, 1, outputNames.data(), outputNames.size());
        return YES;
    } catch (const std::exception &exception) {
        if (error) *error = BBError([NSString stringWithFormat:@"Reference voice: %s", exception.what()]);
        return NO;
    }
#else
    if (error) *error = BBError(@"This build has no ONNX Runtime.");
    return NO;
#endif
}

- (nullable NSData *)synthesizeTokenIDs:(NSData *)tokenIDs
                           maxNewTokens:(int)maxNewTokens
                      repetitionPenalty:(float)repetitionPenalty
                           exaggeration:(float)exaggeration
                           shouldCancel:(BOOL (^)(void))shouldCancel
                        generatedTokens:(int *)generatedTokens
                            loopSeconds:(double *)loopSeconds
                         decoderSeconds:(double *)decoderSeconds
                                  error:(NSError **)error {
#if BB_HAS_ORT
    if (_voice.size() != 4) {
        if (error) *error = BBError(@"Set a reference voice first.");
        return nil;
    }
    try {
        const Ort::RunOptions run{nullptr};
        std::vector<int64_t> ids(tokenIDs.length / sizeof(int64_t));
        memcpy(ids.data(), tokenIDs.bytes, ids.size() * sizeof(int64_t));
        if (ids.empty()) {
            if (error) *error = BBError(@"No text tokens.");
            return nil;
        }
        // Text positions count from 0 after the exaggeration token; speech-vocabulary tokens get position 0.
        std::vector<int64_t> positions(ids.size());
        for (size_t i = 0; i < ids.size(); i++) positions[i] = ids[i] >= kStartSpeech ? 0 : (int64_t)i - 1;

        const char *embedInputs[] = {"input_ids", "position_ids", "exaggeration"};
        const char *embedOutput = _embedOutputs[0].c_str();
        auto lmInputNames = CStrings(_lmInputs);
        auto lmOutputNames = CStrings(_lmOutputs);
        const size_t kvCount = _lmOutputs.size() - 1;

        float exaggerationValue = exaggeration;
        int64_t one = 1;
        std::vector<int64_t> generated = {kStartSpeech};
        std::vector<int64_t> mask;
        std::vector<Ort::Value> past;
        std::vector<float> firstEmbeds;
        static float emptyKV = 0;
        int64_t emptyShape[4] = {1, _kvHeads, 0, _headDim};
        for (size_t i = 0; i < kvCount; i++) {
            past.push_back(Ort::Value::CreateTensor<float>(CPUMemory(), &emptyKV, 0, emptyShape, 4));
        }

        const double loopStart = Now();
        std::vector<int64_t> stepIDs = ids;
        std::vector<int64_t> stepPositions = positions;
        bool cancelled = false;
        for (int step = 0; step < maxNewTokens; step++) {
            if (shouldCancel()) { cancelled = true; break; }
            int64_t idShape[2] = {1, (int64_t)stepIDs.size()};
            Ort::Value embedIn[3] = {
                Ort::Value::CreateTensor<int64_t>(CPUMemory(), stepIDs.data(), stepIDs.size(), idShape, 2),
                Ort::Value::CreateTensor<int64_t>(CPUMemory(), stepPositions.data(), stepPositions.size(), idShape, 2),
                Ort::Value::CreateTensor<float>(CPUMemory(), &exaggerationValue, 1, &one, 1),
            };
            auto embedded = _embed->Run(run, embedInputs, embedIn, 3, &embedOutput, 1);

            std::vector<Ort::Value> inputs;
            inputs.reserve(2 + kvCount);
            if (step == 0) {
                // Prefix the voice conditioning to the text embeddings.
                const Ort::Value &cond = _voice[0];
                auto condShape = cond.GetTensorTypeAndShapeInfo().GetShape();
                auto textShape = embedded[0].GetTensorTypeAndShapeInfo().GetShape();
                int64_t width = textShape[2];
                size_t condCount = (size_t)(condShape[1] * width);
                size_t textCount = (size_t)(textShape[1] * width);
                firstEmbeds.resize(condCount + textCount);
                memcpy(firstEmbeds.data(), cond.GetTensorData<float>(), condCount * sizeof(float));
                memcpy(firstEmbeds.data() + condCount, embedded[0].GetTensorData<float>(), textCount * sizeof(float));
                int64_t shape[3] = {1, condShape[1] + textShape[1], width};
                inputs.push_back(Ort::Value::CreateTensor<float>(CPUMemory(), firstEmbeds.data(), firstEmbeds.size(), shape, 3));
                mask.assign((size_t)shape[1], 1);
            } else {
                inputs.push_back(std::move(embedded[0]));
                mask.push_back(1);
            }
            int64_t maskShape[2] = {1, (int64_t)mask.size()};
            inputs.push_back(Ort::Value::CreateTensor<int64_t>(CPUMemory(), mask.data(), mask.size(), maskShape, 2));
            for (auto &value : past) inputs.push_back(std::move(value));
            past.clear();

            auto outputs = _lm->Run(run, lmInputNames.data(), inputs.data(), inputs.size(), lmOutputNames.data(), lmOutputNames.size());

            auto logitShape = outputs[0].GetTensorTypeAndShapeInfo().GetShape();
            const int64_t vocab = logitShape[2];
            const float *last = outputs[0].GetTensorData<float>() + (logitShape[1] - 1) * vocab;
            std::vector<float> scores(last, last + vocab);
            // Repetition penalty on every token generated so far, once per distinct token.
            std::vector<bool> seen((size_t)vocab, false);
            for (int64_t token : generated) {
                if (token < 0 || token >= vocab || seen[(size_t)token]) continue;
                seen[(size_t)token] = true;
                float &score = scores[(size_t)token];
                score = score < 0 ? score * repetitionPenalty : score / repetitionPenalty;
            }
            int64_t next = 0;
            for (int64_t t = 1; t < vocab; t++) if (scores[(size_t)t] > scores[(size_t)next]) next = t;
            generated.push_back(next);
            for (size_t k = 1; k < outputs.size(); k++) past.push_back(std::move(outputs[k]));
            if (next == kStopSpeech) break;
            stepIDs = {next};
            stepPositions = {(int64_t)step + 1};
        }
        past.clear();
        if (loopSeconds) *loopSeconds = Now() - loopStart;
        if (cancelled) {
            if (error) *error = [NSError errorWithDomain:NSCocoaErrorDomain code:NSUserCancelledError userInfo:nil];
            return nil;
        }

        // Speech tokens: the reference voice's prompt tokens, then the generated ones without START and STOP.
        std::vector<int64_t> speech;
        const Ort::Value &prompt = _voice[1];
        auto promptShape = prompt.GetTensorTypeAndShapeInfo().GetShape();
        const int64_t *promptData = prompt.GetTensorData<int64_t>();
        speech.assign(promptData, promptData + promptShape[1]);
        int produced = 0;
        for (size_t i = 1; i < generated.size(); i++) {
            if (generated[i] == kStopSpeech) break;
            speech.push_back(generated[i]);
            produced++;
        }
        if (generatedTokens) *generatedTokens = produced;
        if (produced == 0) {
            if (error) *error = BBError(@"The model stopped before generating any speech.");
            return nil;
        }

        const double decoderStart = Now();
        int64_t speechShape[2] = {1, (int64_t)speech.size()};
        Ort::Value decoderIn[3] = {
            Ort::Value::CreateTensor<int64_t>(CPUMemory(), speech.data(), speech.size(), speechShape, 2),
            Ort::Value(nullptr),
            Ort::Value(nullptr),
        };
        // The speaker tensors are reused for every phrase, so pass views of them instead of moving them.
        auto viewOf = [](const Ort::Value &value) {
            auto info = value.GetTensorTypeAndShapeInfo();
            auto shape = info.GetShape();
            return Ort::Value::CreateTensor<float>(CPUMemory(), const_cast<float *>(value.GetTensorData<float>()),
                                                   info.GetElementCount(), shape.data(), shape.size());
        };
        decoderIn[1] = viewOf(_voice[2]);
        decoderIn[2] = viewOf(_voice[3]);
        const char *decoderInputs[] = {"speech_tokens", "speaker_embeddings", "speaker_features"};
        const char *decoderOutput = _decoderOutputs[0].c_str();
        auto waveform = _decoder->Run(run, decoderInputs, decoderIn, 3, &decoderOutput, 1);
        if (decoderSeconds) *decoderSeconds = Now() - decoderStart;
        size_t count = waveform[0].GetTensorTypeAndShapeInfo().GetElementCount();
        return [NSData dataWithBytes:waveform[0].GetTensorData<float>() length:count * sizeof(float)];
    } catch (const std::exception &exception) {
        if (error) *error = BBError([NSString stringWithFormat:@"ONNX Runtime: %s", exception.what()]);
        return nil;
    }
#else
    if (error) *error = BBError(@"This build has no ONNX Runtime.");
    return nil;
#endif
}

@end
