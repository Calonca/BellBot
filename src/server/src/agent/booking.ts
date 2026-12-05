/**
 * The guest's booking as the answer model sees it. The page sends what it knows (reference, name,
 * room, dates, rate); every missing detail is generated deterministically from the reference, so the
 * same booking always reads the same: room type, breakfast, view, bed, guests, extras. Upsell offers
 * ride along so the concierge can invite the guest to a spa, a longer stay or a late checkout.
 *
 * Both answer paths put the booking straight into the system prompt (`bookingPrompt`): a tool the model
 * had to call was skipped by Apertus, which then invented rooms and prices. A guest without a booking
 * (a visitor) gets a line saying so, never a generated stay.
 */

export type BookingInput = {
  reference?: string;
  guestName?: string;
  roomName?: string;
  /** The room number the page shows (the key it printed): the model must not invent another. */
  roomNumber?: string;
  checkIn?: string;
  checkOut?: string;
  nightlyRateCHF?: number;
};

export type Booking = {
  reference: string;
  guestName: string;
  roomType: string;
  roomNumber: string;
  bed: string;
  view: string;
  guests: number;
  checkIn: string;
  checkOut: string;
  nights: number;
  nightlyRateCHF: number;
  breakfastIncluded: boolean;
  rateType: string;
  extras: string[];
  totalCHF: number;
};

export type Offer = { id: string; title: string; priceCHF: number; pitch: string };

const ROOM_TYPES = [
  { type: "Classic Double", rate: 189 },
  { type: "Superior Queen", rate: 229 },
  { type: "Deluxe King", rate: 279 },
  { type: "Junior Suite", rate: 389 },
] as const;
const BEDS = ["queen bed", "king bed", "two single beds"] as const;
const VIEWS = ["courtyard view", "city view", "Rhine-side view"] as const;
const RATE_TYPES = ["Flexible rate", "Advance saver (non-refundable)", "Member rate"] as const;
const EXTRAS = ["welcome drink at the bar", "late checkout until 12:00", "parking", "airport transfer"] as const;

/** FNV-1a: a small stable hash, so the same reference always generates the same booking. */
const hash = (text: string): number => {
  let h = 0x811c9dc5;
  for (const char of text) h = Math.imul(h ^ (char.codePointAt(0) ?? 0), 0x01000193) >>> 0;
  return h;
};

const pick = <T>(list: readonly T[], seed: number, salt: number): T => list[(seed >>> salt) % list.length]!;

const DAY = 86_400_000;
// The hotel's calendar day, not UTC's: a stay that starts at local midnight in Basel is 23:00Z the day before, and
// the live test heard "check-in was completed yesterday" for a guest who had just checked in.
const isoDay = (t: number): string => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Zurich" }).format(new Date(t));
const startOfToday = (): number => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); };

/** Whether the page knows a booking at all: a visitor sends none. */
export const hasBooking = (input: BookingInput | undefined): input is BookingInput =>
  !!input && !!((input.reference ?? "").trim() || (input.roomName ?? "").trim());

/** What the room's own name says about its view and bed, so the generated details never contradict it. */
const viewFromName = (name: string): string | undefined =>
  /river|rhine|rhein/i.test(name) ? "Rhine-side view" : /city/i.test(name) ? "city view" : /garden|courtyard/i.test(name) ? "courtyard view" : undefined;
const bedFromName = (name: string): string | undefined =>
  /king/i.test(name) ? "king bed" : /queen/i.test(name) ? "queen bed" : /twin/i.test(name) ? "two single beds" : /double/i.test(name) ? "queen bed" : undefined;

export const bookingFor = (input: BookingInput = {}): Booking => {
  const reference = (input.reference ?? "").trim() || "ML-2048";
  const seed = hash(reference);
  const roomName = (input.roomName ?? "").trim();
  const room = ROOM_TYPES.find((r) => roomName.toLowerCase().includes(r.type.split(" ")[1]!.toLowerCase()))
    ?? pick(ROOM_TYPES, seed, 0);
  const checkInT = Date.parse(input.checkIn ?? "") || startOfToday() - (seed % 2) * DAY;
  const checkOutT = Date.parse(input.checkOut ?? "") || checkInT + (2 + (seed % 3)) * DAY;
  const nights = Math.max(1, Math.round((checkOutT - checkInT) / DAY));
  const nightlyRateCHF = input.nightlyRateCHF && input.nightlyRateCHF > 0 ? input.nightlyRateCHF : room.rate;
  const breakfastIncluded = ((seed >>> 7) & 1) === 1;
  const extras = EXTRAS.filter((_, i) => ((seed >>> (11 + i)) & 3) === 0);
  return {
    reference,
    guestName: (input.guestName ?? "").trim() || "Guest",
    roomType: roomName || room.type,
    roomNumber: (input.roomNumber ?? "").trim() || String(210 + (seed % 6)),
    bed: bedFromName(roomName) ?? (room.type === "Classic Double" ? "queen bed" : pick(BEDS, seed, 3)),
    view: viewFromName(roomName) ?? pick(VIEWS, seed, 5),
    guests: 1 + ((seed >>> 9) & 1),
    checkIn: isoDay(checkInT),
    checkOut: isoDay(checkOutT),
    nights,
    nightlyRateCHF,
    breakfastIncluded,
    rateType: pick(RATE_TYPES, seed, 13),
    extras,
    totalCHF: nights * nightlyRateCHF,
  };
};

/** What the concierge may offer this booking: only what it doesn't already have. */
export const offersFor = (booking: Booking): Offer[] => {
  // The next room type that costs more than this booking's rate: never a "free upgrade" to a smaller room.
  const upgrade = ROOM_TYPES.find((r) => r.rate > booking.nightlyRateCHF &&
    !booking.roomType.toLowerCase().includes(r.type.split(" ")[1]!.toLowerCase()));
  return [
    { id: "spa", title: "Rhine Spa evening pass", priceCHF: 45, pitch: "sauna, steam bath and a 25-minute massage, slots tonight from 18:00" },
    { id: "extend", title: "Stay one more night", priceCHF: Math.round(booking.nightlyRateCHF * 0.85), pitch: `15% off tonight's rate for an extra night, checkout then ${dayText(isoDay(Date.parse(booking.checkOut) + DAY))}` },
    ...(booking.breakfastIncluded ? [] : [{ id: "breakfast", title: "Add breakfast", priceCHF: 24, pitch: "buffet breakfast 06:30-10:30, per person per day" }]),
    ...(booking.extras.some((e) => e.startsWith("late checkout")) ? [] : [{ id: "lateCheckout", title: "Late checkout until 14:00", priceCHF: 35, pitch: "keep the room three extra hours on departure day" }]),
    { id: "earlyCheckout", title: "Early checkout", priceCHF: 0, pitch: "leaving sooner is free on the flexible rate; reception refunds unused nights" },
    ...(upgrade ? [{ id: "upgrade", title: `Upgrade to ${upgrade.type}`, priceCHF: upgrade.rate - booking.nightlyRateCHF, pitch: "per night, subject to availability today" }] : []),
  ];
};

const DATE = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Zurich", weekday: "long", day: "numeric", month: "long" });
const hotelToday = (): string => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Zurich" }).format(new Date());
/** "Monday 7 December (in 2 days)": the model cannot tell today from a date on its own. */
const dayText = (iso: string): string => {
  const days = Math.round((Date.parse(iso) - Date.parse(hotelToday())) / DAY);
  const when = days === 0 ? "today" : days === 1 ? "tomorrow" : days === -1 ? "yesterday" : days > 1 ? `in ${days} days` : `${-days} days ago`;
  return `${DATE.format(new Date(`${iso}T12:00:00Z`))} (${when})`;
};

export const bookingForModel = (booking: Booking): string => {
  const lines = [
    `Today is ${DATE.format(new Date())} in Basel.`,
    `Booking ${booking.reference} for ${booking.guestName}, ${booking.guests} guest${booking.guests > 1 ? "s" : ""}.`,
    `Room ${booking.roomNumber}: ${booking.roomType}, ${booking.bed}, ${booking.view}.`,
    `Check-in ${dayText(booking.checkIn)} from 15:00; check-out by 11:00 on ${dayText(booking.checkOut)}; ${booking.nights} night${booking.nights > 1 ? "s" : ""}.`,
    `${booking.rateType}, CHF ${booking.nightlyRateCHF} per night, total CHF ${booking.totalCHF}.`,
    `Breakfast ${booking.breakfastIncluded ? "included" : "not included"}.`,
    `Extras: ${booking.extras.length > 0 ? booking.extras.join(", ") : "none"}.`,
    "Offers you may suggest (pick at most one that fits the question):",
    ...offersFor(booking).map((o) => `- ${o.title}: ${o.priceCHF > 0 ? `CHF ${o.priceCHF}` : "free"}, ${o.pitch}.`),
  ];
  return lines.join("\n");
};

export const UPSELL_LIVE = "Answer questions about their stay, room, breakfast, dates or price only from this booking; never invent a " +
  "room number, date or price that is not in it. When it fits naturally, end with one short invitation to one of the offers, with " +
  "its price (a spa evening, a night longer, breakfast, late or early checkout, an upgrade). Never more than one offer, never claim " +
  "it is booked: reception or the stay screen can add it.";

export const NO_BOOKING = "This guest has no booking on this screen (a visitor, or not checked in yet). For questions about " +
  "their own stay, room, dates or price, say you can't see a booking and invite them to tap Check in or ask reception; never make one up.";

/** The booking part of an answer's system prompt, for both the one-shot answer and the live tiers. */
export const bookingPrompt = (input: BookingInput | undefined): string =>
  hasBooking(input) ? `The guest's booking:\n${bookingForModel(bookingFor(input))}\n${UPSELL_LIVE}` : NO_BOOKING;
