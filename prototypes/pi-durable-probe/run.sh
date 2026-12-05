#!/bin/bash
# Run the PiDurableKit feasibility probe on a Mac (needs Xcode 16.3+ and full iOS/macOS SDKs).
set -euo pipefail
cd "$(dirname "$0")"
if [[ -z ${DEVELOPER_DIR:-} && -d /Applications/Xcode.app/Contents/Developer ]]; then
  export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
fi
swift --version
# No test target any more (Tests/ProbeTests was deleted): build what is left.
swift build 2>&1 | tail -40
