#!/bin/sh
set -eu
export BELLBOT_TOKEN_FILE="${BELLBOT_TOKEN_FILE:-/opt/bellbot/token}"
export BELLBOT_MODEL_DIR="${BELLBOT_MODEL_DIR:-/opt/bellbot/models}"
cd "$(dirname "$0")"
exec /opt/bellbot/bin/uvicorn server:app --host 0.0.0.0 --port 8080 --limit-concurrency 12 --no-access-log
