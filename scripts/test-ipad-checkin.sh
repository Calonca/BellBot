#!/bin/bash
# Exercise BellBot's real passport UI in an isolated test guest session on a paired iPad.
set -euo pipefail
if (( $# > 1 )) || { (( $# == 1 )) && [[ $1 != --manual ]]; }; then
  echo "Usage: $0 [--manual]" >&2
  exit 2
fi
mode=${1:-}
cd "$(dirname "$0")/.."
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
team=${DEVELOPMENT_TEAM:-}
if [[ -z "$team" ]]; then
  team=$(security find-certificate -c 'Apple Development' -p |
    openssl x509 -noout -subject -nameopt sep_multiline |
    awk -F= '/^[[:space:]]*OU=/{print $2; exit}')
fi
[[ "$team" =~ ^[A-Z0-9]{10}$ ]] || { echo "Set DEVELOPMENT_TEAM to the BellBot signing team." >&2; exit 2; }
bundle_id=${CONCIERGE_BUNDLE_ID:-ch.maisonlimmat.concierge.demo.$(printf '%s' "$team" | tr '[:upper:]' '[:lower:]')}
device=${IPAD_UDID:-}
if [[ -z "$device" ]]; then
  device=$(xcrun devicectl list devices --quiet --json-output - | python3 -c '
import json, sys
devices = [d["hardwareProperties"]["udid"] for d in json.load(sys.stdin)["result"]["devices"]
           if d["hardwareProperties"].get("deviceType") == "iPad"
           and d["hardwareProperties"].get("reality") == "physical"
           and d["connectionProperties"].get("tunnelState") == "connected"]
if len(devices) != 1:
    sys.exit("Connect one physical iPad or set IPAD_UDID.")
print(devices[0])')
fi
build_args=(
  -project Concierge.xcodeproj -scheme Concierge -configuration Release
  -destination "id=$device" -derivedDataPath .build-ipad
  -allowProvisioningUpdates -allowProvisioningDeviceRegistration
  DEVELOPMENT_TEAM="$team" BELLBOT_APP_IDENTIFIER="$bundle_id"
  'SWIFT_ACTIVE_COMPILATION_CONDITIONS=$(inherited) BELLBOT_TEST_GUEST'
)
if [[ $mode == --manual ]]; then
  xcodebuild build "${build_args[@]}"
  xcrun devicectl device install app --device "$device" .build-ipad/Build/Products/Release-iphoneos/Concierge.app
  exec xcrun devicectl device process launch --device "$device" --terminate-existing "$bundle_id"
fi

reports="$PWD/.build-ipad/check-in"
mkdir -p "$reports"
result="$reports/$(uuidgen).xcresult"
echo "Check-in UI test results: $result"
xcodebuild test "${build_args[@]}" -resultBundlePath "$result" \
  -parallel-testing-enabled NO -enableCodeCoverage NO -only-testing:CheckInUITests
