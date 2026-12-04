# bellbot-server

The TypeScript server that replaces `src/web-app/dev_server.py` and `src/web-durable`.
One process: the web UI, the bridge method table, the durable visit state, and the model routes —
all on `@earendil-works/pi-durable` 1.8.0.

```bash
cd src/server
pnpm install
node src/index.ts          # http://127.0.0.1:8791
node --test test/          # tests
pnpm typecheck             # tsc --noEmit
```

Node 26 runs `.ts` directly (type stripping), so there is no build step: the files are the program.
`tsconfig.json` is for the typecheck only.

## Layout

| path | what it owns |
|---|---|
| `src/config.ts` | everything read from the environment |
| `src/http/server.ts` | route table, JSON helper, body reading, one request log line |
| `src/http/static.ts` | the served roots, `/render_lobby.png`, the `/web-app/` page |
| `src/http/bridge.ts` | `app.info`, the bridge dispatch, loopback-only CORS |
| `src/bridge/contract.ts` | the bridge names and the attempt rules, typed once |
| `src/durable/store.ts` | the visit's durable state, a pi-durable `Session` |
| `src/model/gateway.ts` | the OpenAI-compatible endpoint, as a pi-ai provider |
| `src/model/routes.ts` | `/api/dev/*`, `/api/tts`, `/api/stt`, and the strict router decoders |
| `src/agent/orchestrator.ts` | a **stub**: the concierge Harness is not ported, so `src/model/routes.ts` answers `route`/`classify`/`answer` |
| `test/` | `node --test`; no browser, no network (the model endpoint is a stub in the test process) |

## Migration

Every ported route and bridge method, with its predecessor. Line numbers are the predecessors as
they stand in this tree; those files stay until the cutover PR deletes them.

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
| `POST /api/dev/route` | `dev_server.py:285`, `route()` `:430`, JSON form `:454`, native tools `:463` |
| `POST /api/dev/classify` | `dev_server.py:286`, `classify()` `:511` |
| `POST /api/dev/test` | `dev_server.py:287`, `test()` `:532` |
| `POST /api/dev/answer` | `dev_server.py:283`, `answer()` `:379` |
| `POST /api/tts` | `dev_server.py:299` (`super().do_POST()`) → `src/web-twin/server.py:496` — proxied, not re-implemented |
| `POST /api/stt` | `dev_server.py:292`, `stt()` `:301` — proxied, not re-implemented |
| `GET /durable/status` | `dev_server.py:274` + `_durable()` `:316` → `src/web-durable/server.mjs:65` |
| `POST /durable/call` | `dev_server.py:281` + `_durable()` `:316` → `src/web-durable/server.mjs:70` |
| `POST /api/dev/call` | no predecessor: the same call face as `/durable/call`, under `/api/dev/`, for a page on its own origin |
| the model client (`_keera`, `_send`, `_model`) | `dev_server.py:338`, `:353`, `:373` — now a pi-ai provider in `src/model/gateway.ts` |

### Bridge methods

| this package | predecessor |
|---|---|
| `app.info` | not in `store.mjs`: the same shape as `src/web-app/js/dev-backend.js:1413`, with `backend: "server"` and this process's durable status |
| `gate.load` | `store.mjs:291` |
| `gate.startNewArrival` | `store.mjs:300` |
| `arrival.lookup` | `store.mjs:312` |
| `arrival.confirm` | `store.mjs:320` |
| `face.begin` | `store.mjs:335` |
| `stay.snapshot` | `store.mjs:376` |
| `stay.propose` | `store.mjs:386` |
| `stay.confirm` | `store.mjs:401` |
| `session.end` | `store.mjs:422` |
| `Unknown method <name>.` | `store.mjs:434` |

The other names in `src/bridge/contract.ts` (`gate.retry`, `gate.erase`, `face.cancel`,
`face.preview`, `arrival.startOver`, `models.*`, and the `concierge.*`, voice, operator and lobby
families) are answered by the page (`js/dev-backend.js`) or the iPad (`HybridBridge.swift`). This
server replies `Unknown method <name>.` for them, exactly as `store.mjs` did.

## What was not ported, and what happens instead

- **whisper.cpp provisioning.** `VoiceSetup` (`dev_server.py:169`) downloaded whisper.cpp v1.8.2,
  built `whisper-server` and fetched the pinned `ggml-tiny.en-q5_1.bin` through
  `src/web-twin/voice_setup.py:242` (`ensure_whisper`), in the background, reporting
  `"stt": "preparing"` with a progress percentage until it was done. None of that exists here.
  `/api/stt` proxies to `BELLBOT_STT_URL`; with no URL the status says `stt: false` and the detail
  `speech recognition is not available`, and `/api/stt` answers 404 with that sentence. There is no
  background setup, no `preparing` state, and no progress to report.
- **Kokoro TTS.** The Python server inherited the twin's `/api/tts` (`src/web-twin/server.py:496`) and
  the twin's Kokoro process and settings. Here `/api/tts` proxies to `BELLBOT_TTS_URL`, and answers
  404 `Kokoro is not configured` when it is unset. Starting or configuring Kokoro is not this
  package's job.
- **The Keera call budget.** `Budget` (`dev_server.py:215`) capped the dev server's model calls per
  process. Nothing here counts them; `LLM_API_KEY` and the endpoint's own limits are the only cap.
- **The twin's `Handler`.** Path resolution, CORS, `_json`, the body limit and secret scrubbing came
  from `src/web-twin`. They are re-implemented in `src/http/server.ts`, `src/http/static.ts`,
  `src/http/bridge.ts` and `src/log.ts` (which scrubs `sk-…` and `Bearer …` from every log line).
  The body limit is 1 MB on every route; the Python server used 64 KB for `route`/`classify`/`test`
  and 1 MB elsewhere.
- **The Python CLI.** `main()`'s `--config`, `--port`, `--host` and the twin settings file are gone:
  `src/config.ts` reads environment variables (`BELLBOT_*`, `LLM_*`, `DEV_ROUTE_*`) and nothing else.
- **The explicit `/api/dev/checkin`, `/api/chat`, `/api/assess`, `/api/attempts` 404s**
  (`dev_server.py:297`). Any unknown `/api/*` now answers `{"ok": false, "error": "unknown route"}`
  with 404, one shape for all of them.

## Where the behaviour comes from

Nothing here is invented. Each piece ports a reference that is already proven:

| this package | reference |
|---|---|
| durable state | `src/web-durable/store.mjs` (26 tests) |
| attempt rules | `src/web-app/BRIDGE.md`, "Guest verification attempts" |
| routing tools and prompt | `ROUTER_INSTRUCTION` / `TOOLS` in `src/web-app/dev_server.py`, mirroring `Sources/Concierge/WayfinderTools.swift` |
| model routes | `/api/dev/*` in `src/web-app/dev_server.py` |
| JSON-form fallback | `dev_server.py:454`, the fallback PR #82 added and its log line |
| static files | `DevHandler` / `STATIC_ROOTS` / `ALIASES` in `src/web-app/dev_server.py` |
| bridge HTTP face | `src/web-durable/server.mjs` and `src/web-app/BRIDGE.md`, "Transport" |

## Deliberate decisions

- **No Harness for state.** The visit's facts are document commits; a Harness exists to run an
  agent. The concierge has one; the store does not.
- **Exactly-once is ours.** pi-durable dedupes conversation submissions, not documents, so a
  mutation and its `requestId` are written in one commit and a replay answers with the *live*
  record, never the snapshot it produced at the time.
- **No CSP relaxation.** The page keeps `connect-src 'self'`; everything it needs is on this origin.
- **Speech is proxied, not hosted.** See "What was not ported": one origin for the page, the
  services behind URLs this process does not manage.
- **Idle sockets are closed on shutdown.** `close()` drops idle keep-alive connections; a request in
  flight is untouched.

## The concierge harness

`src/agent/orchestrator.ts` is one `Harness` over the store's storage: a router extension
(`ROUTER_INSTRUCTION` verbatim, six proposal-only tools that return `{ kind, value }` for the page to
confirm), plus stateless classify and answer conversations reset per turn. One conversation per
booking reference is remembered in a `bellbot.concierge.directory` document, so a restart resumes it.
`route` accepts a native tool call or the prompt's JSON form through the same validation and rejects
anything else with `SelectionError`, whose message is the guest string and whose `detail` is the log
line. `pnpm typecheck` and `node --test` cover it on pi-ai's `fauxProvider`: no model server needed.
