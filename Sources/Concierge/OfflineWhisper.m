#import "OfflineWhisper.h"
#import <whisper/whisper.h>
#import <math.h>

NSString *BBTranscribeAudio(NSString *modelPath, NSData *pcm) {
    const float *samples = pcm.bytes;
    const size_t count = pcm.length / sizeof(float);
    if (count < 1600 || count > 16000 * 35) return nil;
    double energy = 0;
    for (size_t i = 0; i < count; ++i) energy += samples[i] * samples[i];
    if (!isfinite(energy) || energy / count < 1e-8) return nil;

    struct whisper_context_params config = whisper_context_default_params();
    config.use_gpu = false;
    struct whisper_context *context = whisper_init_from_file_with_params(modelPath.fileSystemRepresentation, config);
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
    NSMutableString *result = [NSMutableString string];
    if (whisper_full(context, options, samples, (int)count) == 0) {
        for (int i = 0; i < whisper_full_n_segments(context); ++i) {
            if (whisper_full_get_segment_no_speech_prob(context, i) > 0.85f) continue;
            const char *segment = whisper_full_get_segment_text(context, i);
            if (segment) [result appendString:[NSString stringWithUTF8String:segment]];
        }
    }
    whisper_free(context);
    return [result stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
}
