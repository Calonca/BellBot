#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/// Chatterbox Multilingual on ONNX Runtime: four ONNX graphs plus the greedy token loop that is not in them.
/// The KV cache stays in ONNX Runtime's own tensors between steps; nothing is copied back to Swift until the
/// waveform is ready. Use one instance from one thread at a time.
@interface BBChatterboxRunner : NSObject

/// YES when the app was built with ONNX Runtime linked.
+ (BOOL)runtimeAvailable;

/// Loads the graphs. `paths` maps "embed_tokens", "speech_encoder", "language_model" and
/// "conditional_decoder" to .onnx files. With `coreML`, the speech encoder and the decoder are offered to the
/// Core ML execution provider; the embedding and language model always run on the CPU (growing KV shapes).
- (nullable instancetype)initWithPaths:(NSDictionary<NSString *, NSString *> *)paths
                                coreML:(BOOL)coreML
                               threads:(int)threads
                                 error:(NSError **)error;

/// Encodes a reference voice once. `samples` is mono Float32 PCM at 24 kHz.
- (BOOL)setReferenceVoice:(NSData *)samples error:(NSError **)error;

/// Runs the token loop and the decoder. `tokenIDs` is Int64 text token IDs including the tokenizer's
/// post-processing (exaggeration, start, text, stop and two start-of-speech tokens).
/// Returns mono Float32 PCM at 24 kHz. `shouldCancel` is polled after every token.
- (nullable NSData *)synthesizeTokenIDs:(NSData *)tokenIDs
                           maxNewTokens:(int)maxNewTokens
                      repetitionPenalty:(float)repetitionPenalty
                           exaggeration:(float)exaggeration
                           shouldCancel:(BOOL (^)(void))shouldCancel
                        generatedTokens:(int *)generatedTokens
                            loopSeconds:(double *)loopSeconds
                         decoderSeconds:(double *)decoderSeconds
                                  error:(NSError **)error;

@end

NS_ASSUME_NONNULL_END
