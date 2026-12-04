#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
build=.build-selfie-check
mkdir -p "$build"
xcrun --sdk macosx swiftc -module-cache-path "$build/modules" \
  Sources/HotelCore/{CheckInAssessment,DemoPassportCheckIn,GuestDirectory,HelblingSpecimen,PassportMRZ}.swift \
  Sources/Concierge/{PassportDocumentScanner,SelfieSpecimen}.swift Tests/SelfieSpecimen/main.swift -o "$build/test"
"$build/test" "${1:-Tests/HelblingScanner/alex-morgan.png}" "${2:-Tests/SignedArrivalChecks/Fixtures/subject-a-presenter.jpg}" "${3:-$build/demo-specimen.jpg}"
