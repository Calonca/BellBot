# PiDurableKit JS: pi-durable 1.4.0 -> 1.8.0 port notes

Working copy: /data/tmp/bellbot-proto/pdk-src (plain extraction of finnvoor/PiDurableKit main, 4e1120bb).
Baseline error list at 1.8.0 before fixes: /data/tmp/bellbot-proto/errors-1.8.0.txt (43 errors).

## State now

- `JS/package.json`: all four @earendil-works/* at 1.8.0, plus explicit `@earendil-works/pi-telemetry` (1.8.0) and
  `quickjs-wasi` (3.6.2). pnpm does not hoist transitive deps the way the shipped package-lock.json did, and
  `build.mjs` reads `node_modules/quickjs-wasi/quickjs.wasm` by path.
- `JS/.npmrc`: `dangerously-allow-all-builds=true` (pnpm refuses on ignored dependency build scripts).
- `pnpm-lock.yaml` present; `package-lock.json` is stale (not regenerated).
- typecheck: clean. `node build.mjs`: 3.40 MB bundle + worker. (The three tests this line used to report were deleted at hackathon pace; `tools/e2e.sh` at the repository root is the live check.)
- `port/commit-shim.test.ts`: 2/2, drives a real 1.8.0 Session through the new HostStorage.commit shape.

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

## Swift bridge touch points (v1.8 bundle is not drop-in for the current Swift)

- `CustomStorage.commit(_ writes: [JSONValue]) -> Int` (Sources/PiDurableKit/Session.swift:18) takes one batch and returns
  a seq. 1.8 wants `commit(batches, receive) -> CommitResult`. The JS shim loops it, which works but loses "N batches in
  one atomic commit"; a real port changes the protocol method to take batches and return `{stored, refused}`.
  `HostRouter.swift:824` is the handler.
- `HarnessReport.init(info:)` (Sources/PiDurableKit/Reports.swift) switches on `info["type"]`. 1.8 tags reports by `kind`.
  The JS side rewrites `{...info, type: kind}`, so Swift keeps working; drop the rewrite when Swift learns `kind`.
- `FileChange` payload: JS emits `{paths}`/`{overflow}` for kinds `paths`/`overflow`, which `Environment.watch` already
  reads by key. No change needed, but the wire no longer carries `kind`.
- `CommitPublication` shape for `harness.commits` is now `{seq, changes: CommitChange[]}`; Swift decodes it by field,
  unchanged in this port.
- `CustomExecutionEnvironment.flushFile(at:)` now also receives directories: JsonlStorage flushes a directory's entries
  through it (only when `fsync: true`).
