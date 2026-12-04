import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DurableStore, startOfDay } from './store.mjs';

/** A throwaway SQLite file per test, removed afterwards. */
export function tempStore(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'bellbot-durable-'));
  const file = path.join(dir, 'state.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { file, open: () => DurableStore.open(file) };
}

/** The quality-failure outcome shape src/web-app/js/attempts.js declares. */
export const quality = (cause) => ({ kind: 'quality', cause });

/** A stay seed shaped like ReservationStore's snapshot, for stay.* tests.
    The bridge's dates are Zurich day starts (freshLedger uses startOfDay/addDays). */
export function seedFor(reference = 'ML-2048') {
  const checkIn = new Date(startOfDay(Date.now()));
  const nextDay = (ms, n) => startOfDay(ms + n * 86400e3);
  return {
    reference,
    stay: {
      guestName: reference === 'ML-2048' ? 'Alex Morgan' : 'Noa Keller',
      hotelName: 'Maison du Rhin',
      roomName: reference === 'ML-2048' ? 'River View King' : 'Garden Twin',
      confirmationCode: reference,
      checkIn: checkIn.toISOString(),
      checkOut: new Date(nextDay(checkIn.getTime(), 3)).toISOString(),
      nightlyRateCHF: 260,
    },
  };
}
