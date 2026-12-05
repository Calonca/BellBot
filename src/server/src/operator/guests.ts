/**
 * The demo guest directory: one server-side list, in the durable store (bellbot.guests), behind one call,
 * `operator.addDemoGuest` (and `operator.demoGuests`, `operator.removeDemoGuest`). The yellow Add guest button,
 * Operator setup and the enroll page all register through it, and the voice check-in looks guests up in it.
 * Wire: GET /api/dev/guests, POST /api/dev/guests {method, args}. The page keeps at most a cache.
 */
import type { JsonObject } from "@earendil-works/pi-durable";
import type { DurableState, GuestsValue } from "../durable/store.ts";

/** The bundled stays (src/robot-sim/GuestDirectory.json and the iPad's selfie stay): codes a demo guest cannot take. */
export const FIXTURE_REFS = ["ML-2048", "ML-3176", "ML-9901"];
const NAME_PART = /^[\p{L}][\p{L}\p{M} '’-]{0,39}$/u;
const REF_RE = /^[A-Z0-9][A-Z0-9-]{0,15}$/;
const clean = (v: unknown): string => String(v ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
export class GuestError extends Error {}
const fail = (msg: string): never => { throw new GuestError(msg); };

/** Builds the stay for operator.addDemoGuest's args ({name} or {givenName, surname}, reference?, nights?, room?, language?). */
export const demoStay = (args: Record<string, unknown>, taken: (ref: string) => boolean): JsonObject => {
  const full = clean(args.name), parts = full.split(" ");
  const given = full ? parts[0] ?? "" : clean(args.givenName), family = full ? parts.slice(1).join(" ") : clean(args.surname);
  if (!NAME_PART.test(given) || (family && !NAME_PART.test(family))) fail("Enter a name using letters, spaces, hyphens or apostrophes.");
  let ref = clean(args.reference).toUpperCase();
  if (ref) {
    if (!REF_RE.test(ref)) fail("Use up to 16 letters A–Z, digits or hyphens for the booking code.");
    if (taken(ref)) fail("That booking reference is already used.");
  } else {
    do { ref = "ML-" + String(1000 + Math.floor(Math.random() * 9000)); } while (taken(ref));
  }
  const n = Math.round(Number(args.nights) || 2);
  if (n < 1 || n > 28) fail("Choose 1 to 28 nights.");
  const roomName = clean(args.room) || "Demo room";
  if (roomName.length > 40) fail("Keep the room name under 40 characters.");
  const digits = ref.replace(/\D/g, "");
  const language = typeof args.language === "string" && ["en", "de", "fr", "it"].includes(args.language) ? args.language : "en";
  return { reference: ref, guestName: family ? given + " " + family : given, documentEnding: (digits.slice(-4) || "0000").padStart(4, "0"),
    room: roomName, nights: n, nightlyRateCHF: 0, language, demo: true };
};

/** The directory's calls. Each change is one durable commit; every answer carries the whole directory for the page's cache. */
export const guestCalls = (store: DurableState) => {
  const list = (g: GuestsValue) => ({ walkins: g.walkins, demoids: g.demoids });
  return {
    "operator.demoGuests": async () => list(await store.guests()),
    "operator.addDemoGuest": async (args: Record<string, unknown>) => {
      let stay: JsonObject | undefined;
      const g = await store.guests((d) => {
        stay = demoStay(args, (ref) => FIXTURE_REFS.includes(ref) || d.walkins.some((w) => w.reference === ref));
        d.walkins = d.walkins.concat([stay]).slice(-50);
      });
      return { reference: stay?.reference, stay, ...list(g) };
    },
    "operator.removeDemoGuest": async (args: Record<string, unknown>) => {
      const ref = clean(args.reference).toUpperCase();
      const g = await store.guests((d) => {
        if (!d.walkins.some((w) => w.reference === ref)) fail("Only added demo guests can be removed.");
        d.walkins = d.walkins.filter((w) => w.reference !== ref);
        delete d.demoids[ref];
      });
      return list(g);
    },
    /** The demo ID tokens the page signed (js/demo-guests.js), kept beside their guests. */
    "operator.saveDemoIDs": async (args: Record<string, unknown>) => {
      const ids = args.ids && typeof args.ids === "object" ? args.ids as Record<string, unknown> : {};
      const g = await store.guests((d) => {
        for (const [k, v] of Object.entries(ids)) {
          const ref = k.toUpperCase();
          if (typeof v === "string" && v.length < 2000 && d.walkins.some((w) => w.reference === ref)) d.demoids[ref] = v;
        }
      });
      return list(g);
    },
    /** A guest this browser registered before the directory moved to the server, handed over once with its code. */
    "operator.importDemoGuest": async (args: Record<string, unknown>) => {
      const g = await store.guests((d) => {
        const stay = demoStay(args, (ref) => FIXTURE_REFS.includes(ref) || d.walkins.some((w) => w.reference === ref));
        d.walkins = d.walkins.concat([stay]).slice(-50);
      });
      return list(g);
    },
  } as Record<string, (args: Record<string, unknown>) => Promise<unknown>>;
};
