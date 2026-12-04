#!/bin/bash
# Build the standalone 8B test, then run and read it on a physical iPad.
set -euo pipefail
cd "$(dirname "$0")/.."

usage() {
  cat <<'USAGE'
Usage: scripts/test-ipad-8b.sh [--launch-only | --build-only | --unsigned-build]
       scripts/test-ipad-8b.sh --collect [run-id]
       scripts/test-ipad-8b.sh --status [run-id]

The default builds, installs, launches, and waits for a result. --launch-only
returns just after launch. --build-only builds and signs for the connected iPad.
--unsigned-build only compiles the app. --collect waits for the last or selected
run. --status reads it once and exits 0 for PASS, 1 for FAIL, or 3 for pending.
Receipts are saved in .build-identity-8b/runs/<run-id>/.
Set APERTUS_GPU_LAYERS=0 for a CPU comparison or a positive number for partial Metal offload.
Set IPAD_UDID to select an iPad, DEVELOPMENT_TEAM to select a signing team,
or APERTUS_WAIT_SECONDS to change the wait limit (default 7200 seconds).
USAGE
}

mode=${1:-run}
case "$mode" in
  -h|--help) usage; exit 0 ;;
  --collect|--status) [[ $# -le 2 ]] || { usage >&2; exit 2; } ;;
  run|--launch-only|--build-only|--unsigned-build) [[ $# -le 1 ]] || { usage >&2; exit 2; } ;;
  *) usage >&2; exit 2 ;;
esac
if [[ -z ${DEVELOPER_DIR:-} && -d /Applications/Xcode.app/Contents/Developer ]]; then
  export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
fi

build_dir="$PWD/.build-identity-8b/DerivedData"
runs="$PWD/.build-identity-8b/runs"
mkdir -p "$runs"
scratch=$(mktemp -d "$runs/.session.XXXXXX")
trap 'rm -rf "$scratch"' EXIT

if [[ "$mode" == --collect || "$mode" == --status ]]; then
  if [[ -n ${2:-} ]]; then
    run_id=$2
  elif [[ -s "$runs/last-run" ]]; then
    run_id=$(cat "$runs/last-run")
  else
    echo "No 8B run recorded. Launch the test first." >&2
    exit 2
  fi
  [[ "$run_id" =~ ^[[:alnum:]][[:alnum:]_-]*$ ]] || { echo "Invalid run ID." >&2; exit 2; }
  run_dir="$runs/$run_id"
  device=$(cat "$run_dir/device")
  bundle_id=$(cat "$run_dir/bundle-id")
else
  if [[ ! -s Vendor/llama.xcframework/ios-arm64/llama.framework/llama ]]; then
    scripts/prepare-runtime.sh
  fi
  xcrun --sdk iphoneos --show-sdk-path >/dev/null
  target=Apertus8BTest
  build=(xcodebuild -quiet -project "Tests/iPad8BProject/$target.xcodeproj" -scheme "$target"
    -configuration Release -derivedDataPath "$build_dir" COMPILER_INDEX_STORE_ENABLE=NO
    CLANG_MODULE_CACHE_PATH="$PWD/.build-ipad/ModuleCache.noindex")
  if [[ "$mode" == --unsigned-build ]]; then
    "${build[@]}" -destination generic/platform=iOS CODE_SIGNING_ALLOWED=NO build
    echo "Unsigned app built at $build_dir/Build/Products/Release-iphoneos/$target.app"
    exit 0
  fi
  team=${DEVELOPMENT_TEAM:-}
  if [[ -z "$team" ]]; then
    team=$(security find-certificate -c 'Apple Development' -p |
      openssl x509 -noout -subject -nameopt sep_multiline |
      awk -F= '/^[[:space:]]*OU=/{print $2; exit}') || team=""
  fi
  [[ "$team" =~ ^[A-Z0-9]{10}$ ]] || { echo "Specify an Apple DEVELOPMENT_TEAM or configure signing in Xcode." >&2; exit 1; }
  bundle_id="ch.maisonlimmat.apertus8btest.$(printf '%s' "$team" | tr '[:upper:]' '[:lower:]')"
  xcrun devicectl list devices --quiet --json-output "$scratch/devices.json"
  device=$(python3 - "$scratch/devices.json" "${IPAD_UDID:-}" <<'PY'
import json, sys
with open(sys.argv[1]) as stream:
    devices = json.load(stream)["result"]["devices"]
matches = []
for item in devices:
    hw = item["hardwareProperties"]
    connection = item.get("connectionProperties", {})
    if hw.get("deviceType") != "iPad" or hw.get("reality") != "physical":
        continue
    if sys.argv[2]:
        if sys.argv[2].lower() not in {hw["udid"].lower(), item["identifier"].lower()}:
            continue
    elif connection.get("transportType") not in {"wired", "localNetwork"} and connection.get("tunnelState") != "connected":
        continue
    matches.append(hw["udid"])
if len(matches) != 1:
    sys.exit("Connect one physical iPad, or specify the paired iPad with IPAD_UDID.")
print(matches[0])
PY
)
  "${build[@]}" -destination "id=$device" -allowProvisioningUpdates -allowProvisioningDeviceRegistration \
    DEVELOPMENT_TEAM="$team" PRODUCT_BUNDLE_IDENTIFIER="$bundle_id" build
  app="$build_dir/Build/Products/Release-iphoneos/$target.app"
  test -s "$app/Frameworks/llama.framework/llama"
  codesign --verify --deep --strict "$app"
  [[ "$mode" != --build-only ]] || { echo "Signed $app"; exit 0; }
  xcrun devicectl device install app --device "$device" "$app"
  run_id=$(uuidgen)
  run_dir="$runs/$run_id"
  mkdir "$run_dir"
  printf '%s\n' "$device" >"$run_dir/device"
  printf '%s\n' "$bundle_id" >"$run_dir/bundle-id"
  if [[ -n ${APERTUS_GPU_LAYERS:-} ]]; then
    export DEVICECTL_CHILD_APERTUS_GPU_LAYERS="$APERTUS_GPU_LAYERS"
  fi
  DEVICECTL_CHILD_APERTUS_RUN_ID="$run_id" xcrun devicectl device process launch \
    --device "$device" --terminate-existing "$bundle_id"
  printf '%s\n' "$run_id" >"$scratch/latest"
  mv -f "$scratch/latest" "$runs/last-run"
  echo "Launched 8B smoke test $run_id. Keep the iPad unlocked with the test in the foreground."
  [[ "$mode" != --launch-only ]] || exit 0
fi

copy_receipt() {
  local name=$1
  rm -f "$scratch/$name.txt"
  if xcrun devicectl device copy from --quiet --timeout 10 --device "$device" \
    --domain-type appDataContainer --domain-identifier "$bundle_id" \
    --source "Documents/$name.txt" --destination "$scratch/$name.txt" >"$scratch/$name.log" 2>&1 &&
    grep -Fxq "RUN_ID=$run_id" "$scratch/$name.txt"; then
    mv -f "$scratch/$name.txt" "$run_dir/$name.txt"
  fi
}

wait_seconds=${APERTUS_WAIT_SECONDS:-7200}
[[ "$wait_seconds" =~ ^[1-9][0-9]*$ ]] || { echo "APERTUS_WAIT_SECONDS must be a positive integer." >&2; exit 2; }
deadline=$((SECONDS + wait_seconds))
while :; do
  if [[ ! -f "$run_dir/result.txt" ]]; then
    copy_receipt progress
    copy_receipt result
  fi
  if [[ -s "$run_dir/result.txt" ]]; then
    cat "$run_dir/result.txt"
    echo
    grep -Fxq 'PASS' "$run_dir/result.txt"
    exit
  fi
  if [[ -f "$run_dir/progress.txt" ]]; then
    if ! cmp -s "$run_dir/progress.txt" "$scratch/last-progress"; then
      cp "$run_dir/progress.txt" "$scratch/last-progress"
      cat "$scratch/last-progress"
      echo
    fi
  elif [[ "$mode" == --status ]]; then
    echo "Awaiting first progress receipt for $run_id." >&2
    cat "$scratch/progress.log" >&2
  fi
  [[ "$mode" != --status ]] || exit 3
  if (( SECONDS >= deadline )); then
    echo "No final receipt for $run_id after $wait_seconds seconds. Resume with --collect $run_id." >&2
    cat "$scratch/result.log" >&2
    exit 3
  fi
  sleep 5
done
