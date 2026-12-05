# PiDurableKit JS: pi-durable 1.4.0 -> 1.8.0 port notes

Baseline: finnvoor/PiDurableKit at 4e1120bb, the pristine tree `vendor/patches/pi-durable-kit-1.8.0.patch` applies to.
Baseline error list at 1.8.0 before fixes: 43 type errors.

**This copy is the finished port, not the probe's.** The probe kept the 1.4 Swift protocol and shimmed it in JS; here
the Swift changed too (see `../../SWIFT-PORT.md`), so the commit bridge carries batches and the report shim is gone.

## State now

- `JS/package.json`: all four @earendil-works/* at 1.8.0, plus explicit `@earendil-works/pi-telemetry` (1.8.0) and
  `quickjs-wasi` (3.6.2). pnpm does not hoist transitive deps the way the shipped package-lock.json did, and
  `build.mjs` reads `node_modules/quickjs-wasi/quickjs.wasm` by path.
- `pnpm-workspace.yaml`'s `allowBuilds` approves core-js, esbuild and protobufjs. `JS/.npmrc` still carries
  `dangerously-allow-all-builds=true`, but pnpm 12.18 ignores that key — `pnpm approve-builds --all` wrote the
  workspace setting that actually works. `pnpm install` now exits 0 on a clean clone.
- `pnpm-lock.yaml` is the pinned one; `package-lock.json` is stale and removed from this copy.
- typecheck: clean. `node build.mjs`: 3.40 MB bundle + worker + notices. (The port tests this line used to report were deleted at hackathon pace; `tools/e2e.sh` at the repository root is the live check.)
- `port/commit-shim.test.ts`: 2/2, drives a real 1.8.0 Session through the batch-at-once commit bridge.
- `verify/route-surface.mjs`: 4/4, the concierge route surface (tools, decode, reopen) against a real 1.8.0 Harness.

## Mechanical changes (38 of 43 errors)

| upstream change | files |
| --- | --- |
| `Context` no longer on the chord root; now `@earendil-works/chord/context` (12 imports) | core, docs, env, envapi, extensions, harness, models x2, scopes, state, storage, tx |
| `JsonValue` now `@earendil-works/chord/json` (2 imports) | docs, scopes |
| `WatchChange` -> `FileChange`, tagged `{kind:"paths"\|"overflow"\|"failed"}` | env, envapi |
| `FileWatcher.close()` -> `stop(context)` | env, envapi |
| `FileSystem.flushDir(path, context)` added: implemented as backend `sync` after a directory stat | env |
| `SqliteExecutor.runCounted`: `run` then `SELECT changes()` on the same handle | sqlite |
| `ProgressPolicy.persistWithinMs` added, resolved from `DEFAULT_PROGRESS_POLICY` | state |
| `Storage.commit(batches, receive, context) -> CommitResult`: batches sent to Swift one call at a time, each `receive`d, refusal mapped from `StorageRequestError` | storage |
| `WatchEnd`/`SessionEnd` tagged by `kind` (`listener_error`/`failed`/`closed`) | core, state, storage, scopes |
| `WatchCall<T>` tagged by `kind` (`value` carries `value`+`ops`) | harness (`pipe`) |
| `onReport(error, info)` -> `onReport(report)`, `ReportInfo.kind` instead of `info.type` | harness |
| `subscribeCommits` -> `observeCommits({advance,end}) -> {detach}` | harness |
| `Harness.taskGraph()` -> `observeTaskGraph(observer, ctx) -> {value, detach}` | harness |
| `Conversation.viewState()` -> `Harness.observeConversation(id, observer, ctx)` | harness |

## Structural (5 of 43): still open, stubbed to fail loudly

1. `watchEvents()` removed in 1.5. `conversation.events` now throws. The Swift `Harness.watchEvents(_:) -> AgentEventStream`
   is the app-facing feature that depends on it.
2. `Harness.retryTask()` removed in 1.8 (its reports became `task_interrupted`). `harness.retryTask` now throws;
   `Harness.retryTask(_:)` and the `taskParked` report kind in Swift no longer have an upstream counterpart.

## Swift bridge touch points — done in this copy, see ../../SWIFT-PORT.md

- `CustomStorage.commit(_ batches: [[JSONValue]]) -> CommitResult` (Sources/PiDurableKit/Session.swift). 1.8 wants
  `commit(batches, receive) -> CommitResult`; the host call is request/response, so Swift returns one seq per batch and
  `HostStorage.commit` replays the receipts. `HostRouter.swift`'s `storage.custom` `"commit"` case sends
  `{kind, stored, seqs, refused}`. One round trip, batches stay atomic, refusals are values not throws.
- `HarnessReport.init(info:)` (Sources/PiDurableKit/Reports.swift) now switches on `info["kind"]`; the probe's
  `{...info, type: kind}` rewrite in `src/bridge/harness.ts` is gone. `session_failed` -> `storage_failed`;
  `task_parked` -> `task_interrupted` with `reason`/`restarts`.
- `FileChange` payload: JS emits `{paths}`/`{overflow}` for kinds `paths`/`overflow`, which `Environment.watch` already
  reads by key. No change needed, but the wire no longer carries `kind`.
- `CommitPublication` shape for `harness.commits` is now `{seq, changes: CommitChange[]}`; Swift decodes it by field,
  unchanged in this port.
- `CustomExecutionEnvironment.flushFile(at:)` now also receives directories: JsonlStorage flushes a directory's entries
  through it (only when `fsync: true`).
