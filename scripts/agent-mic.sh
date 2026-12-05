#!/usr/bin/env bash
# Per-agent virtual microphone and speaker channels on the host's PipeWire (PulseAudio interface), so
# every agent testing the browser voice demo speaks to its own headless browser with real audio,
# hears only its own BellBot, and never touches the owner's microphone, speakers or defaults.
#
#   scripts/agent-mic.sh up <id>                  create the channel pair (idempotent), print the env to use
#   scripts/agent-mic.sh env <id>                 print the env again (PULSE_SOURCE, PULSE_SINK, PULSE_PROP)
#   scripts/agent-mic.sh say <id> <file.wav>      play a WAV into the agent's mic (blocks until done)
#   scripts/agent-mic.sh say <id> --text "..." [--lang en|fr|it|de|es|pt] [--tts http://127.0.0.1:8791/api/tts]
#   scripts/agent-mic.sh record <id> <out.wav> [--seconds N]   capture what BellBot said into the agent's speaker
#   scripts/agent-mic.sh echo <id> on [--volume 30%] | off     mix the speaker back into the mic (barge-in on echo)
#   scripts/agent-mic.sh down <id>                unload only this agent's modules
#   scripts/agent-mic.sh ls                       list agent channels and their age
#   scripts/agent-mic.sh reap [--hours 6]         unload channels older than N hours (any agent)
#
# Per agent <id> (sanitized to [a-z0-9_], 24 chars):
#   bb_mic_<id>       null sink (mono 48 kHz): what `say` plays into
#   bb_mic_<id>_src   remap source on its monitor: the browser's microphone (PULSE_SOURCE)
#   bb_spk_<id>       null sink (stereo 48 kHz): the browser's speaker (PULSE_SINK); `record` reads its monitor
# Every module carries bb.agent=<id> bb.created=<epoch> in its arguments, which is how down/ls/reap find them.
# The owner's default sink and source are never changed; `up` checks that and undoes itself if they moved.
set -euo pipefail

die() { echo "agent-mic: $*" >&2; exit 2; }
command -v pactl >/dev/null || die "pactl not found (PipeWire's pulse interface is required)"
pactl info >/dev/null 2>&1 || die "pactl cannot reach the sound server"

sanitize() {
  local s
  s=$(printf '%s' "${1:-}" | tr 'A-Z' 'a-z' | tr -c 'a-z0-9_\n' '_' | tr -d '\n' | tr -s '_' | sed 's/^_*//; s/_*$//' | cut -c1-24)
  [[ -n "$s" && "$s" =~ [a-z0-9] ]] || die "an agent id is required ([a-z0-9_], up to 24 chars)"
  printf '%s' "$s"
}

# Module ids whose arguments carry bb.agent=<id> exactly (followed by a space or the end).
modules_of() { pactl list short modules | awk -F'\t' -v tag="bb.agent=$1" '{ a = $3 " "; if (index(a, tag " ")) print $1 }'; }

has_sink() { pactl list short sinks | awk -F'\t' -v n="$1" '$2 == n { f = 1 } END { exit !f }'; }
has_source() { pactl list short sources | awk -F'\t' -v n="$1" '$2 == n { f = 1 } END { exit !f }'; }

print_env() {
  local id=$1
  echo "export PULSE_SOURCE=bb_mic_${id}_src"
  echo "export PULSE_SINK=bb_spk_${id}"
  # A distinct application name keeps the session manager's per-app stream memory away from the owner's browser.
  echo "export PULSE_PROP='application.name=bellbot-agent-${id}'"
  echo "export BB_AGENT_MIC=${id}"
}

cmd_up() {
  local id; id=$(sanitize "${1:-}")
  local dsink dsrc now tag
  dsink=$(pactl get-default-sink); dsrc=$(pactl get-default-source)
  now=$(date +%s); tag="bb.agent=${id} bb.created=${now}"
  if ! has_sink "bb_mic_${id}"; then
    pactl load-module module-null-sink sink_name="bb_mic_${id}" rate=48000 channels=1 channel_map=mono \
      "sink_properties=device.description=bb_mic_${id} node.passive=true ${tag}" >/dev/null
  fi
  if ! has_source "bb_mic_${id}_src"; then
    pactl load-module module-remap-source source_name="bb_mic_${id}_src" master="bb_mic_${id}.monitor" \
      channels=1 channel_map=mono "source_properties=device.description=bb_mic_${id}_src ${tag}" >/dev/null
  fi
  if ! has_sink "bb_spk_${id}"; then
    pactl load-module module-null-sink sink_name="bb_spk_${id}" rate=48000 channels=2 \
      "sink_properties=device.description=bb_spk_${id} node.passive=true ${tag}" >/dev/null
  fi
  if [[ "$(pactl get-default-sink)" != "$dsink" || "$(pactl get-default-source)" != "$dsrc" ]]; then
    pactl set-default-sink "$dsink"; pactl set-default-source "$dsrc"
    cmd_down "$id" >/dev/null
    die "creating the channel moved the owner's default device; restored it and removed the channel"
  fi
  print_env "$id"
}

cmd_down() {
  local id; id=$(sanitize "${1:-}")
  local m n=0
  # Loopbacks and the remap source first, sinks last, so nothing is left pointing at a missing node.
  for m in $(modules_of "$id" | sort -rn); do pactl unload-module "$m" 2>/dev/null && n=$((n + 1)) || true; done
  echo "agent-mic: ${id}: unloaded ${n} module(s)"
}

cmd_ls() {
  local now; now=$(date +%s)
  pactl list short modules | awk -F'\t' -v now="$now" '
    match($3, /bb\.agent=[a-z0-9_]+/) {
      id = substr($3, RSTART + 9, RLENGTH - 9)
      c = 0; if (match($3, /bb\.created=[0-9]+/)) c = substr($3, RSTART + 11, RLENGTH - 11) + 0
      if (!(id in born) || c < born[id]) born[id] = c
      n[id]++; if (index($3, "module-loopback") || $2 == "module-loopback") echo[id] = 1
    }
    END {
      for (id in n) printf "%-24s modules=%d age=%dm%s\n", id, n[id], (now - born[id]) / 60, (id in echo) ? " echo=on" : ""
    }'
}

cmd_reap() {
  local hours=6
  [[ "${1:-}" == "--hours" ]] && hours=${2:?}
  local cutoff=$(( $(date +%s) - hours * 3600 ))
  pactl list short modules | awk -F'\t' -v cut="$cutoff" '
    match($3, /bb\.created=[0-9]+/) && index($3, "bb.agent=") { if (substr($3, RSTART + 11, RLENGTH - 11) + 0 < cut) print $1 }' |
    sort -rn | while read -r m; do pactl unload-module "$m" 2>/dev/null && echo "agent-mic: reaped module $m"; done
  true
}

need_channel() { has_sink "bb_mic_$1" && has_sink "bb_spk_$1" || die "no channel for '$1'; run: scripts/agent-mic.sh up $1"; }

cmd_say() {
  local id; id=$(sanitize "${1:-}"); shift || true
  need_channel "$id"
  local file="" text="" lang="en" tts="${BB_TTS_URL:-http://127.0.0.1:8791/api/tts}"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --text) text=${2:?}; shift 2 ;;
      --lang) lang=${2:?}; shift 2 ;;
      --tts) tts=${2:?}; shift 2 ;;
      *) file=$1; shift ;;
    esac
  done
  if [[ -n "$text" ]]; then
    local dir; dir=$(mktemp -d)
    trap 'rm -rf "$dir"' RETURN
    local body; body=$(TEXT="$text" LANG_="$lang" python3 -c 'import json,os; print(json.dumps({"text": os.environ["TEXT"], "lang": os.environ["LANG_"]}))')
    curl -fsS -m 60 -H 'Content-Type: application/json' -d "$body" -o "$dir/say.wav" "$tts" || die "TTS failed at $tts"
    file="$dir/say.wav"
  fi
  [[ -f "$file" ]] || die "say: pass a WAV file or --text \"...\""
  paplay --device="bb_mic_${id}" --client-name="bellbot-agent-${id}-say" "$file"
}

cmd_record() {
  local id; id=$(sanitize "${1:-}"); shift || true
  need_channel "$id"
  local out="${1:-}" secs=""; shift || true
  [[ -n "$out" ]] || die "record: pass an output .wav"
  [[ "${1:-}" == "--seconds" ]] && secs=${2:?}
  if [[ -n "$secs" ]]; then
    timeout --signal=INT "$secs" parecord --device="bb_spk_${id}.monitor" --client-name="bellbot-agent-${id}-rec" \
      --file-format=wav --channels=1 --rate=16000 "$out" || true
  else
    exec parecord --device="bb_spk_${id}.monitor" --client-name="bellbot-agent-${id}-rec" --file-format=wav --channels=1 --rate=16000 "$out"
  fi
}

cmd_echo() {
  local id; id=$(sanitize "${1:-}"); shift || true
  need_channel "$id"
  local mode="${1:-on}" vol="30%"; shift || true
  [[ "${1:-}" == "--volume" ]] && vol=${2:?}
  local m
  for m in $(pactl list short modules | awk -F'\t' -v tag="bb.agent=${id}" '$2 == "module-loopback" { a = $3 " "; if (index(a, tag " ")) print $1 }'); do
    pactl unload-module "$m"
  done
  [[ "$mode" == "off" ]] && { echo "agent-mic: ${id}: echo off"; return; }
  # The speaker's monitor into the mic sink: BellBot hears its own voice, as a kiosk with speakers does.
  m=$(pactl load-module module-loopback source="bb_spk_${id}.monitor" sink="bb_mic_${id}" latency_msec=30 \
    source_dont_move=true sink_dont_move=true "sink_input_properties=bb.agent=${id} bb.created=$(date +%s)")
  sleep 0.3
  local si
  si=$(pactl list short sink-inputs | awk -F'\t' -v m="$m" '$2 == m { print $1; exit }')
  [[ -n "$si" ]] && pactl set-sink-input-volume "$si" "$vol"
  echo "agent-mic: ${id}: echo on at ${vol} (module ${m})"
}

sub=${1:-}; shift || true
case "$sub" in
  up) cmd_up "$@" ;;
  env) id=$(sanitize "${1:-}"); need_channel "$id"; print_env "$id" ;;
  say) cmd_say "$@" ;;
  record) cmd_record "$@" ;;
  echo) cmd_echo "$@" ;;
  down) cmd_down "$@" ;;
  ls) cmd_ls ;;
  reap) cmd_reap "$@" ;;
  *) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
