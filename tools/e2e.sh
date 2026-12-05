#!/usr/bin/env bash
# e2e.sh — BellBot's only check: the live demo server, end to end, no Mac, no iPad, no API key.
#
# Run this before a demo. It starts a stub OpenAI-compatible endpoint that speaks SSE (pi-ai
# streams, so a plain JSON body is the trap that cost an hour: the concierge answers "Keera
# couldn't answer right now." and the failure looks like a server bug), starts the real server
# on a free port against a throwaway SQLite store, and proves as facts:
#
#   1. GET / redirects 302 to /web-app/, and the page loads;
#   2. GET /durable/status answers piDurable 1.8.0;
#   3. three quality strikes through the bridge count 1, 2, 3 and block only on the third,
#      with the exact guest texts, and a sticky noMatch survives confirm and session.end;
#   4. concierge.route through the Harness returns the action, and the same requestId replayed
#      returns the same body with exactly one model turn at the stub (exactly-once, live);
#   5. /api/dev/answer streams the reply as plain text, and lang "de" puts
#      "The guest speaks German: answer in German." into the system prompt;
#   6. the store survives a restart on the same file, and a replayed strike is not counted again;
#   7. a sticky noMatch is not cleared by confirm or session.end, and a blocked stay cannot scan.
#
# Any failure exits non-zero. Everything started here is killed on exit, including on failure.
set -uo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$root"

# The guard is part of the check: a test file in the tree fails the run before anything starts.
bash tools/no-tests.sh || exit 1

command -v node >/dev/null || { echo "e2e: node is required" >&2; exit 2; }
command -v python3 >/dev/null || { echo "e2e: python3 is required (JSON assertions)" >&2; exit 2; }
command -v curl >/dev/null || { echo "e2e: curl is required" >&2; exit 2; }

# Scratch goes where TMPDIR says (this machine's TMPDIR is not RAM-backed /tmp).
work="$(mktemp -d "${TMPDIR:-/tmp}/bellbot-e2e.XXXXXX")"
stub_pid=""
server_pid=""
base=""
fails=0

cleanup() {
  [ -n "$server_pid" ] && kill "$server_pid" 2>/dev/null
  [ -n "$stub_pid" ] && kill "$stub_pid" 2>/dev/null
  [ -n "$server_pid" ] && wait "$server_pid" 2>/dev/null
  [ -n "$stub_pid" ] && wait "$stub_pid" 2>/dev/null
  if [ "$fails" -eq 0 ]; then rm -rf "$work"; else echo "e2e: logs kept in $work"; fi
}
trap cleanup EXIT

say()  { printf '%s\n' "$*"; }
ok()   { say "ok   $1"; }
bad()  { say "FAIL $1 — $2"; fails=$((fails + 1)); }

# check <label> <expected> <actual>
check() {
  if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "expected [$2], got [$3]"; fi
}

# jget <file> <dotted.path> — read one JSON field; missing or wrong JSON is the empty string.
jget() {
  python3 - "$1" "$2" <<'PY' 2>/dev/null
import json, sys
try:
    v = json.load(open(sys.argv[1]))
    for part in sys.argv[2].split("."):
        v = v[int(part)] if isinstance(v, list) else v[part]
    print(v if not isinstance(v, (dict, list)) else json.dumps(v))
except Exception:
    pass
PY
}

post() { # post <path> <json> <outfile>
  curl -sS --max-time 15 -o "$3" -w '%{http_code}' -X POST "${base}$1" \
    -H 'content-type: application/json' -d "$2"
}

## ------------------------------------------------------------ start the stub and the server

node tools/e2e-stub.mjs --port-file "$work/stub.port" --capture "$work/captures.jsonl" \
  >"$work/stub.log" 2>&1 &
stub_pid=$!
touch "$work/captures.jsonl"

for _ in $(seq 1 40); do [ -s "$work/stub.port" ] && break; sleep 0.25; done
[ -s "$work/stub.port" ] || { echo "e2e: the stub never wrote its port" >&2; exit 2; }
stub_port="$(cat "$work/stub.port")"

start_server() {
  # Truncate before the subshell starts: the parent parses the port out of this file, and a
  # second start that read the *first* server's banner would poll a dead port for the whole
  # timeout. That race is why a green run on one machine went red on another.
  # No area tools: Google without a key leaves them off, so the test reaches no public map service
  # (OpenStreetMap needs no key and would offer them).
  : > "$work/server.log"
  ( cd src/server && exec env \
      BELLBOT_HOST=127.0.0.1 BELLBOT_PORT=0 \
      BELLBOT_DURABLE_STORE="$work/state.sqlite" \
      LLM_BASE_URL="http://127.0.0.1:${stub_port}/v1" LLM_API_KEY=unused \
      MAPS_PROVIDER=google GOOGLE_MAPS_SERVER_KEY= GOOGLE_MAPS_API_KEY= \
      node src/index.ts ) >"$work/server.log" 2>&1 &
  server_pid=$!
  base=""
  for _ in $(seq 1 60); do
    port="$(sed -n 's/.*bellbot-server on http:\/\/127\.0\.0\.1:\([0-9]*\).*/\1/p' "$work/server.log" | head -1)"
    if [ -n "$port" ]; then base="http://127.0.0.1:$port"; break; fi
    kill -0 "$server_pid" 2>/dev/null || break
    sleep 0.25
  done
  if [ -z "$base" ]; then echo "e2e: the server never started"; tail -5 "$work/server.log"; return 1; fi
  for _ in $(seq 1 60); do
    curl -sf --max-time 2 "$base/durable/status" >/dev/null 2>&1 && return 0
    sleep 0.25
  done
  echo "e2e: the server never answered /durable/status"; tail -5 "$work/server.log"
  return 1
}

stop_server() {
  [ -n "$server_pid" ] && kill "$server_pid" 2>/dev/null
  [ -n "$server_pid" ] && wait "$server_pid" 2>/dev/null
  server_pid=""
}

start_server || { echo "e2e: server startup failed" >&2; exit 2; }
say "e2e: server on $base, stub on 127.0.0.1:$stub_port, store $work/state.sqlite"

## ------------------------------------------------------------------- 1. the page is served

headers="$work/root.headers"
code="$(curl -sS --max-time 5 -o /dev/null -D "$headers" -w '%{http_code}' "$base/")"
check 'GET / is a 302' 302 "$code"
location="$(sed -n 's/^[Ll]ocation:[[:space:]]*//p' "$headers" | tr -d '\r' | head -1)"
check 'GET / redirects to /web-app/' '/web-app/' "$location"

page="$work/page.html"
code="$(curl -sS --max-time 5 -o "$page" -w '%{http_code}' "$base/web-app/")"
check 'GET /web-app/ is a 200' 200 "$code"
if grep -q 'BellBot' "$page"; then ok 'the page loads (mentions BellBot)'; else bad 'the page loads' 'no BellBot in the served HTML'; fi

## --------------------------------------------------------------------- 2. durable status

curl -sS --max-time 5 -o "$work/status.json" "$base/durable/status"
check 'durable status piDurable' '1.8.0' "$(jget "$work/status.json" piDurable)"
check 'durable status available' 'True' "$(jget "$work/status.json" available)"

## -------------------------------------------- 3. three quality strikes, then the desk text
# one scan as the app runs it: claim under the requestId, then commit the outcome under it

for i in 1 2 3; do
  post /durable/call '{"method":"face.begin","args":{"reference":"ML-2048","requestId":"e2e-scan-'$i'"}}' "$work/claim$i.json" >/dev/null
  post /durable/call '{"method":"face.begin","args":{"reference":"ML-2048","requestId":"e2e-scan-'$i'","result":{"kind":"quality","cause":"Hold still."}}}' "$work/strike$i.json" >/dev/null
  check "strike $i counts $i" "$i" "$(jget "$work/strike$i.json" result.record.qualityFailures)"
done
check 'strike 1 does not block' 'False' "$(jget "$work/strike1.json" result.blocked)"
check 'strike 1 guest text' 'Hold still. You have 2 more attempts.' "$(jget "$work/strike1.json" result.message)"
check 'strike 2 does not block' 'False' "$(jget "$work/strike2.json" result.blocked)"
check 'strike 2 guest text' 'Hold still. You have 1 more attempt.' "$(jget "$work/strike2.json" result.message)"
check 'strike 3 blocks' 'True' "$(jget "$work/strike3.json" result.blocked)"
check 'strike 3 guest text' 'Hold still. Three scans could not be completed. Please visit reception with your ID.' "$(jget "$work/strike3.json" result.message)"

## ----------------------------------- 4. concierge.route once, replayed: one model turn only

route_args='{"method":"concierge.route","args":{"reference":"ML-2048","requestId":"e2e-turn-1","text":"How do I get to Basel SBB?"}}'
post /durable/call "$route_args" "$work/route1.json" >/dev/null
before="$(wc -l < "$work/captures.jsonl" | tr -d ' ')"
post /durable/call "$route_args" "$work/route2.json" >/dev/null
after="$(wc -l < "$work/captures.jsonl" | tr -d ' ')"

check 'concierge.route kind' 'navigate' "$(jget "$work/route1.json" result.kind)"
check 'concierge.route value' 'Basel SBB' "$(jget "$work/route1.json" result.value)"
if cmp -s "$work/route1.json" "$work/route2.json"; then
  ok 'the replayed requestId answers the same body'
else
  bad 'the replayed requestId answers the same body' "$(cat "$work/route1.json") vs $(cat "$work/route2.json")"
fi
check 'the replay cost no second model turn' "$before" "$after"
check 'one route turn is one model call' '1' "$after"
tools_seen="$(python3 -c 'import json,sys; print(json.dumps(json.loads(open(sys.argv[1]).readline())["tools"]))' "$work/captures.jsonl" 2>/dev/null)"
check 'the model saw the six router tools' '["map", "navigate", "nearby", "ride", "stay", "clarify"]' "$tools_seen"

## ------------------------------------------------- 5. answer streams, and the German rule

answer1="$work/answer1.txt"
curl -sS --max-time 20 -o "$answer1" -X POST "$base/api/dev/answer" \
  -H 'content-type: application/json' -d '{"text":"When is breakfast?"}'
check '/api/dev/answer streams the reply' 'Breakfast is from 06:30 in the breakfast room.' "$(cat "$answer1")"

curl -sS --max-time 20 -o "$work/answer2.txt" -X POST "$base/api/dev/answer" \
  -H 'content-type: application/json' -d '{"text":"Wann gibt es Fruehstueck?","lang":"de"}'

systems="$work/systems.txt"
python3 - "$work/captures.jsonl" > "$systems" <<'PY'
import json, sys
for line in open(sys.argv[1]):
    print(json.loads(line)["system"])
PY
if grep -qF 'The guest speaks German: answer in German.' "$systems"; then
  ok 'lang de puts the German rule in the system prompt'
else
  bad 'lang de puts the German rule in the system prompt' 'not in any captured system prompt'
fi
nlines="$(wc -l < "$systems" | tr -d ' ')"
if [ "$nlines" -ge 3 ] && [ "$(sed -n '2p' "$systems" | grep -cF 'The guest speaks')" = 0 ]; then
  ok 'the answer without lang carries no language rule'
else
  bad 'the answer without lang carries no language rule' "capture 2 of $nlines mentions one"
fi

## -------------------------- 6. restart on the same file: persistence and exactly-once hold

stop_server
start_server || { echo "e2e: the server did not come back on the same store" >&2; exit 2; }

post /durable/call '{"method":"arrival.lookup","args":{"reference":"ML-2048"}}' "$work/lookup.json" >/dev/null
check 'strikes survive the restart' '3' "$(jget "$work/lookup.json" result.record.qualityFailures)"
check 'the block survives the restart' 'True' "$(jget "$work/lookup.json" result.blocked)"

post /durable/call '{"method":"face.begin","args":{"reference":"ML-2048","requestId":"e2e-scan-1","result":{"kind":"quality","cause":"Hold still."}}}' "$work/replay.json" >/dev/null
check 'a replayed strike is exactly-once across the restart' 'True' "$(jget "$work/replay.json" result.replayed)"
check 'the replay added no fourth strike' '3' "$(jget "$work/replay.json" result.record.qualityFailures)"

## ------------------------------------------ 7. a noMatch sticks until a new arrival clears it
# Last, on its own reference: gate.startNewArrival retires the other stay (one stay in hand), so
# running this earlier would clear the ML-2048 strikes above.

post /durable/call '{"method":"face.begin","args":{"reference":"ML-3176","requestId":"e2e-nomatch"}}' "$work/nm-claim.json" >/dev/null
post /durable/call '{"method":"face.begin","args":{"reference":"ML-3176","requestId":"e2e-nomatch","result":"noMatch"}}' "$work/nm.json" >/dev/null
check 'a noMatch blocks on the first scan' 'True' "$(jget "$work/nm.json" result.blocked)"
check 'the noMatch guest text' 'Your face did not match the guest identity. Please visit reception with your ID.' "$(jget "$work/nm.json" result.message)"
check 'a noMatch is not a quality strike' '0' "$(jget "$work/nm.json" result.record.qualityFailures)"

# neither a successful check-in nor ending the session clears it
post /durable/call '{"method":"arrival.confirm","args":{"reference":"ML-3176","requestId":"e2e-nm-confirm"}}' "$work/nm-confirm.json" >/dev/null
post /durable/call '{"method":"session.end","args":{"reference":"ML-3176","requestId":"e2e-nm-end"}}' "$work/nm-end.json" >/dev/null
post /durable/call '{"method":"arrival.lookup","args":{"reference":"ML-3176"}}' "$work/nm-lookup.json" >/dev/null
check 'confirm and session.end leave the noMatch blocked' 'True' "$(jget "$work/nm-lookup.json" result.blocked)"

# and a blocked stay will not start another scan
post /durable/call '{"method":"face.begin","args":{"reference":"ML-3176","requestId":"e2e-nm-retry"}}' "$work/nm-retry.json" >/dev/null
check 'a blocked stay refuses another scan' 'False' "$(jget "$work/nm-retry.json" ok)"

# only the explicit new arrival clears it
post /durable/call '{"method":"gate.startNewArrival","args":{"reference":"ML-3176","requestId":"e2e-nm-new"}}' "$work/nm-new.json" >/dev/null
check 'gate.startNewArrival clears the noMatch' 'True' "$(jget "$work/nm-new.json" result.cleared)"
post /durable/call '{"method":"arrival.lookup","args":{"reference":"ML-3176"}}' "$work/nm-after.json" >/dev/null
check 'the cleared stay is not blocked' 'False' "$(jget "$work/nm-after.json" result.blocked)"

## ------------------------------------------------------------------------------- the tally

echo
if [ "$fails" -eq 0 ]; then
  say "e2e: PASS — the demo server is healthy (page, durable state, concierge, exactly-once, sticky noMatch)"
  exit 0
fi
say "e2e: FAIL — $fails check(s) failed; server log tail:"
tail -20 "$work/server.log"
exit 1
