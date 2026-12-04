#!/bin/bash
set -euo pipefail
umask 077
project_dir="$(cd "$(dirname "$0")/../.." && pwd)"
build_dir="$(mktemp -d "${TMPDIR:-/tmp}/bellbot-issuer.XXXXXXXX")"
trap 'rm -rf -- "$build_dir"' EXIT

xcrun swiftc "$project_dir"/Sources/HotelCore/{DemoPassportCheckIn,GuestDirectory,PassportMRZ,SignedHotelID}.swift \
    "$project_dir/tools/hotel-id/issue.swift" -o "$build_dir/issuer"
"$build_dir/issuer" "$project_dir/src/robot-sim/GuestDirectory.json" "$@"
