#import "OfflineWhisper.h"
#import <whisper/whisper.h>
#import <math.h>

NSString *BBTranscribeAudio(NSString *modelPath, NSData *pcm) {
    return BBTranscribeAudioWithVAD(modelPath, nil, pcm);
}

NSString *BBTranscribeAudioWithVAD(NSString *modelPath, NSString *vadModelPath, NSData *pcm) {
    const float *samples = pcm.bytes;
    const size_t count = pcm.length / sizeof(float);
    if (count < 1600 || count > 16000 * 35) return nil;
    // Cheap pre-filter: digital silence and non-finite input never reach the models.
    double energy = 0;
    for (size_t i = 0; i < count; ++i) energy += samples[i] * samples[i];
    if (!isfinite(energy) || energy / count < 1e-8) return nil;

    // The model stays loaded between turns: large-v3-turbo is ~550 MB, too slow to reopen per sentence.
    // One context, one decode at a time (whisper contexts are not reentrant).
    static struct whisper_context *cached = NULL;
    static NSString *cachedPath = nil;
    static NSObject *lock;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ lock = [NSObject new]; });
    @synchronized (lock) {
    if (!cached || ![cachedPath isEqualToString:modelPath]) {
        if (cached) { whisper_free(cached); cached = NULL; }
        struct whisper_context_params config = whisper_context_default_params();
        config.use_gpu = true; // Metal on the iPad; turbo on CPU alone is several seconds per turn
        cached = whisper_init_from_file_with_params(modelPath.fileSystemRepresentation, config);
        if (!cached) {
            config.use_gpu = false;
            cached = whisper_init_from_file_with_params(modelPath.fileSystemRepresentation, config);
        }
        cachedPath = cached ? [modelPath copy] : nil;
    }
    struct whisper_context *context = cached;
    if (!context) return nil;
    struct whisper_full_params options = whisper_full_default_params(WHISPER_SAMPLING_GREEDY);
    options.n_threads = 4;
    options.language = "en";
    options.no_context = true;
    options.no_timestamps = true;
    options.print_progress = false;
    options.print_realtime = false;
    options.print_timestamps = false;
    options.suppress_nst = true;
    // Primary speech/non-speech gate. tiny.en decodes every non-speech input to "You" with
    // no_speech_prob ~3e-05, so the segment filter below cannot catch it; Silero can.
    // whisper_full returns 0 with no segments when VAD finds no speech.
    const BOOL gated = vadModelPath != nil && [NSFileManager.defaultManager isReadableFileAtPath:vadModelPath];
    if (gated) {
        options.vad = true;
        options.vad_model_path = vadModelPath.fileSystemRepresentation;
        options.vad_params = whisper_vad_default_params();
    }
    int status = whisper_full(context, options, samples, (int)count);
    if (status != 0 && gated) {
        // A VAD model that fails to load is no worse than today's ungated path.
        NSLog(@"BellBot: Silero VAD unavailable (whisper_full %d); transcribing without the speech gate.", status);
        options.vad = false;
        options.vad_model_path = NULL;
        status = whisper_full(context, options, samples, (int)count);
    }
    NSMutableString *result = [NSMutableString string];
    if (status == 0) {
        for (int i = 0; i < whisper_full_n_segments(context); ++i) {
            if (whisper_full_get_segment_no_speech_prob(context, i) > 0.6f) continue;
            const char *segment = whisper_full_get_segment_text(context, i);
            if (segment) [result appendString:[NSString stringWithUTF8String:segment]];
        }
    }
    return [result stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    }
}
