import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { DurableStore, startOfDay } from "../src/durable/store.ts";
import type { Method } from "../src/bridge/contract.ts";

/** A throwaway SQLite file per test, removed afterwards. */
export const tempStore = (t: TestContext): { file: string; open: () => Promise<DurableStore> } => {
  const dir = mkdtempSync(path.join(tmpdir(), "bellbot-durable-"));
  const file = path.join(dir, "state.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { file, open: () => DurableStore.open(file) };
};

/** The quality-failure outcome shape src/web-app/js/attempts.js declares. */
export const quality = (cause: string): { kind: "quality"; cause: string } => ({ kind: "quality", cause });

/** A stay seed shaped like ReservationStore's snapshot, for stay.* tests.
    The bridge's dates are Zurich day starts (freshLedger uses startOfDay/addDays). */
export const seedFor = (reference = "ML-2048") => {
  const checkIn = new Date(startOfDay(Date.now()));
  const nextDay = (ms: number, n: number) => startOfDay(ms + n * 86400e3);
  return {
    reference,
    stay: {
      guestName: reference === "ML-2048" ? "Alex Morgan" : "Noa Keller",
      hotelName: "Maison du Rhin",
      roomName: reference === "ML-2048" ? "River View King" : "Garden Twin",
      confirmationCode: reference,
      checkIn: checkIn.toISOString(),
      checkOut: new Date(nextDay(checkIn.getTime(), 3)).toISOString(),
      nightlyRateCHF: 260
    }
  };
};

/* The tests read wire shapes the store deliberately types loosely (the page consumes them), so
   one helper casts: the reference tests asserted on the same fields without a type system. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const call = (store: DurableStore, method: string, args: Record<string, unknown> = {}): Promise<any> =>
  store.call(method as Method, args);

/** One scan as the app runs it: claim under the requestId (A.begin), then commit the outcome (A.record). */
export const scan = async (
  store: DurableStore,
  result: "matched" | "noMatch" | { kind: "quality"; cause: string },
  options: { reference?: string; requestId?: string } = {}
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> => {
  const reference = options.reference ?? "ML-2048";
  const requestId = options.requestId ?? "scan-" + Math.random().toString(36).slice(2, 10);
  await call(store, "face.begin", { reference, requestId });
  return call(store, "face.begin", { reference, requestId, result });
};
