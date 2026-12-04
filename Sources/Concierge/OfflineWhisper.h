#import <Foundation/Foundation.h>

// The input contains mono, native Float32 PCM samples at 16 kHz.
FOUNDATION_EXPORT NSString * _Nullable BBTranscribeAudio(NSString * _Nonnull modelPath, NSData * _Nonnull pcm);
