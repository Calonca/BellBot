#import <Foundation/Foundation.h>

// The input contains mono, native Float32 PCM samples at 16 kHz.
FOUNDATION_EXPORT NSString * _Nullable BBTranscribeAudio(NSString * _Nonnull modelPath, NSData * _Nonnull pcm);

// Same decode, gated by whisper.cpp's built-in Silero VAD. Non-speech yields an empty string.
// A nil, unreadable or unloadable VAD model falls back to BBTranscribeAudio's ungated decode.
FOUNDATION_EXPORT NSString * _Nullable BBTranscribeAudioWithVAD(NSString * _Nonnull modelPath, NSString * _Nullable vadModelPath, NSData * _Nonnull pcm);
