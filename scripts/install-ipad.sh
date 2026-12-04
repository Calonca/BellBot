#!/bin/bash
# Build for a paired physical iPad and launch the locally signed app.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ -z ${DEVELOPER_DIR:-} && -d /Applications/Xcode.app/Contents/Developer ]]; then
  export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
fi
if ! xcrun --sdk iphoneos --show-sdk-path >/dev/null 2>&1; then
  echo "The iPadOS SDK is unavailable. Finish installing Xcode and its iOS platform support." >&2
  exit 1
fi
scripts/prepare-model.sh
scripts/prepare-runtime.sh

team=${DEVELOPMENT_TEAM:-}
if [[ -z "$team" ]]; then
  # The organizational unit in a development certificate is its signing team.
  team=$(security find-certificate -c 'Apple Development' -p |
    openssl x509 -noout -subject -nameopt sep_multiline | awk -F= '/^[[:space:]]*OU=/{print $2; exit}')
fi
if [[ ! "$team" =~ ^[A-Z0-9]{10}$ ]]; then
  echo "Select an Apple development team in Xcode or provide DEVELOPMENT_TEAM." >&2
  exit 1
fi
build_dir=.build-ipad
mkdir -p "$build_dir"
device=${IPAD_UDID:-}
if [[ -z "$device" ]]; then
  inventory=$(mktemp -d)
  trap 'rm -rf "$inventory"' EXIT
  xcrun devicectl list devices --quiet --json-output "$inventory/list.json"
  device=$(python3 - "$inventory/list.json" <<'PY'
import json, sys
with open(sys.argv[1]) as stream:
    devices = json.load(stream)["result"]["devices"]
wired = [item["hardwareProperties"]["udid"] for item in devices
         if item["hardwareProperties"].get("deviceType") == "iPad"
         and item.get("connectionProperties", {}).get("transportType") == "wired"]
if len(wired) != 1:
    sys.exit("Connect one iPad by USB, or specify IPAD_UDID.")
print(wired[0])
PY
)
fi
bundle_id=${CONCIERGE_BUNDLE_ID:-ch.maisonlimmat.concierge.demo.$(printf '%s' "$team" | tr '[:upper:]' '[:lower:]')}
xcodebuild -project Concierge.xcodeproj -scheme Concierge -configuration Release \
  -destination "id=$device" -derivedDataPath "$build_dir" \
  -allowProvisioningUpdates -allowProvisioningDeviceRegistration \
  DEVELOPMENT_TEAM="$team" PRODUCT_BUNDLE_IDENTIFIER="$bundle_id" build
app="$build_dir/Build/Products/Release-iphoneos/Concierge.app"
test -s "$app/ApertusMini.gguf"
test -f "$app/Frameworks/llama.framework/llama"
codesign --verify --deep --strict "$app"
xcrun devicectl device install app --device "$device" "$app"
check_id=$(uuidgen)
xcrun devicectl device process launch --device "$device" --terminate-existing \
  --environment-variables "{\"CONCIERGE_FLOW_CHECK\":\"$check_id\"}" "$bundle_id"
echo "On the iPad, enroll the demo guest and complete the separate verification scan."
echo "Waiting for the on-device booking and car test (Ctrl-C leaves the app installed)."
report="$build_dir/check-$check_id.txt"
while ! xcrun devicectl device copy from --quiet --timeout 10 --device "$device" \
    --domain-type appDataContainer --domain-identifier "$bundle_id" \
    --source "Documents/check-$check_id.txt" --destination "$report" >/dev/null 2>&1; do
  sleep 5
done
cat "$report"
echo
grep -q '^PASS' "$report"
