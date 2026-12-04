#!/bin/bash
set -euo pipefail
umask 077

fail() { echo "$1" >&2; exit 1; }
if (( $# > 1 )) || [[ "${1:-}" == --help ]]; then
  echo "Usage: scripts/stage-volunteer-id.sh [consenting-volunteer-portrait]"
  echo "For paired USB House Arrest, set BELLBOT_TRANSFER=house-arrest and IPAD_UDID."
  (( $# <= 1 )) && exit 0
  exit 2
fi

project=$(cd "$(dirname "$0")/.." && pwd -P)
issuer="$project/tools/hotel-id/issuer.sh"
if (( $# )); then
  portrait=$1
else
  portrait=$(osascript <<'APPLESCRIPT'
try
    return POSIX path of (choose file with prompt "Choose a portrait the volunteer has agreed to use for this BellBot test." of type {"public.image"})
on error number -128
    return ""
end try
APPLESCRIPT
)
  [[ -n "$portrait" ]] || { echo "Selection cancelled."; exit 0; }
fi
[[ -f "$portrait" && -r "$portrait" ]] || fail "Choose a readable local still image."
size=$(stat -f %z -- "$portrait")
(( size > 0 && size <= 33554432 )) || fail "The portrait must be between 1 byte and 32 MiB."

export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
bundle=ch.maisonlimmat.concierge.demo.4l6u97bvmp
transfer=${BELLBOT_TRANSFER:-devicectl}
case "$transfer" in
house-arrest)
  [[ -n "${IPAD_UDID:-}" ]] || fail "Set IPAD_UDID to the intended paired M4 iPad."
  paired=("${BELLBOT_USB_PYTHON:-python3}" "$project/tools/hotel-id/paired_usb.py" "$IPAD_UDID" "$bundle")
  "${paired[@]}"
  ;;
devicectl)
device=$(xcrun devicectl list devices --quiet --json-output - | python3 -c '
import json, sys
requested = sys.argv[1]
matches = []
for device in json.load(sys.stdin)["result"]["devices"]:
    hw = device["hardwareProperties"]
    if (hw.get("productType") in {"iPad16,3", "iPad16,4", "iPad16,5", "iPad16,6"}
        and hw.get("reality") == "physical"
        and device["connectionProperties"].get("tunnelState") == "connected"
        and (not requested or hw["udid"] == requested)):
        matches.append(hw["udid"])
if len(matches) != 1:
    sys.exit("Connect and unlock the paired M4 iPad. With multiple M4 iPads, set IPAD_UDID.")
print(matches[0])
' "${IPAD_UDID:-}")
domain=(--device "$device" --domain-type appDataContainer --domain-identifier "$bundle" --quiet)
  ;;
*) fail "BELLBOT_TRANSFER must be devicectl or house-arrest." ;;
esac

support=$(cd "$HOME/Library/Application Support" && pwd -P)
state="$support/BellBot Volunteer ID"
[[ "$state/" != "$project/"* && ! -L "$state" ]] || fail "The issuer must reside outside the checkout in a local directory."
[[ -d "$state" ]] || mkdir -m 700 -- "$state"
private_dir() { [[ -d "$1" && ! -L "$1" && -O "$1" && $(stat -f %Lp -- "$1") == 700 ]]; }
private_dir "$state" || fail "The BellBot issuer storage must belong to you with mode 700."
keys="$state/issuer"
if [[ ! -e "$keys" && ! -L "$keys" ]]; then
  "$issuer" init "$keys"
fi
private_dir "$keys" || fail "Existing issuer directory must belong to you with mode 700."
for key in "$keys/issuer.private" "$keys/public.bellbotkey"; do
  [[ -f "$key" && ! -L "$key" && -O "$key" && $(stat -f %Lp -- "$key") == 600 ]] ||
    fail "Existing issuer keys must be regular files owned by you with mode 600."
done

scratch=$(mktemp -d "${TMPDIR:-/tmp}/bellbot-stage.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
public=bellbot-demo-public.key
guest=bellbot-demo-guest.bellbotid
# issue checks the key pair, signature, portrait limits, reservation and expiration before writing.
"$issuer" issue "$keys" ML-2048 "$portrait" "$scratch/$guest"
cp -- "$keys/public.bellbotkey" "$scratch/$public"
if [[ "$transfer" == house-arrest ]]; then
  "${paired[@]}" "$scratch"
else
  for name in "$public" "$guest"; do
    xcrun devicectl device copy to "${domain[@]}" --source "$scratch/$name" --destination "Documents/$name"
    xcrun devicectl device copy from "${domain[@]}" --source "Documents/$name" --destination "$scratch/received"
    cmp -s "$scratch/$name" "$scratch/received" || fail "Device copy verification failed for $name."
    rm -- "$scratch/received"
  done
fi
echo "Verified both staged files on the paired M4 iPad. The ML-2048 demo ID expires in 24 hours."
