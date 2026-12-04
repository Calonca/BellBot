# The Swift side of the pi-durable 1.8.0 port

PiDurableKit 4e1120bb's Swift was written against pi-durable 1.4.0. Two of its shapes changed in 1.8, and the probe's JS
patch papered over both. This copy changes the Swift and the bridge instead; `vendor/patches/pi-durable-kit-1.8.0.patch`
is the whole diff against pristine 4e1120bb (25 files, 54 KB).

Nothing here has been compiled: this machine has no Xcode and no `swiftc`. The JS side of every claim below is verified
in Node; the Swift side is meant to compile.

## 1. `Session.swift`: `CustomStorage.commit` takes batches and returns a `CommitResult`

**1.4.0 (pristine):**

```swift
func commit(_ writes: [JSONValue]) async throws -> Int   // one batch, its seq
```

**1.8.0 upstream:**

```ts
commit(batches: readonly (readonly StorageWrite[])[], receive: (index, seq) => void, context: Context): Promise<CommitResult>
type CommitResult = { kind: "stored"; stored: number } | { kind: "refused"; stored: number; refused: unknown }
```

**This copy:**

```swift
func commit(_ batches: [[JSONValue]]) async throws -> CommitResult
```

with a new public `CommitResult` (`.kind` `stored`/`refused`, `.stored`, `.sequences`, `.refused`). Two consequences worth
knowing:

- **A refusal is a return, not a throw.** In 1.8 Durable's own checks (duplicate global IDs, document actions, copy
  resolution) return `refused` and leave the earlier batches durable. Any *other* error still fails the session. The
  Swift protocol says so, because a Swift implementation written for 1.4 would have thrown for both.
- **The `receive` callback is collapsed into `.sequences`.** A host call in PiDurableKit is request/response, so Swift
  cannot call back into JavaScript synchronously. The implementation returns the seq of each durable batch; `HostRouter`
  sends `{kind, stored, seqs, refused}`; `HostStorage.commit` replays `receive(index, seq)` in order from `seqs`
  before its promise resolves. Upstream asks for one round trip per commit "in as few round trips as the backend can" —
  this is one, and the receipts still land before the Session starts its next commit. What is lost is only the
  *synchronous* timing inside the call; what is kept is ordering, atomicity per batch, and the stored/refused split.

**`Runtime/HostRouter.swift`** — the `storage.custom` `"commit"` case changes from `storage.commit(writes) -> number` to:

```swift
let batches = (arguments["batches"]?.arrayValue ?? []).map { $0.arrayValue ?? [] }
let result = try await storage.commit(batches)
return ["kind": ..., "stored": ..., "seqs": [...], "refused": ...]
```

**`JS/src/bridge/storage.ts`** — `HostStorage.commit` changes from looping one batch per call to one call for the whole
array, replaying receipts from the returned `seqs`, and mapping `{kind:"refused"}` to a `StorageRequestError` (which is
what 1.8's Session expects a refusal to be).

## 2. `Reports.swift`: reports are tagged by `kind`, and `task_parked` became `task_interrupted`

**1.4.0:** `info["type"]` with tags `session_failed`, `task_parked`, `task_faulted`, `migration_failed`,
`task_outdated`, `task_error`, `extension_error`, `host_error`.

**1.8.0:** `info["kind"]` with `storage_failed` (formerly `session_failed`), `task_interrupted` (formerly
`task_parked`, now with `reason` and `restarts`), and the rest unchanged.

**This copy:** switches on `info["kind"]`, maps `storage_failed` to the existing `.sessionFailed` case, and replaces
`.taskParked` with:

```swift
case taskInterrupted(ReportTask, extension: String?, reason: ReportInterruptionReason, restarts: Int)
public enum ReportInterruptionReason: String { case restartLimit = "restart_limit"; case interrupted }
```

`Harness.retryTask(_:)` stays but its documentation now says what the JS already does: pi-durable 1.8 removed retry, and
the method throws. Retrying a guest's request means re-submitting the input, not reviving a parked task.

**`JS/src/bridge/harness.ts`** — the probe's shim (`{...info, type: kind}`) is gone; the report travels with `kind`.

## 3. What the port still does not give you

- `Harness.watchEvents(_:)` (and `conversation.events` in JS) throws: 1.5 removed `watchEvents()`. The
  `AgentEventStream` type is dead upstream. `ConciergeHarness` never uses it — it reads committed views and contexts.
- `Harness.retryTask(_:)` throws for the same reason.
- Rebuilding the event vocabulary from `CommitPublication.changes` + `ConversationView` is the 1–3 day piece the probe
  README quantifies. It is not needed to route.

Unchanged on purpose (checked against 1.8): `FileChange` is read by key (`paths`/`overflow`) in
`Environment.watch`, so no change; `CommitPublication` decodes by field, so no change; `CustomExecutionEnvironment`
already handles a directory in `flushFile`.

## 4. Verification split

| Claim | Verified here | Needs a Mac |
| --- | --- | --- |
| The patch applies to pristine 4e1120bb | yes (`patch -p1`, clean) | — |
| typecheck, 3.40 MB bundle, 5/5 tests | yes | — |
| the route surface: native call, JSON fallback, SELECTION_ERROR, one conversation per reference across reopen | yes, Node + genuine 1.8.0 (`JS/verify/route-surface.mjs`, 4/4) | — |
| `ConciergeHarness`, `ConciergeTools`, `ConciergeDecode` compile | no (no Swift toolchain) | `swift build` (the test target is deleted) |
| JavaScriptCore (no JIT) runs the 1.8 bundle on iOS 17 | no | iPad run |
| `CustomProvider` → `LocalModelServer` → `Harness` turn on device | no | iPad run |
