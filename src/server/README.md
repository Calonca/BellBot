# bellbot-server

The TypeScript server that replaces `src/web-app/dev_server.py` and `src/web-durable`.
One process: the web UI, the bridge method table, the durable visit state, and the concierge
orchestration — all on `@earendil-works/pi-durable` 1.8.0.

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
| `src/http/server.ts` | route table, JSON helper, static files, one request log line |
| `src/bridge/contract.ts` | the bridge names and the attempt rules, typed once |
| `src/durable/store.ts` | the visit's durable state, a pi-durable `Session` |
| `src/agent/orchestrator.ts` | the concierge, a pi-durable `Harness` with tools |
| `test/` | `node --test`; no browser, no network |

## Where the behaviour comes from

Nothing here is invented. Each piece ports a reference that is already proven:

| this package | reference |
|---|---|
| durable state | `src/web-durable/store.mjs` (26 tests) |
| attempt rules | `src/web-app/BRIDGE.md`, "Guest verification attempts" |
| routing tools and prompt | `ROUTER_INSTRUCTION` / `TOOLS` in `src/web-app/dev_server.py`, mirroring `Sources/Concierge/WayfinderTools.swift` |
| model routes | `/api/dev/*` in `src/web-app/dev_server.py` |

## Deliberate decisions

- **No Harness for state.** The visit's facts are document commits; a Harness exists to run an
  agent. The concierge has one; the store does not.
- **Exactly-once is ours.** pi-durable dedupes conversation submissions, not documents, so a
  mutation and its `requestId` are written in one commit and a replay answers with the *live*
  record, never the snapshot it produced at the time.
- **No CSP relaxation.** The page keeps `connect-src 'self'`; everything it needs is on this origin.
