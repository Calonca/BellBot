#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p Models
model=Models/ApertusMini.gguf
hash=45adddbb065e6c6dd6f8e9153ba3b0fa3a376699117b60e064a08cfb8bd940de
verify() { echo "$hash  $1" | shasum -a 256 --check --status; }
if [[ -f "$model" ]] && verify "$model"; then exit 0; fi
url=https://huggingface.co/mradermacher/Apertus-v1.1-1.5B-Instruct-GGUF/resolve/cec44a8c27def2fad9785a3c6a8209f8d6fbda30/Apertus-v1.1-1.5B-Instruct.Q4_K_M.gguf
curl --fail --location --retry 3 --continue-at - --output "$model.part" "$url"
if ! verify "$model.part"; then
  echo "Model checksum failed. Remove $model.part and retry." >&2
  exit 1
fi
mv "$model.part" "$model"
