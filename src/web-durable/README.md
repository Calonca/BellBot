# web-durable: the durable backend of a visit

A small Node service that owns the two things a hotel visit must not lose when the page reloads,
the dev server restarts or the process is killed:

1. **the attempt records** — guest face-verification quality strikes, the sticky `noMatch`, and the
   scan in flight, keyed by booking reference;
2. **the stay ledger** — proposals, confirmations and the end of a session, as an append-only log
   plus the folded state, keyed by booking reference;
3. **the turn journal** — every conversation exchange the guest and the robot actually had: the
   guest's final transcript, the robot's reply, where playback was cut, and what a restart killed.

It is the third implementation of `window.bellbotNative`'s method table: native
(`Sources/Concierge/Hybrid/HybridBridge.swift`), browser (`src/web-app/js/dev-backend.js`), and this.
State lives in one SQLite file through the real [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable)
**1.8.0**. There is no model here: every LLM call stays in `src/web-app/dev_server.py` and the app.

```bash
cd src/web-durable
pnpm install            # needs Node >= 22.19; this machine runs 26
node server.mjs         # http://127.0.0.1:8792, store ./bellbot-durable.sqlite
node --test             # the suite; no browser, no service, no network
```

Flags: `--port` / `BELLBOT_DURABLE_PORT` (default 8792), `--host` / `BELLBOT_DURABLE_HOST`
(default `127.0.0.1`), `--store` / `BELLBOT_DURABLE_STORE` (default `src/web-durable/bellbot-durable.sqlite`).

The browser reaches it **on its own origin**: `src/web-app/dev_server.py` proxies `/durable/*`
here, because the page's Content Security Policy allows `connect-src 'self'` and not an arbitrary
loopback port. Opening the page from the dev server therefore needs no configuration at all.
`?durable=http://host:port` or the `bellbot-dev.durableUrl` localStorage key still point the page at
a service directly — that origin then has to be in the CSP, and the service's CORS allows loopback
origins only. With the service down the dev backend
keeps working exactly as before, in localStorage, and the dev panel says `durable: local`.
**A tester can always see which one is live**: `app.info.durable` and the line at the bottom of the
``` ``` dev controls panel.

## The HTTP surface

```
GET  /durable/status
  -> { available: true, store: "<sqlite path>", piDurable: "1.8.0", owns: ["attempts", "stay"] }

POST /durable/call   { method, args }
  -> { ok: true, result } | { ok: false, error: "<user-facing message>" }
```

A rejected step is HTTP 200 with `ok: false` and the text the bridge would have carried — the same
shape as the native reply. Malformed JSON is 400; an unknown route is 404. CORS allows loopback
origins only (`http://localhost:*`, `http://127.0.0.1:*`); anything else is 403. The server binds
`127.0.0.1` by default.

### Methods (bridge names, no invented ones)

| Method | Args | Result | What it does |
|---|---|---|---|
| `gate.load` | – | `{ loaded, stays: [{ reference, record, blocked, message, history }] }` | the records this service holds; a read, never a clear |
| `gate.startNewArrival` | `{ reference, requestId }` | `{ reference, record, cleared: true, ... }` | the explicit new visit: the only clear, and it retires the other stays |
| `arrival.lookup` | `{ reference }` | `{ returning, blocked, record, message, history }` | `DepthScanner.returning`: may this guest scan, or must they see reception? |
| `arrival.confirm` | `{ reference, requestId }` | `{ enrolled, record, blocked, message, entryId }` | the arrival is confirmed; the strikes stay put; appends `arrival.confirmed` |
| `face.begin` | `{ reference, requestId }` | `{ changed, record, ... }` | `A.begin`: claim this scan under its requestId |
| `face.begin` | `{ reference, requestId, result }` | `{ changed, record, ... }` | `A.record`: commit the scan's outcome (`"matched"`, `"noMatch"`, `{ kind: "quality", cause }`) |
| `stay.snapshot` | `{ reference, stay?, requestId? }` | `Snapshot` | the stay; `stay` seeds the booking once, then the durable ledger wins |
| `stay.propose` | `{ reference, kind, ... , requestId? }` | `{ id, title, detail }` | `ReservationStore.propose`; the proposal is stored, so it survives a restart |
| `stay.confirm` | `{ reference, id, requestId? }` | `Snapshot` | `ReservationStore.confirm`; exactly-once, the proposal is consumed once |
| `session.end` | `{ reference, requestId? }` | `{ ended, record, ... }` | `endSession()`: drops the pending proposals, keeps the stay and the record |
| `turn.start` | `{ turnId, stayReference, startedAtMs, transcript? }` | `{ turnId, state, resumed, ... }` | speech started: open the turn under the id the page minted. The same id again is a **resume** (a counter, no entry) |
| `turn.commit` | `{ turnId, transcript, endedAtMs, offsets? }` | `{ committed, replayed, transcript, entryId }` | the 400 ms endpoint confirmed the phrase: append `turn.committed`. Replaying the id is a no-op |
| `reply.spoken` | `{ turnId, text, clauses? }` | `{ spoken, text, clauses, entryId }` | the robot's reply, whole and clause by clause, before the first clause plays |
| `turn.truncateReply` | `{ turnId, clauseIndex, playedMs }` | `{ truncated, clauseIndex, playedMs }` | a barge-in or `voice.stop` cut the reply: append `reply.truncated`; the text stays |
| `turn.interrupt` | `{ turnId, reason }` | `{ interrupted, reason, dropped }` | a turn that will never commit: append `turn.interrupted`, or drop it if nothing was heard |
| `turn.backchannel` | `{ turnId }` | `{ counted, backchannels }` | "mm hmm": a counter on the open record, never an entry and never history |
| `turn.status` | `{ reference? }` | `{ loaded, open: [...] }` | crash recovery's read: which turns are open right now. Never writes |
| `turn.recover` | – | `{ recovered, closed, dropped }` | startup: close every open turn, `reason: "restart"`, or drop it if it heard nothing |
| `turn.history` | `{ reference }` | `{ turns: [...] }` | the folded history: committed and interrupted turns, journal order |

`Snapshot` is BRIDGE.md's: `{ stay: { guestName, hotelName, roomName, confirmationCode, checkIn,
checkOut, nightlyRateCHF }, car: { pickup, destination, fareCHF } | null }`, dates ISO 8601.
The attempt record is `attempts.js`'s: `{ qualityFailures, result, active, completed }`.

## Which pi-durable surface, and why

`createSession()`, not `Harness`. A Harness exists to run agents: it owns a model provider, a task
scheduler, transcripts, compaction and an inbox. Every fact this service keeps is a document commit
that resolves in milliseconds against SQLite, so the kernel plus documents is the right size, and
`createSession(storage)` never asks for a model. Concretely:

```js
const storage = await openNodeSqliteStorage(path);   // one SQLite file, WAL
const session = createSession(storage);              // no Harness, no provider
session.commit(async (tx) => { ... }, BACKGROUND_CONTEXT);
```

- `defineDocFamily({ scope: 'session', family: true })` — one document per booking reference:
  `bellbot.attempts`, `bellbot.stay`, `bellbot.request`.
- `defineDoc({ scope: 'session' })` — `bellbot.index`: the stay references, the journal order and
  each stay's ledger conversation id.
- `defineEntry('bellbot.ledger')` + `tx.appendEntry()` — the append-only history of a stay is a real
  pi-durable conversation log, one conversation per booking reference, read back with `tx.scanEntries()`.
  `readLedger(reference)` is how the tests read it.
- `defineDocFamily({ kind: 'bellbot.turn' })` — the **open turn**, keyed by turn id: the only
  mutable part of a conversation turn, and only until the endpoint confirms it.
- `defineEntry('bellbot.turns')` + `tx.appendEntry()` — the turn journal, its **own** conversation
  per stay (`index.turns`), read back with `readTurnJournal(reference)` and folded by
  `turnHistory(reference)`. Deliberately not the ledger, and deliberately not `bellbot.request`.
- `session.snapshot()` for a read; `session.commit()` for a mutation. Reads never write.

## What is genuinely durable, and what is not

Durable across process restart, page reload and `kill -9` (they are pi-durable document commits in
SQLite with WAL):

- the attempt record (quality count, result, active scan, last completed requestId) and its history;
- the stay ledger and its proposals, plus the append-only log of every proposal, confirmation,
  arrival and session end;
- the turn journal: every committed exchange, every spoken reply, every truncation, every turn a
  restart or a superseded id closed;
- the request journal that makes each mutation exactly-once.

Not durable, by design:

- the booking facts themselves (the directory is a fixture in `dev-backend.js`; the first
  `stay.snapshot` seeds them and they are never overwritten);
- enrollment / face-template records — that is the Keychain's job, and no face data exists in a browser;
- the gate state (`gate.load` arms it), the UI state, the model catalog, speech;
- what happens *after* a request is accepted but before it commits: nothing is written, and the
  caller's retry applies it once (see below).

## The turn model

A **turn** is an exchange, not a phrase: one guest turn plus the robot's reply, committed once when
the 400 ms endpoint confirms the phrase ended. The durable store is the demo's source of truth for
turns; the only other reader is crash recovery.

- **The id is minted by the page when speech starts**, carried to the store as the turn's request
  id, and **kept across a resume** — a guest who only drew breath gets the same turn back
  (`turn.start` with the same id is a counter, `resumes`, not a second turn). A barge-in mints a
  new id.
- **Immutable once the phrase is finished.** `bellbot.turn` is mutable only while the turn is open
  and unconfirmed; `turn.commit` appends one entry to `bellbot.turns` and flips the record to
  `committed`, after which nothing writes it again. There is no mutable-then-committed transcript:
  our STT is whole-file Whisper, which never edits past tokens, so there is nothing to edit.
- **Partials and the level meter are never durable.** Only the final transcript becomes an entry.
  An abandoned (resumed) read is never written — the open record carries a counter for debugging
  and nothing else. A reply is one entry with its full text and its clause list, so a cut is exact:
  `turn.truncateReply` appends `{ turnId, clauseIndex, playedMs }` and the next request's context
  folds **heard clauses only** (`reply.clausesHeard`). Cancelling audio never cancels the committed
  write; proposals keep their own requestId.
- **A backchannel is not a turn**: a counter on the open record at most.
- **Times are millisecond offsets from the turn start and wall clock**, both on every entry: `atMs`
  is the offset, `at` the ISO time, and a commit's `offsets` carries `endOfSpeechMs` and
  `commitMs` derived from `startedAtMs`.
- **Crash recovery** is one reader: `turn.status` lists what is open, and `turn.recover` at startup
  closes each open turn with `turn.interrupted { reason: "restart" }` when it heard a final
  transcript or a spoken clause, and drops it when it heard nothing (so a resume that never reached
  an endpoint leaves no trace). A turn that interrupts itself that way refuses a late `turn.commit`.
- **The vocabulary is `turn.committed`, `reply.spoken`, `reply.truncated`, `turn.interrupted`**,
  and `turn.history` folds exactly those into history: a turn that never committed is not in it.

Turns get their own journal on purpose. The existing request journal keeps only the last 200 ids,
so carrying turn ids there would have evicted proposal ids — a turn is deduped by its own record's
`state` and by its own conversation instead, and `gate.load`'s `requests` count never moves
because of speech.

### The two choices that are expensive to reverse

1. **The turn id is the identity of the exchange, and it is minted on the client.** Every retry,
   resume and replay keys on it, and `turn.commit` answers the first commit whatever payload is
   resent. Handing identity to the server later means rewriting every consumer's dedupe, and the
   open-turn record, the journal and the fold all assume the page owns the id.
2. **The journal is a second conversation per stay, not the ledger.** Its entries are a different
   shape (clauses, offsets, no proposal), its retention is different, and its fold is different.
   Folding turns into `bellbot.ledger` after the fact would rewrite every history reader — the
   demo's own context builder included — and the crash-recovery reader would lose the split between
   "a guest said this" and "the stay changed".

## Where pi-durable's semantics do not map onto the bridge

This is the honest part.

1. **There is no request-id primitive for documents.** pi-durable dedupes by request id only for
   conversation *submissions* (`submissionByRequest`). Exactly-once here is a construction of mine:
   the mutation and a `bellbot.request` document keyed by `requestId` are written in the *same*
   `session.commit()`, so a replay of that id returns the recorded result. It is atomic because the
   commit is atomic; it is not a runtime feature, and it is bounded to the last 200 request ids.
2. **The attempt record has its own marker, and it is the better one.** `attempts.js` already
   declares `completed` + `active`, so a replayed outcome is a no-op inside the record itself. The
   journal answers first (same requestId -> the first result, `changed: true`); if the journal entry
   has been evicted, the record still answers `changed: false`. Two layers, both durable.
3. **A commit is visible only when it is published, not when it is admitted.** pi-durable group-commits
   and publishes in line order, a macrotask apart; `commit()` resolves after publication, so the HTTP
   reply is never ahead of the store — but two concurrent calls are serialized on the Session line, and
   a second browser tab would see the first tab's write only after publication. The bridge has no
   notion of a stale read, so this costs nothing here; a multi-client design would need to care.
4. **Crash resume does not exist, and the bridge does not need it.** pi-durable can resume *tasks*;
   the bridge's actions are one-shot UI steps. What survives a crash is the record and the ledger; an
   interrupted HTTP call is the caller's to retry with the same `requestId`. Nothing is resumed.
5. **The bridge has no "current stay" pointer.** Native methods take no reference (`gate.load`,
   `stay.snapshot`, `session.end`) because the Swift app holds the stay in memory. A durable service
   must be told, so every method here takes `reference` even where BRIDGE.md's table shows no args.
   That is an extension, not a change: extra args are ignored by the native bridge.
6. **`face.begin` carries two phases and an outcome.** The sensor lives in the browser, so the verdict
   cannot be observed by the service; `face.begin` therefore accepts an optional `result` and means
   `A.begin` without it and `A.record` with it. The journal keys the two phases apart
   (`face.begin/claim`, `face.begin/record`), because one bridge method name is not one operation.
7. **A requestId is the identity, not the payload.** Resending the same id with a different payload
   replays the first result. The dev backend mints one id per user action (a scan, a confirmation),
   which app.js does not provide: a *re-run* of a scan is a new action and gets a new id, so a strike
   interrupted between commit and reply can still be counted twice. Only a retry of the same action is
   exactly-once.
8. **Texts are stated twice.** `attempts.js` / the Swift app own the guest texts, and this service
   repeats them for callers that are not the web UI; the dev backend renders from the record via
   `attempts.js`. They must stay in step.

Known limitations, stated plainly: no authentication (any process on the box, or any web page served
from loopback, can call it), one hotel and one tablet per store, no per-stay authorization, no TLS,
and a single writer (`openNodeSqliteStorage` is one connection; two servers on one file would fight).

## Tests

`node --test` in this directory. `test/attempts.test.mjs` is the three-strike rule and its clear
conditions; `test/turn.test.mjs` is the turn journal: idempotent commit, a resume with no history,
truncation after a commit, restart recovery, two turns folding in order, and the proof that no
level meter or partial ever reaches the file; `test/persistence.test.mjs` closes and reopens the same SQLite file;
`test/exactly-once.test.mjs` replays request ids, including across a reopen;
`test/stay.test.mjs` is the ledger, its refusals and its append-only log;
`test/http.test.mjs` starts the server on an ephemeral port and drives a call end to end;
`test/browser-wiring.test.mjs` loads the real `src/web-app/js/dev-backend.js` with a stub DOM and
proves it delegates when the service is up and falls back to localStorage when it is not.
