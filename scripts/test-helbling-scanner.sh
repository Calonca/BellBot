#!/bin/bash
# Read the original event-generator image with the same on-device PaddleOCR code as BellBot.
set -euo pipefail
cd "$(dirname "$0")/.."
build=".build-passport-ocr/helbling"
mkdir -p "$build"
xcrun --sdk macosx swiftc -module-cache-path "$build/modules" \
  Sources/HotelCore/{CheckInAssessment,DemoPassportCheckIn,GuestDirectory,HelblingSpecimen,PassportMRZ}.swift \
  Sources/Concierge/{PassportDocumentScanner,PaddleTextReader}.swift Tests/HelblingScanner/main.swift -o "$build/check"
for specimen in Tests/HelblingScanner/alex-morgan.png Tests/HelblingScanner/alex-morgan-tilted.jpg; do
  echo "Reading $specimen"
  "$build/check" "$specimen"
done
