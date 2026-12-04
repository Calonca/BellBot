#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
sources=(Sources/HotelCore/ActionClassifier.swift Sources/HotelCore/ReservationStore.swift Sources/Concierge/KeeraClient.swift)
swiftc -swift-version 6 "${sources[@]}" Tests/KeeraChecks/KeeraClientChecks.swift -o "$work/contract"
"$work/contract"
if [[ ${1:-} == --live ]]; then
  swiftc -swift-version 6 "${sources[@]}" Tests/KeeraChecks/KeeraLiveFlowChecks.swift -o "$work/live"
  if [[ -t 0 ]]; then
    IFS= read -rs -p "Keera API key: " key
    echo >&2
    printf '%s\n' "$key" | "$work/live"
  else
    "$work/live"
  fi
fi
