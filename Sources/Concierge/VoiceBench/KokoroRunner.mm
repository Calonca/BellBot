#import "KokoroRunner.h"

#if __has_include(<SherpaOnnxC/sherpa-onnx/c-api/c-api.h>)
#include <exception>

static NSString *ExceptionMessage(const std::exception &exception) {
    NSString *detail = [NSString stringWithUTF8String:exception.what()];
    return detail.length ? detail : @"The native runtime reported an error.";
}

const SherpaOnnxOfflineTts *BBKokoroCreate(const SherpaOnnxOfflineTtsConfig *config,
                                          NSString **message) {
    try {
        return SherpaOnnxCreateOfflineTts(config);
    } catch (const std::exception &exception) {
        *message = ExceptionMessage(exception);
    } catch (...) {
        *message = @"The native runtime raised an unknown exception.";
    }
    return nullptr;
}

const SherpaOnnxGeneratedAudio *BBKokoroGenerate(const SherpaOnnxOfflineTts *tts, const char *text,
                                                const SherpaOnnxGenerationConfig *config,
                                                NSString **message) {
    try {
        return SherpaOnnxOfflineTtsGenerateWithConfig(tts, text, config, nullptr, nullptr);
    } catch (const std::exception &exception) {
        *message = ExceptionMessage(exception);
    } catch (...) {
        *message = @"The native runtime raised an unknown exception.";
    }
    return nullptr;
}
#endif
