#!/bin/sh
# Run inside a Debian-based Daytona sandbox as root.
set -eu
umask 077
cd "$(dirname "$0")"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y --no-install-recommends espeak-ng
python3 -m venv /opt/bellbot
/opt/bellbot/bin/pip install faster-whisper==1.2.1 av==15.1.0 uvicorn==0.38.0 starlette==0.49.3
HF_HUB_DISABLE_XET=1 /opt/bellbot/bin/python -c 'from faster_whisper import WhisperModel; WhisperModel("tiny.en", device="cpu", compute_type="int8", download_root="/opt/bellbot/models")'
if ! test -s /opt/bellbot/token; then
    python3 -c 'import secrets; print(secrets.token_urlsafe(40))' > /opt/bellbot/token
fi
