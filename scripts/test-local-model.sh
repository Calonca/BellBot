#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
frameworks="$PWD/Vendor/llama.xcframework/macos-arm64_x86_64"
model="$PWD/Models/ApertusMini.gguf"
if [[ ! -f "$model" || ! -d "$frameworks" ]]; then
  echo "Run scripts/prepare-runtime.sh and scripts/prepare-model.sh first." >&2
  exit 1
fi
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
swiftc -O -swift-version 6 -framework llama -F "$frameworks" \
  -Xlinker -rpath -Xlinker "$frameworks" -module-cache-path "$work/modules" \
  Sources/HotelCore/ActionClassifier.swift Sources/HotelCore/ReservationStore.swift Sources/Concierge/ApertusEngine.swift Sources/Concierge/ApertusFlowCheck.swift \
  Tests/ModelChecks/LocalModelChecks.swift -o "$work/model-checks"
"$work/model-checks" "$model"
