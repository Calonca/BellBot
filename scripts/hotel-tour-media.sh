#!/usr/bin/env bash
# Puts the "About the hotel" video and its narration into src/web-app/media/.
#   scripts/hotel-tour-media.sh <folder>
# <folder> holds hotel-tour.mp4 (16:9, ~15 s, any size) and hotel-tour-{en,de,fr,it}.m4a.
# The video becomes silent H.264 720p (fast start, under ~6 MB) plus a poster still; the audio is copied.
set -euo pipefail
src="${1:?usage: $0 <folder with hotel-tour.mp4 and hotel-tour-*.m4a>}"
out="$(cd "$(dirname "$0")/.." && pwd)/src/web-app/media"
mkdir -p "$out"
# libx264 where ffmpeg has it, else OpenH264 (Fedora's ffmpeg-free)
if ffmpeg -hide_banner -encoders 2>/dev/null | grep -q ' libx264 '; then
  enc=(-c:v libx264 -preset slow -crf 26 -maxrate 2800k -bufsize 5600k -profile:v high)
else
  enc=(-c:v libopenh264 -b:v 2500k -maxrate 2800k)
fi
ffmpeg -nostdin -loglevel error -y -i "$src/hotel-tour.mp4" -an -t 15 \
  -vf "scale=-2:720,fps=24,format=yuv420p" "${enc[@]}" -movflags +faststart "$out/hotel-tour.mp4"
ffmpeg -nostdin -loglevel error -y -ss 1 -i "$out/hotel-tour.mp4" -frames:v 1 -q:v 4 "$out/hotel-tour.jpg"
for l in en de fr it; do
  [ -f "$src/hotel-tour-$l.m4a" ] && cp "$src/hotel-tour-$l.m4a" "$out/"
done
ls -la "$out"
