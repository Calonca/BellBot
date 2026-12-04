/**
 * The bridge method table, as `src/web-app/BRIDGE.md` declares it.
 *
 * Three backends answer these names: the iPad's native bridge
 * (`Sources/Concierge/Hybrid/HybridBridge.swift`), the in-page dev backend
 * (`src/web-app/js/dev-backend.js`), and this server. A method that exists in one and not the
 * other is a bug the page finds at run time, so the names are typed here once.
 */

export type Method =
  | "app.info"
  | "gate.load"
  | "gate.startNewArrival"
  | "gate.retry"
  | "gate.erase"
  | "face.begin"
  | "face.cancel"
  | "face.preview"
  | "arrival.lookup"
  | "arrival.confirm"
  | "arrival.startOver"
  | "session.end"
  | "stay.snapshot"
  | "stay.propose"
  | "stay.confirm"
  | "models.list"
  | "models.select"
  | "models.refresh"
  | "concierge.route"
  | "concierge.classify"
  | "concierge.answer";

/** Every call carries a booking reference unless the method is device-scoped. */
export type Args = Record<string, unknown>;

/**
 * A bridge rejection: the page turns `message` into guest-facing text verbatim, so these
 * strings are part of the product, not diagnostics.
 */
export class BridgeError extends Error {
  readonly method: Method;
  constructor(method: Method, message: string) {
    super(message);
    this.name = "BridgeError";
    this.method = method;
  }
}

/** The attempt record declared in BRIDGE.md ("Guest verification attempts"). */
export type AttemptResult =
  | "matched"
  | "noMatch"
  | { kind: "quality"; cause: string };

export type AttemptRecord = {
  qualityFailures: number;
  result: AttemptResult | null;
  active: string | null;
  completed: string | null;
};

export type AttemptHistoryEntry = {
  result: AttemptResult;
  requestId: string;
  at: string;
};

export type AttemptView = {
  reference: string | null;
  record: AttemptRecord;
  history: AttemptHistoryEntry[];
  blocked: boolean;
  message: string;
  replayed?: boolean;
};

export const MAX_STRIKES = 3;

/** The one rule: three quality failures, or a single `noMatch`, and the desk is required. */
export const blocked = (record: AttemptRecord): boolean =>
  record.qualityFailures >= MAX_STRIKES || record.result === "noMatch";

/** `IdentityAttempts.guestText`, verbatim. */
export const guestText = (record: AttemptRecord): string => {
  if (record.result === "noMatch") {
    return "Your face did not match the guest identity. Please visit reception with your ID.";
  }
  if (record.result && typeof record.result === "object" && record.result.kind === "quality") {
    const cause = record.result.cause;
    if (blocked(record)) return `${cause} Three scans could not be completed. Please visit reception with your ID.`;
    const left = MAX_STRIKES - record.qualityFailures;
    return `${cause} You have ${left} more ${left === 1 ? "attempt" : "attempts"}.`;
  }
  return "";
};
