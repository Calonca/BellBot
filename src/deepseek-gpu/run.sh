#!/bin/sh
# OpenAI-compatible DeepSeek-V4.1-Flash-1017 on 0.0.0.0:8000, tensor-parallel across 4 B200s, bearer-key gated.
set -eu
H="${DEEPSEEK_HOME:-$HOME/deepseek}"
export HF_HOME="$H/hf" HF_HUB_OFFLINE=1
exec vllm serve "${DEEPSEEK_MODEL:-deepseek-ai/DeepSeek-V4.1-Flash-1017}" \
    --served-model-name deepseek-v4.1-flash --host 0.0.0.0 --port 8000 \
    --tensor-parallel-size 4 --max-model-len "${DEEPSEEK_MAX_LEN:-131072}" --gpu-memory-utilization 0.92 \
    --enable-auto-tool-choice --tool-call-parser deepseek_v41 --reasoning-parser deepseek_v41 \
    --api-key "$(cat "$H/api-key")"
