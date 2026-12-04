#!/bin/bash
# Build from this Mac's prepared checkout using its Xcode signing credentials.
set -euo pipefail
# The enclosing state directory is private. Use normal iOS bundle file modes.
umask 022

fail() { echo "$*" >&2; exit 1; }
if [[ $# -lt 1 || $# -gt 2 || -z ${1:-} ]]; then
  echo "Usage: scripts/build-shared-ipad.sh DERIVED_DATA_DIRECTORY [DEVICE_ID]" >&2
  exit 2
fi
mkdir -p -- "$1"
derived=$(cd -- "$1" && pwd -P)
cd "$(dirname "$0")/.."

if [[ -z ${DEVELOPER_DIR:-} && -d /Applications/Xcode.app/Contents/Developer ]]; then
  export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
fi
xcrun --sdk iphoneos --show-sdk-path >/dev/null || fail "Complete the iOS platform setup in Xcode."

[[ -s Models/ApertusMini.gguf ]] || fail "Prepare the language model with scripts/prepare-model.sh."
[[ -s Vendor/llama.xcframework/Info.plist ]] || fail "Prepare the runtime with scripts/prepare-runtime.sh."
[[ -s Models/ggml-tiny.en-q5_1.bin && -s Vendor/whisper.xcframework/Info.plist ]] ||
  fail "Prepare speech support with scripts/prepare-speech.sh."

team=${DEVELOPMENT_TEAM:-}
if [[ -z "$team" ]]; then
  team=$(security find-certificate -c 'Apple Development' -p |
    openssl x509 -noout -subject -nameopt sep_multiline |
    awk -F= '/^[[:space:]]*OU=/{print $2; exit}') || team=""
fi
[[ "$team" =~ ^[A-Z0-9]{10}$ ]] || fail "Configure an Apple Development signing identity or set DEVELOPMENT_TEAM."
bundle_id=${CONCIERGE_BUNDLE_ID:-ch.maisonlimmat.concierge.demo.$(printf '%s' "$team" | tr '[:upper:]' '[:lower:]')}
app="$derived/Build/Products/Release-iphoneos/Concierge.app"
web_ui=${BELLBOT_WEB_UI_DEFAULT:-NO}
[[ "$web_ui" == YES || "$web_ui" == NO ]] || fail "BELLBOT_WEB_UI_DEFAULT must be YES or NO."
display_name=BellBot
if [[ "$web_ui" == YES ]]; then
  bundle_id="$bundle_id.web"
  display_name="BellBot Web"
fi

# Xcode's resource copier writes a second full copy of the 935 MiB model.
# Stage it in the bundle before signing, sharing APFS blocks with the prepared model.
mkdir -p "$app"
if ! cmp -s Models/ApertusMini.gguf "$app/ApertusMini.gguf"; then
  /bin/cp -c Models/ApertusMini.gguf "$app/ApertusMini.gguf"
  # The model is staged outside Xcode's dependency graph. Invalidate an older seal.
  rm -f "$app/_CodeSignature/CodeResources"
fi

destination=(-destination 'generic/platform=iOS')
if [[ -n ${2:-} ]]; then
  destination=(-destination "id=$2" -allowProvisioningDeviceRegistration)
fi
build_plist="$derived/BellBot-Info.plist"
python3 - "$build_plist" <<'PY'
import os
import pathlib
import plistlib
import shlex
import sys
import tempfile

key = os.environ.get("GOOGLE_MAPS_IOS_KEY", "").strip()
dotenv = pathlib.Path(".env")
if not key and dotenv.is_file():
    for line in dotenv.read_text().splitlines():
        name, _, value = line.strip().removeprefix("export ").partition("=")
        if name.strip() == "GOOGLE_MAPS_IOS_KEY":
            fields = shlex.split(value, comments=True)
            key = fields[0] if fields else ""

info = plistlib.loads(pathlib.Path("Concierge-Info.plist").read_bytes())
if key:
    info["BellBotGoogleMapsKey"] = key
output = pathlib.Path(sys.argv[1])
data = plistlib.dumps(info)
if not output.exists() or data != output.read_bytes():
    with tempfile.NamedTemporaryFile(dir=output.parent, delete=False) as stream:
        stream.write(data)
    os.replace(stream.name, output)
PY
unset GOOGLE_MAPS_IOS_KEY
xcrun xcodebuild -quiet -project Concierge.xcodeproj -scheme Concierge -configuration Release \
  "${destination[@]}" -derivedDataPath "$derived" -allowProvisioningUpdates \
  DEVELOPMENT_TEAM="$team" PRODUCT_BUNDLE_IDENTIFIER="$bundle_id" \
  INFOPLIST_FILE="$build_plist" \
  BELLBOT_WEB_UI_DEFAULT="$web_ui" BELLBOT_DISPLAY_NAME="$display_name" \
  EXCLUDED_SOURCE_FILE_NAMES=ApertusMini.gguf COMPILER_INDEX_STORE_ENABLE=NO build

for resource in Concierge ApertusMini.gguf ggml-tiny.en-q5_1.bin web-app/index.html web-app/js/app.js \
  robot-sim/index.html render_lobby.png \
  Frameworks/llama.framework/llama Frameworks/whisper.framework/whisper embedded.mobileprovision; do
  [[ -s "$app/$resource" ]] || fail "The built app is missing $resource."
done
codesign --verify --deep --strict "$app"

python3 - "$app" "$team" "$bundle_id" "$web_ui" "$display_name" "$build_plist" <<'PY'
import datetime
import fnmatch
import pathlib
import plistlib
import subprocess
import sys

app = pathlib.Path(sys.argv[1])
team, bundle, web_ui, display_name, build_plist = sys.argv[2:]
def read_output(command):
    return plistlib.loads(subprocess.check_output(command))

profile = read_output(["security", "cms", "-D", "-i", str(app / "embedded.mobileprovision")])
with (app / "Info.plist").open("rb") as stream:
    info = plistlib.load(stream)
    actual_bundle = info["CFBundleIdentifier"]
expected = plistlib.loads(pathlib.Path(build_plist).read_bytes())
if info.get("BellBotGoogleMapsKey") != expected.get("BellBotGoogleMapsKey"):
    sys.exit("Unexpected Google Maps configuration in the built app.")
if info.get("BellBotWebUIDefault") != web_ui:
    sys.exit("Unexpected guest interface in the built app.")
if info.get("CFBundleDisplayName") != display_name:
    sys.exit("Unexpected Home Screen name in the built app.")
if actual_bundle != bundle or team not in profile.get("TeamIdentifier", []):
    sys.exit("Unexpected bundle identifier or provisioning team.")
if profile["ExpirationDate"] <= datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None):
    sys.exit("The embedded provisioning profile has expired.")
if not profile.get("ProvisionedDevices"):
    sys.exit("The embedded provisioning profile does not cover any registered devices.")
prefixes = profile.get("ApplicationIdentifierPrefix", [])
allowed = profile.get("Entitlements", {}).get("application-identifier", "")
identifiers = [f"{prefix}.{bundle}" for prefix in prefixes]
if not any(fnmatch.fnmatchcase(identifier, allowed) for identifier in identifiers):
    sys.exit("The provisioning profile does not cover the built app identifier.")
PY
echo "Verified signed iPad app at $app"
