#!/bin/bash
# Run the same voice-to-text check as the iPad demo using the Mac system voice.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ -z ${DEVELOPER_DIR:-} && -d /Applications/Xcode.app/Contents/Developer ]]; then
  export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
fi
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
framework="$PWD/Vendor/whisper.xcframework/macos-arm64_x86_64"
xcrun clang -fobjc-arc -F "$framework" -c Sources/Concierge/OfflineWhisper.m -o "$work/whisper.o"
xcrun swiftc -F "$framework" -framework whisper -Xlinker -rpath -Xlinker "$framework" \
  -import-objc-header Sources/Concierge/OfflineWhisper.h "$work/whisper.o" Sources/Concierge/OfflineSpeech.swift \
  Tests/OfflineSpeechChecks/OfflineSpeechChecks.swift -o "$work/check"
"$work/check" Models/ggml-tiny.en-q5_1.bin
