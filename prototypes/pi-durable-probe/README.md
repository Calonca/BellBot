# PiDurableKit feasibility probe (prototype A)

Does a real durable agent harness run on the iPad, and can an on-device model drive it?
This directory answers that and nothing else. It is not part of the app target, and no
judged file imports it.

## What is being probed

`@earendil-works/pi-durable` is TypeScript. [PiDurableKit](https://github.com/finnvoor/PiDurableKit)
runs the genuine package in JavaScriptCore and re-exposes it as Swift, so the durability
logic is upstream's, not a reimplementation. Three things then decide whether it is usable:

| Risk | Question | Where it fails first |
|---|---|---|
| Platform | Does it open on iOS 17+ with JavaScriptCore (no JIT in an App Store app)? | `Harness.open` |
| Model | Can an in-process llama.cpp engine drive a turn? | `CustomProvider` + `LocalModelServer` |
| Contract | Exactly-once on a repeated `requestId`; clean reopen after a kill? | `tools/e2e.sh` (live, on the TypeScript server) |

## Run it

There are no probe tests any more: `Tests/ProbeTests` was deleted at hackathon pace, and so was the
`swift test` target. `run.sh` still builds the sources on a Mac, which is what would catch a
Swift-level mistake in `ProbeCore`. The exactly-once claim it used to check is now covered live by
`tools/e2e.sh` at the repository root, against the TypeScript server.

## The pin, and why it matters

`Package.swift` pins PiDurableKit by **revision `4e1120bb`** (2026-10-31) because the project
has no tags or releases. That revision bundles **pi-durable 1.4.0**; upstream is now 1.8.0.

The gap is not cosmetic. PiDurableKit's daily `update-pi-durable.yml` has failed every run
since 2026-11-02, and 1.5 removed `watchEvents()`, which PiDurableKit's UI streaming
(`JS/src/bridge/harness.ts`) is built on. Adopting this means accepting 1.4.0 semantics and
owning the bridge, or paying for the port to 1.8 later. It is CC0-1.0, so forking is allowed.

## What it has already been shown to do here

Measured on this machine with pi-durable 1.4.0 over Node + SQLite WAL (not the device — the
numbers bound the harness's own cost, they are not an iPad benchmark):

```
open 17.6 ms · create conversation 11.0 ms · turn median 0.6 ms · p95 5.2 ms
exactly-once duplicate submit 0.4 ms · close + reopen + resume 1.2 ms · 34 commits in 20 turns
```

The durable layer's own overhead is sub-millisecond to low-single-digit milliseconds per turn.
Against an 8B's token rate and a voice round trip, it is not the budget problem. Anything that
makes this feel slow on device is the JS runtime or the model, not the journal.

## Two findings that shape the design

**1. C2 cannot ride this harness.** llama.cpp's GBNF is not expressible through pi-ai:
`ConstrainedSamplingConfig` carries only `openai_lark`, `openai_regex` and `json_schema`, and
`OpenAICompletionsCompat` has no arbitrary body passthrough. The identity assessment
(`docs/c2-identity-assessment.md`, `tools/check-identity-contract.sh`) must keep calling
llama-server directly. C1 and C2 are deterministic and one-shot; they want an audit log, not a
transcript journal — which is a different mechanism and should stay separate.

**2. A replay-safe tool is not a safe tool.** `replay: .safe` decides whether an interrupted
call reruns after a crash. It cannot decide whether rerunning double-books a car. Booking and
checkout mutations must be idempotent on the guest's booking reference *inside*
`HotelCore`, wherever they are called from.

## What would make this a real decision

- the three tests green on the A2925 iPad, not just on the Mac;
- a turn driven by the actual on-device 8B through `LocalModelServer`, with tokens per second
  recorded next to the harness overhead above;
- one kill-mid-turn test on device (open the app, start a turn, force-quit from the app
  switcher, relaunch) — `resume()` must surface the interrupted tool rather than rerun it.

## Status: the 1.8.0 port is done up to the one hard piece

The pin to 1.4.0 was the main objection to adopting PiDurableKit. That objection is now
quantified, and mostly retired.

Starting from pristine PiDurableKit `4e1120bb`, bumping all four `@earendil-works/*`
packages to **1.8.0** produced **43 TypeScript errors: 38 mechanical, 5 structural**. All 38
mechanical ones are fixed — chord `Context`/`JsonValue` moved to subpath imports,
`WatchChange`→`FileChange` (tagged), `FileWatcher.close`→`stop`, `FileSystem.flushDir`,
`SqliteExecutor.runCounted`, `Storage.commit(batches, receive)`, tagged
`WatchEnd`/`SessionEnd`/`WatchCall`/`Report`, `subscribeCommits`→`observeCommits`,
`taskGraph`→`observeTaskGraph`, `viewState`→`observeConversation`. Verified here:

```
tsc --noEmit -p .          clean          (2.2 s)
node build.mjs             3.40 MB bundle (0.5 s)
node verify/route-surface.mjs 4/4 pass      (the port tests were deleted; the e2e is the live check)
```

The two port tests that drove a real 1.8.0 `Session` through the new commit shape were deleted
with this change, so that particular proof is history: the patch stands, but its commit-shape
coverage went with the tests.

**What is not done, and cannot be done mechanically:**

- `watchEvents()` — removed upstream in 1.5. Stubbed to throw. Rebuilding the event
  vocabulary from `CommitPublication.changes` + `ConversationView` is **1–3 days** of design
  work, and it is the piece `conversation.events` (the UI stream) needs.
- `retryTask` — **removed outright** in 1.8; parked tasks became `task_interrupted` reports.
  No upstream replacement. That is a product decision, not a port.
- Three Swift touchpoints must change: `Session.swift`'s `commit(_ writes:) -> Int` against
  the new `commit(batches, receive) -> CommitResult`, `Reports.swift` switching on
  `info["type"]` where 1.8 now tags by `kind` (the port shims this in JS, it is not a fix),
  and the two removed methods above.

The patch and the per-change rationale are in `vendor/`:
`pi-durable-1.8.0.patch` (17 files, 36 KB, against pristine `4e1120bb`) and
`PORT-NOTES.md`.

**Consequence for the decision.** Updating PiDurableKit is no longer weeks of unknown work:
it is 38 mechanical fixes (done, in the patch) plus one bounded design piece. But
`conversation.events` staying dead until that piece lands means a chat UI cannot stream from
the harness on 1.8.0 yet — which is exactly what BellBot's web UI would want. So the honest
sequencing is: prove 1.4.0 on the A2925 first (the three tests in this package), then decide
whether to spend the 1–3 days.
