#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."

usage() {
  echo "Usage: scripts/demo-local.sh [--walkthrough]"
  echo "Start an offline chat with the sample guest’s stay, or run the scripted tour."
  echo "Interactive rides persist under .build-local-demo/interactive/basel/."
}
case "${1:-}" in
  -h|--help) usage; exit 0 ;;
  ""|--walkthrough) ;;
  *) usage >&2; exit 2 ;;
esac
if (( $# > 1 )); then usage >&2; exit 2; fi

frameworks="$PWD/Vendor/llama.xcframework/macos-arm64_x86_64"
model="$PWD/Models/ApertusMini.gguf"
if [[ ! -d "$frameworks" || ! -f "$model" ]]; then
  echo "Prepare the local assets once with scripts/prepare-runtime.sh and scripts/prepare-model.sh." >&2
  exit 1
fi
build="$PWD/.build-local-demo"
mkdir -p "$build"
sources=(Sources/HotelCore/*.swift Sources/Concierge/{ApertusEngine,WayfinderTools,KeeraClient,KeeraKeyStore}.swift Sources/LocalDemo/LocalDemo.swift)
binary="$build/bellbot"
for source in "${sources[@]}" scripts/demo-local.sh "$frameworks/llama.framework/llama"; do
  if [[ ! -x "$binary" || "$source" -nt "$binary" ]]; then
    echo "Building the BellBot terminal demo…" >&2
    swiftc -O -swift-version 6 -framework llama -F "$frameworks" \
      -Xlinker -rpath -Xlinker "$frameworks" -module-cache-path "$build/modules" \
      "${sources[@]}" -o "$binary.$$"
    mv "$binary.$$" "$binary"
    break
  fi
done

directory="$build/interactive/basel"
if [[ ${1:-} == --walkthrough ]]; then
  directory=$(mktemp -d "$build/walkthrough.XXXXXX")
fi
export BELLBOT_FORCE_OFFLINE=1
exec "$binary" "$model" "$directory/stay.json" "$@"
