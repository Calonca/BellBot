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

## The concierge harness

`src/agent/orchestrator.ts` is one `Harness` over the store's storage: a router extension
(`ROUTER_INSTRUCTION` verbatim, six proposal-only tools that return `{ kind, value }` for the page to
confirm), plus stateless classify and answer conversations reset per turn. One conversation per
booking reference is remembered in a `bellbot.concierge.directory` document, so a restart resumes it.
`route` accepts a native tool call or the prompt's JSON form through the same validation and rejects
anything else with `SelectionError`, whose message is the guest string and whose `detail` is the log
line. `pnpm typecheck` and `node --test` cover it on pi-ai's `fauxProvider`: no model server needed.
