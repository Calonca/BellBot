#!/bin/sh
# Run inside the Daytona GPU sandbox (daytona-gpu snapshot: Debian 13, CUDA 13 driver, uv, sudo).
# BELLBOT_WITH_LLM=1 also installs vLLM for the Apertus talk loop.
set -eu
umask 077
cd "$(dirname "$0")"
H="${BELLBOT_HOME:-$HOME/bellbot-gpu}"
mkdir -p "$H/models" "$H/voices"
sudo -n env DEBIAN_FRONTEND=noninteractive sh -c 'apt-get update -qq && apt-get install -y -qq --no-install-recommends espeak-ng libsndfile1 >/dev/null' || true
uv venv -q -p 3.12 "$H/venv"
P="$H/venv/bin/python"
uv pip install -q -p "$P" --index-strategy unsafe-best-match --extra-index-url https://download.pytorch.org/whl/cu128 \
    "torch==2.8.*" "torchaudio==2.8.*" faster-whisper==1.2.1 "piper-tts>=1.3,<1.4" onnxruntime-gpu silero-vad==5.1.2 \
    "uvicorn[standard]==0.38.0" starlette==0.49.3 httpx numpy nvidia-cublas-cu12 "nvidia-cudnn-cu12==9.*"
"$P" pick_voices.py "$H/voices"
HF_HUB_DISABLE_XET=1 "$P" -c "from faster_whisper import WhisperModel; WhisperModel('large-v3-turbo', device='cpu', compute_type='int8', download_root='$H/models')"
test -s "$H/token" || "$P" -c 'import secrets; print(secrets.token_urlsafe(40))' > "$H/token"
if [ "${BELLBOT_WITH_LLM:-0}" = 1 ]; then
    uv venv -q -p 3.12 "$H/llm"
    uv pip install -q -p "$H/llm/bin/python" "vllm>=0.10.1"
fi
echo "install ok"
