# bellbot-server

**The only way to run the demo.** One TypeScript process: the web UI (`src/web-app`), the bridge
method table, the durable visit state, and the concierge as a pi-durable **Harness** — all on
`@earendil-works/pi-durable` 1.8.0, one SQLite file.

```bash
cd src/server && pnpm install && node src/index.ts     # http://127.0.0.1:8791
```

```bash
pnpm test                  # tools/e2e.sh: the live end-to-end check, no network, no key
pnpm typecheck             # tsc --noEmit
pnpm lint                  # tools/no-tests.sh: the rule that keeps unit tests out
```

Node 26 runs `.ts` directly (type stripping), so there is no build step: the files are the program.
`tsconfig.json` is for the typecheck only. `pnpm` only; `npm install` is refused by this package.

The two predecessors are gone as of this cutover: `src/web-app/dev_server.py` and `src/web-durable/`
(whole directory). `src/web-twin/` stays — it is the night-check **twin**, a separate demo on 8790,
not a backend of this page.

## Layout

| path | what it owns |
|---|---|
| `src/app.ts` | one composition: the Harness opens the SQLite file, the store attaches to its Session, the routes are built over both |
| `src/config.ts` | everything read from the environment |
| `src/http/server.ts` | route table, JSON helper, body reading, one request log line |
| `src/http/static.ts` | the served roots, `/render_lobby.png`, the `/web-app/` page |
| `src/http/bridge.ts` | `app.info`, the bridge dispatch (store **and** concierge), loopback-only CORS, `requestId` minting |
| `src/bridge/contract.ts` | the bridge names and the attempt rules, typed once |
| `src/durable/store.ts` | the visit's durable state, over the Session the Harness owns |
| `src/model/gateway.ts` | the OpenAI-compatible endpoint, as a pi-ai provider (`/api/dev/models`, `/api/dev/test`) |
| `src/model/local-llm.ts` | the keyless live model: spawns the pinned llama-server, owns it, reports `preparing` → ready |
| `src/model/routes.ts` | the route table; `route`/`classify`/`answer` translate the wire into Harness turns |
| `src/agent/orchestrator.ts` | the concierge **Harness**: `route`, `classify`, `answer`, and the strict decode |

## Checks are live

The unit tests are gone — all of them, deliberately, at hackathon pace: only the live end-to-end
check makes sense when the demo is what matters. `pnpm test` runs [`tools/e2e.sh`](../../tools/e2e.sh):
it starts a stub OpenAI-compatible endpoint that speaks SSE (pi-ai streams; a plain JSON body is the
trap that answers "Keera couldn’t answer right now."), starts this server on a free port against a
throwaway SQLite store, and proves as facts: the page redirect and load, `piDurable: 1.8.0`, the
three quality strikes counting 1-2-3 with `blocked` only on the third and the exact guest texts,
`concierge.route` exactly-once under a replayed `requestId` (one model turn at the stub, not two),
`/api/dev/answer` streaming with the guest-language rule in the system prompt, the strikes surviving
a restart, and a sticky `noMatch` that `arrival.confirm` and `session.end` do not clear.
The trade-off, named once: a silent regression in exactly-once or the sticky `noMatch` now shows up
only if the e2e covers it — which is why those two are in it, and why anything else the old unit
tests asserted is simply no longer checked. `tools/no-tests.sh` — run by `pnpm lint` and by the e2e
itself — fails any `*.test.ts`, `*.test.mjs` or `test_*.py` that creeps back, with one line saying
why.

## The live model

`model/local-llm.ts` is what lets a teammate clone the repo and talk to BellBot with no key. When
neither `LLM_BASE_URL` nor `LLM_API_KEY` is set, `config.modelBaseUrl` is
`http://127.0.0.1:8799/v1` and the server spawns `python3 src/web-twin/voice_setup.py --serve-llm`.
That provisions pinned llama.cpp b12977 and the pinned Apertus Mini 1.5B Instruct Q4_K_M GGUF
(980,773,984 bytes — the very file `scripts/prepare-model.sh` fetches for the iPad) into the
git-ignored `.build-voice/` and `Models/`, then `exec`s `llama-server`: streaming, prompt cache
on, `--cache-reuse 256`, one slot, 4096-token context, alias `apertus-mini-1.5b`.

`GET /api/dev/status` answers `"llm": "preparing"` (with the download or load in `llmDetail`)
until `/health` answers, then `true`; a failure is `false` plus a sentence, never a traceback.
Measured here: 74 s and 337 s for two first runs (1 GB; the second had the slower link), 4.7 s for a
later start (cache check plus model load), and 0.43 s for a second server process while the first is
up — `--serve-llm` probes `/health` and exits, so two servers never fight for 8799.

An explicit `LLM_BASE_URL` turns all of this off, and an `LLM_API_KEY` keeps Keera as the endpoint
(the 70B delegation path). `BELLBOT_LIVE_LLM_URL` and `BELLBOT_LLM_PORT` move the local endpoint;
`BELLBOT_LLM_SERVER` and `BELLBOT_LLM_MODEL` name an already-built server and model instead.
With the local model the router asks for its JSON form and constrains the reply with
`response_format: json_schema`, which llama-server compiles to a grammar: the schema a scratch shim
used to add from outside is now part of the committed request.

### The BellBot-tuned 8B

Apertus v1.5 8B fine-tuned for BellBot can sit next to the other models:

- run its GGUF with llama.cpp's `llama-server` on a port of its own;
- set `BELLBOT_TUNED_LLM_URL` to that server's base URL, e.g. `http://127.0.0.1:8800/v1`;
- optional: `BELLBOT_TUNED_MODEL` names its id (default `apertus-v1-5-8b-bellbot`).

The picker then lists "Apertus 1.5 8B BellBot-tuned · Hotel server". Picked, it is the turn's live
model; the decision and big models stay as configured. Requests for it go to that URL with no key.
Unset, nothing changes.

## The cutover, in one paragraph

The concierge used to be a stub: `src/model/routes.ts` hand-built an OpenAI request body for
`/api/dev/route`, another for `classify`, and streamed `answer` with plain `fetch`. Now `src/app.ts`
opens the Harness **once** on the SQLite file and every concierge path goes through it:

- `concierge.route`, `concierge.classify` and `concierge.answer` are answered by the Harness on both
  call faces (`POST /durable/call`, `POST /api/dev/call`), with a `requestId`;
- `POST /api/dev/route` is one durable Harness turn, and the `requestId` it used comes back in the
  `X-Bellbot-Request-Id` response header (`X-Bellbot-Request-Minted: 1` when this server had to mint
  it). The page sends one from `js/dev-backend.js`; a retry with the same one is the same turn, not a
  second one;
- `POST /api/dev/classify` is one durable turn of the classify conversation;
- `POST /api/dev/answer` streams **through `onChunk`**: the Harness's deltas go straight to the
  response, so the page receives the reply while the model writes it. The framing is the one
  `dev_server.py` used — plain UTF-8 text, flushed per delta, `Connection: close` — because the page
  appends raw pieces (`js/dev-backend.js`, `conciergeAnswer`); `data:` event lines would be read to
  the guest verbatim. Headers wait for the first piece, so a turn that fails before writing still
  answers `502 {"ok": false}` as the Python route did;
- `/api/dev/models` and `/api/dev/test` stay on the gateway: a catalog read and the operator's single
  question are not conversations.

The store and the Harness share **one** Session on **one** file, on purpose: a Session caches the
documents it reads, so two Sessions over the same SQLite file would each answer from their own stale
cache. `Harness` is a `Session` with conversations, so it opens the file and `DurableStore.over(...)`
attaches; the Harness closes both.

Behaviour is unchanged where the page can see it: the same bridge names, the same guest-facing
strings (the strict decode still answers `Apertus couldn’t select a tool. Try a place name and what
you’d like to do there.` with the diagnostic kept in `detail`), the same `/durable/*` face on the
page's own origin, and `connect-src 'self'` untouched in `src/web-app/index.html`.

## What the cutover settled

The previous "What was not ported" list, closed:

- **whisper.cpp provisioning** (`VoiceSetup`, `src/web-twin/voice_setup.py`). Not replaced. The
  server proxies `POST /api/stt` to `BELLBOT_STT_URL`; unset, `/api/dev/status` says `stt: false`
  with `speech recognition is not available`, and `/api/stt` answers 404 with that sentence. There is
  no background build and no `"preparing"` progress any more; `python3 src/web-twin/voice_setup.py`
  still provisions whisper for anyone who wants to point `BELLBOT_STT_URL` at it.
- **Kokoro TTS.** `/api/tts` proxies to `BELLBOT_TTS_URL` and answers 404 `Kokoro is not configured`
  when it is unset. Starting Kokoro is not this package's job.
- **The Keera call budget** (`Budget`, `--max-llm-calls`). Gone with the CLI: `LLM_API_KEY` and the
  endpoint's own limits are the only cap. A Harness turn is one submitted turn whichever route asks.
- **The twin's `Handler`.** Path resolution, CORS, `_json`, the body limit and secret scrubbing are
  re-implemented in `src/http/server.ts`, `src/http/static.ts`, `src/http/bridge.ts` and
  `src/log.ts` (which scrubs `sk-…` and `Bearer …` from every log line). The body limit is 1 MB on
  every route; the Python server used 64 KB for `route`/`classify`/`test`.
- **The Python CLI** (`--config`, `--port`, `--host`, `twin.local.json`). `src/config.ts` reads
  environment variables (`BELLBOT_*`, `LLM_*`, `DEV_ROUTE_*`) and nothing else.
- **The explicit `/api/dev/checkin`, `/api/chat`, `/api/assess`, `/api/attempts` 404s.** Any unknown
  `/api/*` answers `{"ok": false, "error": "unknown route"}` with 404, one shape for all of them.
- **`/durable/*` as a proxy.** The 8792 process is gone: this server answers `/durable/status` and
  `/durable/call` itself, on the page's own origin, so the CSP needs nothing new.

## Migration map

The port is done; the two predecessors were deleted in this cutover, so the line references below
name the files **as they stood in the commit before it** (`1e4651a`). They are history, not code.

### HTTP routes and statics

| this package | predecessor |
|---|---|
| `GET /` → 302 `/web-app/` | `dev_server.py:247` |
| static roots `web-app`, `robot-sim`, and the `.py` refusal | `dev_server.py:53` (`STATIC_ROOTS`), `:58` (`NO_STATIC`), `:233` (`translate_path`) |
| `GET /render_lobby.png` | `dev_server.py:57` (`ALIASES`) |
| `GET /api/maps/config` | `dev_server.py:253` |
| `GET /api/dev/status` | `dev_server.py:255` |
| `GET /api/dev/version` | `dev_server.py:261` |
| `GET /api/dev/models` | `dev_server.py:270`, `models()` `:544`, `catalog_models()` `:144` |
| `POST /api/dev/route` | `dev_server.py:285` → now the Harness (`orchestrator.route`) |
| `POST /api/dev/classify` | `dev_server.py:286` → now the Harness (`orchestrator.classify`) |
| `POST /api/dev/test` | `dev_server.py:287`, `test()` `:532` (still the gateway) |
| `POST /api/dev/answer` | `dev_server.py:283`, `answer()` `:379` → now the Harness (`orchestrator.answer` + `onChunk`) |
| `POST /api/tts` | `dev_server.py:299` → `src/web-twin/server.py:496` — proxied, not re-implemented |
| `POST /api/stt` | `dev_server.py:292`, `stt()` `:301` — proxied, not re-implemented |
| `GET /durable/status` | `dev_server.py:274` + `_durable()` `:316` → `src/web-durable/server.mjs:65` |
| `POST /durable/call` | `dev_server.py:281` + `_durable()` `:316` → `src/web-durable/server.mjs:70` |
| `POST /api/dev/call` | no predecessor: the same call face under `/api/dev/`, for a page on its own origin |
| the model client (`_keera`, `_send`, `_model`) | `dev_server.py:338`, `:353`, `:373` — now a pi-ai provider in `src/model/gateway.ts` |

### Bridge methods

| this package | predecessor |
|---|---|
| `app.info` | not in `store.mjs`: the same shape as `js/dev-backend.js:1413`, with `backend: "server"` |
| `gate.load` | `store.mjs:291` |
| `gate.startNewArrival` | `store.mjs:300` |
| `arrival.lookup` | `store.mjs:312` |
| `arrival.confirm` | `store.mjs:320` |
| `face.begin` | `store.mjs:335` |
| `stay.snapshot` | `store.mjs:376` |
| `stay.propose` | `store.mjs:386` |
| `stay.confirm` | `store.mjs:401` |
| `session.end` | `store.mjs:422` |
| `concierge.route`, `concierge.classify`, `concierge.answer` | no predecessor here: the page answered them, or `dev_server.py`'s `/api/dev/*`. Now the Harness. |
| `Unknown method <name>.` | `store.mjs:434` |

The rest of `src/bridge/contract.ts` (`gate.retry`, `gate.erase`, `face.cancel`, `face.preview`,
`arrival.startOver`, `models.*`, and the voice, operator and lobby families) is answered by the page
(`js/dev-backend.js`) or the iPad (`HybridBridge.swift`); this server replies `Unknown method <name>.`
for them, exactly as `store.mjs` did.

## Where the behaviour comes from

| this package | reference |
|---|---|
| durable state | `src/web-durable/store.mjs` (deleted) |
| attempt rules | `src/web-app/BRIDGE.md`, "Guest verification attempts" |
| routing tools and prompt | `ROUTER_INSTRUCTION` / `TOOLS` in `src/agent/orchestrator.ts`, mirroring `Sources/Concierge/WayfinderTools.swift` |
| JSON-form fallback | the fallback PR #82 added, and its log line |
| static files | `DevHandler` / `STATIC_ROOTS` / `ALIASES` of the deleted `dev_server.py` |
| bridge HTTP face | the deleted `src/web-durable/server.mjs` and `src/web-app/BRIDGE.md`, "Transport" |

## Deliberate decisions

- **The store has no Harness of its own; it shares the concierge's.** The visit's facts are document
  commits, and a Session is what commits them. Two Sessions on one file is the bug this avoids.
- **Exactly-once, two kinds.** pi-durable dedupes conversation *submissions* by `requestId` — that is
  the concierge turn. Documents are not deduped by pi-durable, so the store writes a mutation and its
  `requestId` in one commit and a replay answers with the *live* record, never the snapshot it
  produced at the time.
- **No CSP relaxation.** The page keeps `connect-src 'self'`; everything it needs is on this origin.
- **Speech is proxied, not hosted.** One origin for the page, the services behind URLs this process
  does not manage.
- **Idle sockets are closed on shutdown.** `close()` drops idle keep-alive connections; a request in
  flight is untouched.

## The concierge harness, precisely

`openOrchestrator(storage, { cfg, models })` opens one `Harness` and returns `{ route, classify, answer,
session, close }`. The router extension carries `ROUTER_INSTRUCTION` verbatim and six proposal-only
tools that return `{ kind, value }` for the page to confirm — no tool books, navigates or writes.
Classify and answer are stateless single-turn conversations, reset before each turn. One router
conversation per booking reference lives in a `bellbot.concierge.directory` document, so a restart
resumes it. `route` accepts a native tool call or the prompt's JSON form through the same validation
and rejects anything else with `SelectionError`, whose message is the guest string and whose `detail`
is the log line. Every turn logs
`concierge.route: harness turn reference=… requestId=… model=…` — that line is how you tell a Harness
turn from anything else. `pnpm typecheck` covers the types; `tools/e2e.sh` covers the behaviour,
live, on a stub OpenAI-compatible server: no model server needed.
