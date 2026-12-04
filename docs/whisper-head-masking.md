# Whisper decoder head masking: tested, not shipped

## What was tested and why

On non-speech audio, Whisper emits a fluent word ("you") instead of nothing. Calm-Whisper (Interspeech 2025) found that a few decoder self-attention heads in Whisper large-v3 cause most of this hallucination on non-speech audio. Masking those heads alone lowered the hallucination rate. Fine-tuning them is what the paper actually ships. By the paper's own numbers, masking alone costs +1.45 and +1.91 WER. All of that was measured on large-v3 only.

We tested whether the same mask works on the model the app ships, `Models/ggml-tiny.en-q5_1.bin`. Zeroing a head inside the shipped file would mean no code change and no new runtime.

Tooling: `scripts/mask-whisper-heads.py` (head surgery with numeric verification) and `scripts/measure-whisper-hallucination.py` (audio battery, decoding and WER). Decoding goes through a C copy of `BBTranscribeAudio` in `Sources/Concierge/OfflineWhisper.m`. It uses the same `whisper_full_params`, the same energy check and the same 0.85 no-speech filter, built against whisper.cpp 1.8.2.

## Two premises that were wrong for this repo

- The shipped file is the legacy whisper.cpp ggml container (magic `0x67676d6c`), not GGUF, so gguf-py cannot open it. The mask script parses the container the same way `whisper_model_load` reads it.
- tiny.en has 4 decoder layers of 6 heads each (`n_text_state` 384, head width 64), not large-v3's 20 heads per layer. The paper's head indices do not carry over, so every head was searched.

## Why a head mask is exact in q5_1

Head `h` of layer `L` feeds input columns `[64h, 64h+64)` of `decoder.blocks.L.attn.out.weight`. For cross-attention the tensor is `cross_attn.out.weight`. Both are q5_1 with shape [384, 384], and the 384 input columns of each row are stored contiguously. q5_1 stores 32 values in each 24-byte block (`f16 d`, `f16 m`, `u32 qh`, `u8 qs[16]`), and each value decodes as `q*d + m`. A head's 64 columns are therefore exactly 2 whole blocks per row, and writing those 48 bytes as zero makes the head decode to exactly 0.0.

The script dequantises the tensor before and after the write and refuses to save unless every masked value is exactly 0.0 and nothing outside the mask changed. Both checks passed: masked values that were up to 0.18 and 0.22 became 0.0, and the largest change outside the mask was 0.0. Because the zeros are exact, quantisation cannot dilute a mask's effect.

## Measured

Non-speech battery: 10 clips of 16 kHz mono audio:
- digital silence of 3, 5 and 10 s
- white noise at -50, -40 and -30 dBFS (3 s)
- white noise at -50 dBFS (5 and 10 s)
- pink noise at -40 dBFS
- a 1 kHz tone at -41 dBFS

Speech control: `jfk.wav` plus 8 espeak-ng sentences, 309 reference words.

| Model | Non-speech with any text (raw) | After the app's energy check | WER |
|---|---|---|---|
| Unmodified | 30/30 (3 runs each, all "you") | 21/30 (only digital silence is skipped) | 3.88% |
| Mask one of self 0:0..0:5 | 10/10 | 7/10 | 61.2 / 13.6 / 7.77 / 5.83 / 2.91 / 7.77% |
| Mask one of self 1:0..1:5 | 10/10 | 7/10 | 3.88 / 5.83 / 3.88 / 5.83 / 3.88 / 5.83% |
| Mask one of self 2:0..2:5 | 10/10 | 7/10 | 5.83 / 5.83 / 11.65 / 3.88 / 5.83 / 5.83% |
| Mask one of self 3:0..3:5 | 10/10 | 7/10 | 3.88% each |
| Mask cross 0:1 | 10/10 | 7/10 | 3.88% |

Clip length (3, 5 or 10 s) made no difference: every non-speech clip produced "you".

Probability of the first token " You", as whisper.cpp reports it after its logit suppression, on 3 s white noise:

| Model | -40 dBFS | -50 dBFS |
|---|---|---|
| Unmodified | 0.851 | 0.800 |
| Mask self 0:4 | 0.846 | 0.841 |
| Mask self 3:0 / 3:1 / 3:2 | 0.901 / 0.934 / 0.830 | 0.849 / 0.941 / 0.794 |
| Mask self 3:3 / 3:4 / 3:5 | 0.962 / 0.929 / 0.917 | 0.936 / 0.929 / 0.905 |
| Mask cross 0:1 | 0.731 | 0.671 |

## Answer

On tiny.en, masking any single decoder self-attention head does not reduce the hallucination, and some heads cost up to 61% WER (self 0:0). Most layer-3 masks make " You" more likely, not less. The largest drop came from cross 0:1, from 0.80 to 0.67, and " You" was still chosen in every case. No single-head mask moves this probability anywhere near the point where " You" would stop being chosen.

Only 1 of the 24 cross-attention heads and none of the multi-head combinations were searched.

## Incidental finding: the no-speech guard is inert

On every input, `whisper_full_get_segment_no_speech_prob` never exceeded 0.0001, speech and non-speech alike. So the app's `> 0.85f` segment filter and the `no_speech_thold` (0.6, also `--no-speech-thold` on the CLI) never fire in this build with these parameters. Today the only working protection is the energy check in `BBTranscribeAudio`, and it skips only digital silence; noise passes it.

Hypothesis, not verified: with `no_timestamps = true`, whisper.cpp may read the no-speech probability at a token position where the no-speech token is not predicted, so the value is always near zero. Comparing a run with timestamps enabled would settle it.

## What would change the verdict

Either of these could change it: a model whose first output on non-speech audio is not a single high-probability word, or a fine-tune of the identified heads, which is what Calm-Whisper actually ships.
