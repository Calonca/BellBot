#!/bin/sh
# Run inside the 4x B200 Daytona sandbox built from vllm/vllm-openai:v0.34.0-x86_64.
# Downloads the 510 GB of FP8 weights and makes an API key. Uses the image's own vLLM.
set -eu
umask 077
H="${DEEPSEEK_HOME:-$HOME/deepseek}"
mkdir -p "$H/hf"
command -v vllm >/dev/null || { echo "vllm missing: use the vllm/vllm-openai image"; exit 1; }
python3 -m pip install -q "huggingface_hub[hf_transfer,cli]" 2>/dev/null || pip install -q "huggingface_hub[hf_transfer,cli]"
test -s "$H/api-key" || python3 -c 'import secrets; print("sk-bellbot-" + secrets.token_urlsafe(32))' > "$H/api-key"
HF_HOME="$H/hf" HF_HUB_ENABLE_HF_TRANSFER=1 hf download "${DEEPSEEK_MODEL:-deepseek-ai/DeepSeek-V4.1-Flash-1017}" --max-workers 32 >/dev/null
echo "install ok"
