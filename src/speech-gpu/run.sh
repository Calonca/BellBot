#!/bin/sh
set -eu
H="${BELLBOT_HOME:-$HOME/bellbot-gpu}"
SP=$("$H/venv/bin/python" -c 'import site;print(site.getsitepackages()[0])')
export LD_LIBRARY_PATH="$SP/nvidia/cublas/lib:$SP/nvidia/cudnn/lib:$SP/nvidia/cuda_runtime/lib:${LD_LIBRARY_PATH:-}"
export BELLBOT_HOME="$H"
cd "$(dirname "$0")"
exec "$H/venv/bin/uvicorn" server:app --host 0.0.0.0 --port 8080 --ws-max-size 1048576 --no-access-log
