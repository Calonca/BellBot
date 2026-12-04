#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p Vendor
archive=Vendor/llama-b12977-xcframework.zip
hash=d67f2446d7ba353cd7145f4fc5ff36f1b92698334ee1fefed81de4bacfbad322
verify() { echo "$hash  $1" | shasum -a 256 --check --status; }
if [[ ! -f "$archive" ]] || ! verify "$archive"; then
  curl --fail --location --retry 3 --output "$archive.part" https://github.com/ggml-org/llama.cpp/releases/download/b12977/llama-b12977-xcframework.zip
  verify "$archive.part"
  mv "$archive.part" "$archive"
fi
staging=$(mktemp -d Vendor/.unpack.XXXXXX)
trap 'rm -rf "$staging"' EXIT
ditto -x -k "$archive" "$staging"
ditto "$staging/build-apple/llama.xcframework" Vendor/llama.xcframework
