#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p Vendor Models
fetch_verified() {
  local dest=$1 hash=$2 url=$3
  if [[ -s "$dest" ]] && echo "$hash  $dest" | shasum -a 256 --check --status; then return; fi
  curl --fail --location --retry 3 "$url" --output "$dest.part"
  echo "$hash  $dest.part" | shasum -a 256 --check --status
  mv "$dest.part" "$dest"
}
fetch_verified Models/ggml-tiny.en-q5_1.bin c77c5766f1cef09b6b7d47f21b546cbddd4157886b3b5d6d4f709e91e66c7c2b \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-tiny.en-q5_1.bin
archive=Vendor/whisper-v1.8.2.zip
fetch_verified "$archive" 3ffeec1df254d908f01ee3d87bf0aedb8fbc8f29cbf50dc8702741bb85381385 \
  https://github.com/ggml-org/whisper.cpp/releases/download/v1.8.2/whisper-v1.8.2-xcframework.zip
staging=$(mktemp -d Vendor/.speech.XXXXXX)
trap 'rm -rf "$staging"' EXIT
ditto -x -k "$archive" "$staging"
ditto "$staging/build-apple/whisper.xcframework" Vendor/whisper.xcframework
