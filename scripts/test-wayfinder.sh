#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
frameworks="$PWD/Vendor/llama.xcframework/macos-arm64_x86_64"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
swiftc -O -swift-version 6 -framework llama -F "$frameworks" \
  -Xlinker -rpath -Xlinker "$frameworks" -module-cache-path "$work/modules" \
  Sources/HotelCore/*.swift Sources/Concierge/{KeeraClient,KeeraKeyStore,ApertusEngine,WayfinderTools}.swift \
  Tests/WayfinderChecks/WayfinderChecks.swift -o "$work/wayfinder"
if [[ ${1:-} == --local ]]; then
  BELLBOT_FORCE_OFFLINE=1 "$work/wayfinder" "$PWD/Models/ApertusMini.gguf"
elif [[ ${1:-} == --live ]]; then
  if [[ -t 0 ]]; then
    IFS= read -rs -p "Keera API key: " key
    echo >&2
    printf '%s\n' "$key" | "$work/wayfinder" --live
  else
    "$work/wayfinder" --live
  fi
else
  "$work/wayfinder"
fi
