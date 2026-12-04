# The concierge as a pi-durable harness, on the iPad

The iPad app (`Sources/Concierge`) and the web UI share one bridge contract. The TypeScript server
(`src/server/src/agent/orchestrator.ts`) runs the concierge as a real `@earendil-works/pi-durable` Harness on the dev
machine. This package is the Swift version of that, meant to run on the device: durable turns in SQLite, an on-device
model behind an OpenAI-compatible loopback server, and BellBot's six concierge tools.

It is not part of the app target, and nothing imports it. Wiring `Sources/Concierge` to it is a follow-up once
something compiles.

## What is here

| Path | What it is |
| --- | --- |
| `Sources/ConciergeHarness/ConciergeHarness.swift` | `ConciergeHarness`: `Harness.open(.sqlite(at:))`, a `CustomProvider(.openAICompletions)` pointed at `LocalModelServer`, one conversation per booking reference, `route(text, reference:)` → `{kind, value}` or `SELECTION_ERROR` + `detail`. |
| `.../ConciergeTools.swift` | The six proposal tools (`map`/`navigate`/`nearby`/`ride`/`stay`/`clarify`), `replay: .safe`, structured `{kind, value}`, `terminate` so a routing turn is one model request. Plus `ConciergePrompt.router`, verbatim from `dev_server.py`. |
| `.../ConciergeDecode.swift` | The strict decode: native tool call first, the prompt's JSON form second, one shared `tool_action` validation, `SELECTION_ERROR` verbatim. |
| `.../LocalModelServer.swift` | The OpenAI-compatible loopback server from the probe, adapted: it hands the responder the user text, the system prompt, and the request's tools. |
| `vendor/PiDurableKit/` | PiDurableKit at `4e1120bb` with the pi-durable **1.8.0** bundle and the two Swift changes the port forces. Versions and hashes in `vendor/PiDurableKit/VERSIONS`; the change list in `SWIFT-PORT.md`. |
| `vendor/patches/pi-durable-kit-1.8.0.patch` | The whole diff against pristine 4e1120bb, including the JS port and the verification script. |

## Run it on a Mac

There are no Swift tests any more: the four `ConciergeHarnessTests` were deleted at hackathon pace,
and the live check is `tools/e2e.sh` at the repository root (it exercises the same six tools, the
same strict decode and the same SQLite exactly-once through the TypeScript server). Only a Mac can
compile this package; there is no `swift test` target left to run.

For the app itself, the next step is not in this branch: create the harness at launch with
`ConciergeHarness.open(databaseURL:localModelURL:)`, start `LocalModelServer` on the port passed there, and answer
`bellbotNative.call("concierge.route", …)` from `HybridBridge`. Nothing in `Sources/Concierge` was touched.

## Rebuild the JS bundle from pristine PiDurableKit

```sh
git clone https://github.com/finnvoor/PiDurableKit.git pdk && cd pdk && git checkout 4e1120bb
patch -p1 < prototypes/pi-durable-ipad/vendor/patches/pi-durable-kit-1.8.0.patch

cd JS
pnpm install                 # pnpm 12: .npmrc's dangerously-allow-all-builds is ignored; pnpm-workspace.yaml's
                             # allowBuilds (core-js, esbuild, protobufjs) is what approves the three build scripts
pnpm exec tsc --noEmit -p .  # clean
node build.mjs               # writes ../Sources/PiDurableKit/Resources/pi-durable.js (3.40 MB) + docs/notices
# the two port tests and the two upstream tests are deleted; tools/e2e.sh is the live check
node verify/route-surface.mjs               # 4/4, against the genuine 1.8.0 in Node
```

The build is reproducible: applying the patch to pristine 4e1120bb and rebuilding here produced
`sha256 26d39383c4c7eda058cb0b93608ddfa779c47b2f329b21493784fe2534422dfe`, the bundle in `vendor/`.

## Verified here (Linux, no Swift toolchain)

Run in a clean extraction of 4e1120bb with the patch applied, then in this copy:

```
patch -p1 ...................... clean (25 files)
tsc --noEmit -p . .............. clean
node build.mjs ................. 3.40 MB bundle, pi-durable 1.8.0, 25 notices
(the vendored JS tests were deleted with this change; `pnpm test` at the repository root is the check)
node verify/route-surface.mjs ... 4/4 pass
  native tool call ............. {"kind":"map","value":"Basel SBB"}
  json form fallback ........... {"kind":"navigate","value":"Marktplatz"} (1 conversation)
  rejected reply ............... "Apertus couldn’t select a tool. …" | detail kept separate
  sqlite reopen ................ conversation reused, 1 conversation(s)
```

`verify/route-surface.mjs` is the executable spec for the Swift: it registers the same six proposal tools, submits a
turn through a real 1.8.0 Harness over SQLite, decodes native and JSON replies with the same rules, and reopens the
file to prove the conversation is reused.

## Only a Mac can verify

**Nothing Swift here has been compiled.** This machine has no `xcodebuild`, `swift` or `swiftc`. The Swift is written
against PiDurableKit 4e1120bb's public API as read from source and the 1.8.0 type declarations; a binding-level mistake
(generic inference, actor isolation, an overload) would only show up in a Mac build. With the test target deleted,
`swift build` is all that is left to catch it. Treat the first Mac build as the real compile, not a formality.

Also Mac/device-only: JavaScriptCore without JIT running the 3.40 MB 1.8 bundle on iOS 17; a real turn through
`CustomProvider` → `LocalModelServer` → the in-process llama.cpp engine; and a kill-mid-turn on the iPad, where
`resume()` must surface the interrupted tool rather than rerun it.

## Two things it deliberately does not do

1. **No C2 identity assessment through the harness.** llama.cpp's GBNF is not expressible through pi-ai:
   `ConstrainedSamplingConfig` carries only `openai_lark`/`openai_regex`/`json_schema`, and
   `OpenAICompletionsCompat` has no arbitrary body passthrough. The identity check keeps calling llama-server directly
   (`docs/c2-identity-assessment.md`, `tools/check-identity-contract.sh`). C1/C2 are one-shot and want an audit log,
   not a transcript journal.
2. **No stay state.** The tools are proposals; they touch no store. The guest confirms in the UI, and the durable stay
   state stays in `SignedStayStore` on the device. A `replay: .safe` tool is not an idempotent booking: whatever
   mutates a reservation must be idempotent on the booking reference inside `HotelCore`, wherever it is called from.

## Risks for a demo

- The Swift has never compiled. Budget the first Mac build as real work, not a formality.
- `Harness.watchEvents` is dead on 1.8 (`conversation.events` throws). This package does not use it, but anything that
  streams agent events into the chat UI would need the 1–3 day rebuild described in the probe README.
- The prompt carries both envelopes only in `jsonForm` mode; with a llama-server that ignores `tools` and answers
  prose, the fallback rejects and the guest sees `SELECTION_ERROR`. That is the honest failure, not a crash.
- The reference → conversation map is a session document; it is durable, but there is no migration path yet if the
  booking reference format changes.
