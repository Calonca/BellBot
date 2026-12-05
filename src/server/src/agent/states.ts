/**
 * The screen state machine. Whatever BellBot's screen shows (a map, the floor plan and walk, the stay, a car review,
 * the check-in steps, the room key) is a state owned by one conversation topic: the decision labels in its row.
 * The decision model classifies each turn; `transition` alone decides what happens to the state on screen; and
 * `statePrompt` tells the live and decision models the current state and the states they can reach from it, each
 * with its one-line capability. Adding a row updates the transition and both prompts.
 *
 * The page owns the screens (src/web-app/js/app.js: it reports the state with the turn and closes it on "close");
 * the camera director's VIEW_FOR table follows whatever is open.
 */
import type { Decision } from "./tiers.ts";

export type StateKind = "map" | "indoor" | "stay" | "ride" | "checkin" | "key";
/** What the screen shows now. `waiting`: a flow the guest has not finished (a booking awaiting their yes, the robot walking). */
export type ScreenState = { kind: StateKind; value: string; waiting: boolean };
/** The guest's stage: which states are reachable from here. */
export type Stage = { checkedIn: boolean; keyState?: string; indoorOffer: boolean; rideOffer: boolean };

type Row = {
  /** The decision labels of this state's topic: a turn with one of them stays in (or moves to) this state. */
  labels: readonly Decision[];
  /** One line for the models: what BellBot can do (reaching this state). */
  can: string;
  /** For the decision model: the labels that reach it. */
  via: string;
  /** Reachable at this stage (e.g. no key before check-in, no booking without a reviewed ride). */
  reachable: (s: Stage) => boolean;
  /** The state as a fact. */
  shows: (value: string) => string;
};

export const STATES: Readonly<Record<StateKind, Row>> = {
  map: { labels: ["map", "navigate", "nearby"], can: "show a place, the route to it or places nearby on the map", via: "map, navigate, nearby",
    reachable: () => true, shows: (v) => `the map${v ? ` of ${v}` : ""}` },
  indoor: { labels: ["walk"], can: "walk the guest to a place inside the hotel", via: "navigate, then walk on their yes",
    reachable: () => true, shows: (v) => `the floor plan with the way to ${v || "a place in the hotel"}` },
  checkin: { labels: ["checkin"], can: "start the check-in", via: "checkin",
    reachable: (s) => !s.checkedIn, shows: () => "the check-in steps" },
  stay: { labels: ["stay"], can: "show the guest's stay and booking", via: "stay",
    reachable: (s) => s.checkedIn, shows: () => "the guest's stay" },
  key: { labels: ["key"], can: "print or replace the room key", via: "key",
    reachable: (s) => s.checkedIn && s.keyState !== "printing", shows: (v) => `the room key${v ? ` (${v})` : ""}` },
  ride: { labels: ["ride"], can: "review a hotel car, booked on the guest's yes", via: "ride",
    reachable: () => true, shows: (v) => `the hotel car review${v ? ` to ${v}` : ""}` },
};
export const STATE_KINDS = Object.keys(STATES) as StateKind[];
/** Labels that start a new topic: any state's labels, and a new request to look into. */
const NEW_TOPIC: ReadonlySet<Decision> = new Set<Decision>([...STATE_KINDS.flatMap((k) => STATES[k].labels), "delegate"]);

/**
 * The one transition rule, from the state on screen and this turn's decision:
 * keep: side talk, noise, garbled speech, the same topic, or the decision model's "same" (a follow-up on what is shown);
 * replace: the same topic with a new value (another place): the new state's own event replaces it;
 * hold: a new topic while the state is waiting on the guest (a booking awaiting their yes, the robot walking): it stays open,
 *   the live model is told it is waiting, and it is never closed silently;
 * close: a new topic, or the decision model's "other": the page closes it (the new topic opens its own state, else the chat).
 * A turn decided by rules carries no "same"/"other": a yes, thanks or a name keeps the state.
 */
export const transition = (from: ScreenState | undefined, d: { decision: Decision; value: string; screen?: "same" | "other" }): "keep" | "replace" | "hold" | "close" | undefined => {
  if (!from) return undefined;
  if (d.decision === "side" || d.decision === "noise" || d.decision === "unclear") return "keep";
  if (STATES[from.kind].labels.includes(d.decision)) return d.value && from.value && d.value.toLowerCase() !== from.value.toLowerCase() && from.kind === "map" ? "replace" : "keep";
  if (d.screen === "same") return "keep";
  if (d.screen === "other" || NEW_TOPIC.has(d.decision)) return from.waiting ? "hold" : "close";
  return "keep";
};

/**
 * The current state and the states reachable from it, generated from STATES each turn: for the live model (what it may
 * offer, so it neither denies nor invents an ability) and, with `decision`, for the decision model (the labels and the screen field).
 */
export const statePrompt = (from: ScreenState | undefined, stage: Stage, decision = false): string => {
  const now = from ? `${STATES[from.kind].shows(from.value)}${from.waiting ? ", waiting for the guest to finish it" : ""}` : "the chat";
  const can = STATE_KINDS.filter((k) => STATES[k].reachable(stage)).map((k) => `${STATES[k].can}${decision ? ` (${STATES[k].via})` : ""}`);
  let out = `\nYour screen shows ${now}. You can (it appears on the screen when the guest asks): ${[...can, `look into anything that needs research${decision ? " (delegate)" : ""}`].join("; ")}.`;
  if (decision) {
    out += !from ? " Nothing is open: screen is empty." :
      " Set screen: same = the guest, talking to BellBot, goes on with what the screen shows, a follow-up on that place, route, booking or step " +
      "(\"How long is it?\", \"And by tram?\", \"Wie lange dauert das?\", \"Et en tram ?\", \"Quanto ci vuole?\", \"let's go\", \"that one\"); " +
      "other = anything else (another topic, a hotel question, thanks, goodbye). Side talk and noise: same.";
  } else {
    out += " Offer only these; never call yourself text-based or say you cannot show something." +
      (from?.waiting ? " It stays open: answer what they asked, then they can go on with it." : "");
  }
  return out;
};
