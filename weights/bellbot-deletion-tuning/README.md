# BellBot deletion-tuned Apertus 8B

The tuned model is Apertus v1.5 8B with 0.1% of its weights set to zero. This folder holds only
which weights, so the GGUF files can be rebuilt instead of stored.

- `model.safetensors`, `config.json`: the mask (packed bits, zstd).
- `apertus-v1.5-8b-bellbot-del2-imatrix.gguf`: the importance matrix used to quantize.
- `manifest.json`: the base model revision and the sha256 of every rebuilt file.
- `rebuild.py`: downloads the pinned base, applies the mask, converts with llama.cpp b12977 and
  quantizes to IQ3_M and IQ4_XS, then checks each sha256.

```sh
LLAMA_BIN=path/to/llama-b12977 python3 rebuild.py --only-iq4
```

Needs about 16 GB of RAM, `torch`, `transformers`, `safetensors`, `zstandard`, `huggingface_hub`.
Apertus is Apache-2.0; so are these files.
