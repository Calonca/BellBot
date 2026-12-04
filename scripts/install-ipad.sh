#!/bin/bash
# Build for a paired physical iPad and launch the locally signed app.
set -euo pipefail
cd "$(dirname "$0")/.."
case "${1:-}" in
  ""|--configure-keera) ;;
  *) echo "Usage: scripts/install-ipad.sh [--configure-keera]" >&2; exit 2 ;;
esac
if [[ -z ${DEVELOPER_DIR:-} && -d /Applications/Xcode.app/Contents/Developer ]]; then
  export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
fi
if ! xcrun --sdk iphoneos --show-sdk-path >/dev/null; then
  echo "Open full Xcode and finish its first-launch setup, including iOS platform support." >&2
  exit 1
fi
scripts/prepare-model.sh
scripts/prepare-runtime.sh
scripts/prepare-speech.sh
bash scripts/prepare-voice-bench.sh

team=${DEVELOPMENT_TEAM:-}
if [[ -z "$team" ]]; then
  # The organizational unit in a development certificate is its signing team.
  team=$(security find-certificate -c 'Apple Development' -p |
    openssl x509 -noout -subject -nameopt sep_multiline | awk -F= '/^[[:space:]]*OU=/{print $2; exit}') || team=""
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
test -s "$app/ggml-tiny.en-q5_1.bin"
test -f "$app/Frameworks/llama.framework/llama"
test -f "$app/Frameworks/whisper.framework/whisper"
codesign --verify --deep --strict "$app"
xcrun devicectl device install app --device "$device" "$app"
check_id=$(uuidgen)
launch=(xcrun devicectl device process launch --quiet --device "$device" --terminate-existing "$bundle_id")
if [[ -n ${BELLBOT_SPEECH_CONFIG_FILE:-} ]]; then
  export DEVICECTL_CHILD_BELLBOT_SPEECH_BOOTSTRAP
  DEVICECTL_CHILD_BELLBOT_SPEECH_BOOTSTRAP=$(cat "$BELLBOT_SPEECH_CONFIG_FILE")
fi
export DEVICECTL_CHILD_BELLBOT_FORCE_OFFLINE=1
export DEVICECTL_CHILD_BELLBOT_OFFLINE_CHECK="$check_id"
if [[ ${1:-} == --configure-keera ]]; then
  if [[ -t 0 ]]; then
    IFS= read -rs -p "Keera API key for this iPad: " gateway_key
    echo >&2
  else
    IFS= read -r gateway_key
  fi
  if [[ -z "$gateway_key" ]]; then echo "Keera key is empty." >&2; exit 2; fi
  DEVICECTL_CHILD_BELLBOT_KEERA_BOOTSTRAP_KEY="$gateway_key" DEVICECTL_CHILD_CONCIERGE_FLOW_CHECK="$check_id" "${launch[@]}"
  unset gateway_key
else
  DEVICECTL_CHILD_CONCIERGE_FLOW_CHECK="$check_id" "${launch[@]}"
fi
unset DEVICECTL_CHILD_BELLBOT_SPEECH_BOOTSTRAP
echo "On first check-in, present the demo passport and confirm the stay. Enroll if prompted, then verify your face."
echo "Waiting for the on-device booking and car test (Ctrl-C leaves the app installed)."
echo "The independent hardware check is saved to Documents/offline-$check_id.txt."
report="$build_dir/check-$check_id.txt"
deadline=$((SECONDS + 600))
while ! xcrun devicectl device copy from --quiet --timeout 10 --device "$device" \
    --domain-type appDataContainer --domain-identifier "$bundle_id" \
    --source "Documents/check-$check_id.txt" --destination "$report" >"$build_dir/receipt-status.log" 2>&1; do
  if (( SECONDS >= deadline )); then
    echo "No test receipt after ten minutes. Check the iPad for the scan prompt or result." >&2
    cat "$build_dir/receipt-status.log" >&2
    exit 1
  fi
  sleep 5
done
cat "$report"
echo
grep -q '^PASS' "$report"
