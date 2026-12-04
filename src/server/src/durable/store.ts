/**
 * Durable visit state on pi-durable.
 *
 * Surface: `createSession()` over `openNodeSqliteStorage()` — no Harness. A Harness exists to run
 * agents; the facts below are document commits, and the orchestration layer (../agent) owns the
 * Harness it needs. The append-only stay history is a real pi-durable conversation log.
 *
 * Exactly-once is ours: pi-durable dedupes conversation *submissions* only, so every mutation and
 * its requestId are written in one commit, and a replay answers with the live record.
 *
 * TODO(port): the reference implementation is `src/web-durable/store.mjs`, proven by 26 tests.
 * Port it here, keeping the shapes in ../bridge/contract.ts and the semantics in BRIDGE.md.
 */
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { AttemptView } from "../bridge/contract.ts";
import type { Method } from "../bridge/contract.ts";

export type Stay = {
  reference: string;
  guestName: string;
  room: string;
  nights: number;
  checkIn: string;
  checkOut: string;
};

export type Proposal = {
  id: string;
  kind: "checkout" | "car" | "cancelCar";
  title: string;
  detail: string;
};

export interface DurableState {
  /** `gate.load`: every stay record this store knows. */
  load(): Promise<{ loaded: true; stays: AttemptView[]; requests: number }>;
  /** The methods this store owns, keyed by bridge name. */
  call(method: Method, args: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
}

export const openState = async (path: string): Promise<DurableState> => {
  const storage = await openNodeSqliteStorage(path);
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const _unused = storage;
  throw new Error(
    "durable state is not ported yet: see src/web-durable/store.mjs (proven, 26 tests) and move it here"
  );
};
