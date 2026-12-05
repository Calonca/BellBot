#!/bin/bash
# Build for a paired physical iPad and launch the locally signed app.
set -euo pipefail
cd "$(dirname "$0")/.."
usage() {
  echo "Usage: scripts/install-ipad.sh [--native | --web] [--configure-keera]"
  echo "  BELLBOT_KEERA_KEY_FILE=<file with the Keera API key> sets the key without a prompt (implies --configure-keera)."
  echo "Select BellBot or BellBot Web. With no interface flag, run the BellBot guest walkthrough."
}
variant=
configure_keera=0
for arg in "$@"; do
  case "$arg" in
    --native|--web)
      if [[ -n "$variant" ]]; then usage >&2; exit 2; fi
      variant=${arg#--}
      ;;
    --configure-keera) configure_keera=1 ;;
    --help|-h) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done
if [[ -z ${DEVELOPER_DIR:-} && -d /Applications/Xcode.app/Contents/Developer ]]; then
  export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
fi
if ! xcrun --sdk iphoneos --show-sdk-path >/dev/null; then
  echo "Open full Xcode and finish its first-launch setup, including iOS platform support." >&2
  exit 1
fi
scripts/prepare-model.sh
scripts/prepare-runtime.sh
bash scripts/prepare-voice-bench.sh

build_dir=.build-ipad
web_ui=NO
if [[ "$variant" == web ]]; then
  build_dir="$build_dir/web"
  web_ui=YES
fi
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
BELLBOT_WEB_UI_DEFAULT="$web_ui" scripts/build-shared-ipad.sh "$build_dir" "$device"
app="$build_dir/Build/Products/Release-iphoneos/Concierge.app"
bundle_id=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Info.plist")
xcrun devicectl device install app --device "$device" "$app"
python3 scripts/confirm-ipad-install.py "$device" "$app/Info.plist"
launch=(xcrun devicectl device process launch --quiet --device "$device" --terminate-existing "$bundle_id" -- -BellBotWebUI "$web_ui")
if [[ -n ${BELLBOT_SPEECH_CONFIG_FILE:-} ]]; then
  export DEVICECTL_CHILD_BELLBOT_SPEECH_BOOTSTRAP
  DEVICECTL_CHILD_BELLBOT_SPEECH_BOOTSTRAP=$(cat "$BELLBOT_SPEECH_CONFIG_FILE")
fi
# The hosted BellBot server for live maps and area answers: {"baseURL":"https://…","token":"…"}.
if [[ -n ${BELLBOT_SERVER_CONFIG_FILE:-} ]]; then
  export DEVICECTL_CHILD_BELLBOT_SERVER_BOOTSTRAP
  DEVICECTL_CHILD_BELLBOT_SERVER_BOOTSTRAP=$(cat "$BELLBOT_SERVER_CONFIG_FILE")
fi
if [[ -z "$variant" ]]; then
  check_id=$(uuidgen)
  export DEVICECTL_CHILD_BELLBOT_FORCE_OFFLINE=1
  export DEVICECTL_CHILD_BELLBOT_OFFLINE_CHECK="$check_id"
  export DEVICECTL_CHILD_CONCIERGE_FLOW_CHECK="$check_id"
fi
# The Keera key saved to the iPad's Keychain: the picker lists the Apertus cloud models (8B, 70B, thinking).
if [[ -n ${BELLBOT_KEERA_KEY_FILE:-} ]]; then configure_keera=1; fi
if (( configure_keera )); then
  if [[ -n ${BELLBOT_KEERA_KEY_FILE:-} ]]; then
    gateway_key=$(tr -d '\r\n' < "$BELLBOT_KEERA_KEY_FILE")
  elif [[ -t 0 ]]; then
    IFS= read -rs -p "Keera API key for this iPad: " gateway_key
    echo >&2
  else
    IFS= read -r gateway_key
  fi
  if [[ -z "$gateway_key" ]]; then echo "Keera key is empty." >&2; exit 2; fi
  DEVICECTL_CHILD_BELLBOT_KEERA_BOOTSTRAP_KEY="$gateway_key" "${launch[@]}"
  unset gateway_key
else
  "${launch[@]}"
fi
unset DEVICECTL_CHILD_BELLBOT_SPEECH_BOOTSTRAP DEVICECTL_CHILD_BELLBOT_SERVER_BOOTSTRAP
if [[ -n "$variant" ]]; then exit 0; fi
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
