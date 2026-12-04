#import <Foundation/Foundation.h>

#if __has_include(<SherpaOnnxC/sherpa-onnx/c-api/c-api.h>)
#import <SherpaOnnxC/sherpa-onnx/c-api/c-api.h>

NS_ASSUME_NONNULL_BEGIN

/// Successful results have the same ownership as sherpa-onnx's create and generate functions.
FOUNDATION_EXPORT const SherpaOnnxOfflineTts * _Nullable BBKokoroCreate(
    const SherpaOnnxOfflineTtsConfig *config, NSString * _Nullable * _Nonnull message);

FOUNDATION_EXPORT const SherpaOnnxGeneratedAudio * _Nullable BBKokoroGenerate(
    const SherpaOnnxOfflineTts *tts, const char *text, const SherpaOnnxGenerationConfig *config,
    NSString * _Nullable * _Nonnull message);

NS_ASSUME_NONNULL_END
#endif
