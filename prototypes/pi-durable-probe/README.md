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
| Contract | Exactly-once on a repeated `requestId`; clean reopen after a kill? | `testRepeatedRequestIDRunsTheTurnOnce`, `testReopenResumesWithoutReplayingWork` |

## Run it

On a Mac with full Xcode:

```sh
prototypes/pi-durable-probe/run.sh
```

On the device — the run that actually matters, because it is the only one without JIT:

1. Open `prototypes/pi-durable-probe/Package.swift` in Xcode.
2. Pick the `ProbeTests` scheme and the paired iPad as destination.
3. Run the tests.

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
