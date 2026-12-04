#!/bin/bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
work="$(mktemp -d "${TMPDIR:-/tmp}/bellbot-arrival-check.XXXXXXXX")"
trap 'rm -rf -- "$work"' EXIT
fixtures=Tests/SignedArrivalChecks/Fixtures
directory=src/robot-sim/GuestDirectory.json
core=(Sources/HotelCore/{DemoPassportCheckIn,GuestDirectory,PassportMRZ,SignedHotelID}.swift)
compiler=(xcrun swiftc -whole-module-optimization -module-cache-path "${SWIFT_MODULE_CACHE_PATH:-$work/modules}")

"${compiler[@]}" "${core[@]}" tools/hotel-id/issue.swift -o "$work/issue"
"$work/issue" "$directory" init "$work/issuer"
"$work/issue" "$directory" issue "$work/issuer" ML-2048 "$fixtures/subject-a-passport.jpg" "$work/guest.bellbotid"
xcrun coremlc compile Models/FaceVerification/BellBotFace.mlmodel "$work"
"${compiler[@]}" "${core[@]}" \
    Sources/Concierge/{DepthTemplate,DepthMatch,PortraitFaceMatcher,SignedArrivalProof}.swift \
    Tests/SignedArrivalChecks/SignedArrivalChecks.swift -o "$work/check-arrival"
"$work/check-arrival" "$work/issuer/public.bellbotkey" "$work/guest.bellbotid" \
    "$directory" "$work/BellBotFace.mlmodelc" "$fixtures"
