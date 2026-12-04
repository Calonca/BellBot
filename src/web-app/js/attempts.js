/* The three-strike rule for guest face verification, in one place.
   Mirrors Sources/HotelCore/IdentityAttempts.swift (qualityFailures / result / active / completed).
   Contract: BRIDGE.md, "Guest verification attempts". `dev-backend.js` uses this instead of its own copy.
   Pure: every function returns a new record and never touches storage. The caller owns persistence. */
(() => {
  'use strict';
  const MAX_STRIKES = 3;
  const NO_MATCH_TEXT = 'Your face did not match the guest identity. Please visit reception with your ID.';
  const EXHAUSTED_TEXT = 'Three scans could not be completed. Please visit reception with your ID.';

  /** A stay's record with no attempts yet. */
  const empty = () => ({ qualityFailures: 0, result: null, active: null, completed: null });

  /** A quality failure: the frame was unusable, which says nothing about who the guest is. */
  const quality = (cause) => ({ kind: 'quality', cause: String(cause == null ? '' : cause) });

  const isQuality = (r) => !!r && typeof r === 'object' && r.kind === 'quality' && typeof r.cause === 'string';
  const same = (x, y) => x === y || (isQuality(x) && isQuality(y) && x.cause === y.cause);
  const failure = (code) => { const e = new Error('attempts: ' + code); e.code = code; return e; };

  function normalizeResult(result) {
    if (result === 'matched' || result === 'noMatch') return result;
    if (isQuality(result)) return quality(result.cause);
    return null;
  }

  /** Reads a stored record. Missing is a stay with no attempts; the old dev shape { quality, result } is migrated. */
  function normalize(raw) {
    if (!raw || typeof raw !== 'object') return empty();
    if (Object.prototype.hasOwnProperty.call(raw, 'qualityFailures')) {
      const failures = Number(raw.qualityFailures);
      return {
        qualityFailures: Number.isInteger(failures) && failures > 0 ? failures : 0,
        result: normalizeResult(raw.result),
        active: typeof raw.active === 'string' ? raw.active : null,
        completed: typeof raw.completed === 'string' ? raw.completed : null,
      };
    }
    const legacy = Number(raw.quality);
    const result = raw.result && typeof raw.result === 'object'
      ? (typeof raw.result.quality === 'string' ? quality(raw.result.quality) : null)
      : normalizeResult(raw.result);
    return { qualityFailures: Number.isInteger(legacy) && legacy > 0 ? legacy : 0, result, active: null, completed: null };
  }

  /** Three quality failures, or one noMatch on a usable frame, send the guest to reception. */
  const blocked = (a) => a.qualityFailures >= MAX_STRIKES || a.result === 'noMatch';

  /** The text the guest sees for this record (IdentityAttempts.guestText). */
  function guestText(a) {
    if (a.result === 'noMatch') return NO_MATCH_TEXT;
    if (a.result && a.result.kind === 'quality') {
      if (blocked(a)) return `${a.result.cause} ${EXHAUSTED_TEXT}`;
      const left = MAX_STRIKES - a.qualityFailures;
      return `${a.result.cause} You have ${left} more ${left === 1 ? 'attempt' : 'attempts'}.`;
    }
    return '';
  }

  /** Marks a scan as in flight under its requestId. A blocked record refuses; a completed requestId is stale. */
  function begin(a, requestId) {
    const rec = normalize(a), id = String(requestId || '');
    if (blocked(rec)) throw failure('blocked');
    if (!id || rec.completed === id) throw failure('stale');
    return { ...rec, active: id };
  }

  /**
   * Records the outcome of the scan `requestId` began. A replay of the last outcome is a no-op
   * (`changed: false`) so a duplicated reply never counts twice. An outcome for another scan,
   * or any outcome once blocked, is refused and leaves the record alone.
   */
  function record(a, outcome, requestId) {
    const rec = normalize(a), id = String(requestId || ''), result = normalizeResult(outcome);
    if (!result) throw failure('outcome');
    if (rec.active === null && rec.completed === id && same(rec.result, result)) return { record: rec, changed: false };
    if (!id || rec.active !== id || blocked(rec)) throw failure('stale');
    const next = { ...rec, active: null, completed: id, result };
    if (result === 'matched') next.qualityFailures = 0;
    else if (result !== 'noMatch') next.qualityFailures = rec.qualityFailures + 1;
    return { record: next, changed: true };
  }

  /** An explicit new visit for this stay: the only way a blocked record becomes usable again. */
  const clear = () => empty();

  /** Reads one stay's record from a { bookingReference: record } map. */
  const read = (all, ref) => normalize(all && all[String(ref)]);

  /** Writes one stay's record into that map; `null` deletes that stay only. */
  function write(all, ref, a) {
    const next = { ...(all && typeof all === 'object' ? all : {}) };
    if (a) next[String(ref)] = normalize(a); else delete next[String(ref)];
    return next;
  }

  window.BellBotAttempts = { MAX_STRIKES, empty, quality, normalize, blocked, guestText, begin, record, clear, read, write };
})();
