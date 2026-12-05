/**
 * Hosted Google Maps Platform, server side: Places API (New) for "what is around here" and the
 * Routes API for directions. The key never reaches the page or the model; the model only sees the
 * compact summaries these functions return.
 *
 * Privacy: the only thing sent to Google is the guest's place query (or a place id) and the hotel's
 * own location. No guest identity, document field or transcript beyond the query leaves this process.
 */
import { log } from "../log.ts";
import { memo, openBudget, type Budget, type Sku } from "./budget.ts";

/** The demo hotel's front door. FHNW Campus Dreispitz stands in for the hotel. */
export const HOTEL = {
  name: "Maison du Rhin",
  site: "FHNW Campus Dreispitz",
  address: "Freilager-Platz 1, 4142 Münchenstein (Basel)",
  location: { lat: 47.5326, lng: 7.6104 },
} as const;

export type LatLng = { lat: number; lng: number };

export type Place = {
  id: string;
  name: string;
  category: string;
  address: string;
  location: LatLng;
  /** Straight-line metres from the hotel. */
  meters: number;
  rating?: number;
  ratingCount?: number;
  openNow?: boolean;
  hours?: string[];
  phone?: string;
  website?: string;
  mapsUri?: string;
};

export type TravelMode = "walk" | "transit" | "drive" | "bicycle";

/** One ride of a transit route, for the page's timeline (line colours as Google publishes them). */
export type TransitLeg = {
  line: string; vehicle: string; color?: string; textColor?: string; headsign?: string;
  from?: string; to?: string; departs?: string; arrives?: string; stops?: number;
};

export type RouteStep = {
  instruction: string; distance?: string; duration?: string; mode?: string;
  /** Google's maneuver (TURN_LEFT, STRAIGHT, …), for the step's arrow. */
  maneuver?: string;
  transit?: TransitLeg;
  /** Raw seconds and metres, so merged walks can be added up. */
  seconds?: number;
  meters?: number;
};

export type Route = {
  destination: Pick<Place, "id" | "name" | "address" | "location">;
  mode: TravelMode;
  duration: string;
  distance: string;
  /** Travel time in seconds, for the arrival time. */
  seconds?: number;
  steps: RouteStep[];
  path: LatLng[];
  /** The same path in Google's encoded form, for the static map. */
  encodedPath?: string;
  warnings: string[];
  mapsUri: string;
};

export class MapsError extends Error {
  override name = "MapsError";
}

/*
 * Field masks pick the SKU: a request is billed at the highest tier any requested field belongs to.
 * IDs only: unlimited free. Pro (5,000 free/month): names, addresses, locations. Enterprise (1,000
 * free/month): ratings, opening hours, phone, website. Only the model's search asks for Enterprise.
 */
const fields = (...names: string[]) => names.map((field) => `places.${field}`).join(",");
const IDS_FIELDS = fields("id");
const PRO_FIELDS = fields("id", "displayName", "formattedAddress", "location", "primaryTypeDisplayName", "googleMapsUri");
const ENTERPRISE_FIELDS = PRO_FIELDS + "," + fields(
  "rating", "userRatingCount", "currentOpeningHours.openNow", "currentOpeningHours.weekdayDescriptions",
  "nationalPhoneNumber", "websiteUri",
);

const ROUTE_FIELDS = [
  "routes.duration", "routes.distanceMeters", "routes.localizedValues", "routes.polyline.encodedPolyline",
  "routes.warnings", "routes.legs.steps.navigationInstruction", "routes.legs.steps.localizedValues",
  "routes.legs.steps.travelMode", "routes.legs.steps.transitDetails",
  "routes.legs.steps.staticDuration", "routes.legs.steps.distanceMeters",
].join(",");

/** Compute Routes Essentials (10,000 free/month): no routingPreference, so no traffic-aware (Pro) routing. */
const MODES: Readonly<Record<TravelMode, string>> = {
  walk: "WALK", transit: "TRANSIT", drive: "DRIVE", bicycle: "BICYCLE",
};

const post = async (url: string, key: string, fieldMask: string, body: object): Promise<any> => {
  if (!key) throw new MapsError("Google Maps is not configured on this server (GOOGLE_MAPS_SERVER_KEY).");
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Goog-Api-Key": key, "X-Goog-FieldMask": fieldMask },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  const data: any = await response.json().catch(() => ({}));
  if (!response.ok) {
    log(`maps: ${new URL(url).host} ${response.status} ${data?.error?.status ?? ""} ${data?.error?.message ?? ""}`);
    throw new MapsError(`Google Maps answered ${response.status}${data?.error?.status ? ` (${data.error.status})` : ""}.`);
  }
  return data;
};

export const metersBetween = (a: LatLng, b: LatLng): number => {
  const rad = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * 6_371_000 * Math.asin(Math.sqrt(h)));
};

const toPlace = (raw: any): Place => {
  const location = { lat: raw.location?.latitude ?? 0, lng: raw.location?.longitude ?? 0 };
  return {
    id: raw.id,
    name: raw.displayName?.text ?? "Unnamed place",
    category: raw.primaryTypeDisplayName?.text ?? "Place",
    address: raw.formattedAddress ?? "",
    location,
    meters: metersBetween(HOTEL.location, location),
    ...(raw.rating === undefined ? {} : { rating: raw.rating, ratingCount: raw.userRatingCount }),
    ...(raw.currentOpeningHours?.openNow === undefined ? {} : { openNow: raw.currentOpeningHours.openNow }),
    ...(raw.currentOpeningHours?.weekdayDescriptions ? { hours: raw.currentOpeningHours.weekdayDescriptions } : {}),
    ...(raw.nationalPhoneNumber ? { phone: raw.nationalPhoneNumber } : {}),
    ...(raw.websiteUri ? { website: raw.websiteUri } : {}),
    ...(raw.googleMapsUri ? { mapsUri: raw.googleMapsUri } : {}),
  };
};

/** Google's encoded polyline format, decoded. */
export const decodePolyline = (encoded: string): LatLng[] => {
  const points: LatLng[] = [];
  let index = 0, lat = 0, lng = 0;
  const next = (): number => {
    let result = 0, shift = 0, byte: number;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (index < encoded.length) {
    lat += next();
    lng += next();
    points.push({ lat: lat / 1e5, lng: lng / 1e5 });
  }
  return points;
};

const stripHtml = (text: string): string => text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

const defined = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== "")) as T;

const transitLeg = (transit: any): TransitLeg => defined({
  line: transit.transitLine?.nameShort ?? transit.transitLine?.name ?? "",
  vehicle: transit.transitLine?.vehicle?.name?.text ?? "Transit",
  color: transit.transitLine?.color,
  textColor: transit.transitLine?.textColor,
  headsign: transit.headsign,
  from: transit.stopDetails?.departureStop?.name,
  to: transit.stopDetails?.arrivalStop?.name,
  departs: transit.localizedValues?.departureTime?.time?.text,
  arrives: transit.localizedValues?.arrivalTime?.time?.text,
  stops: transit.stopCount,
});

const toStep = (raw: any): RouteStep => {
  const transit = raw.transitDetails;
  const instruction = transit
    ? `Take ${transit.transitLine?.vehicle?.name?.text ?? "transit"} ${transit.transitLine?.nameShort ?? transit.transitLine?.name ?? ""}`.trim() +
      (transit.headsign ? ` towards ${transit.headsign}` : "") +
      (transit.stopDetails?.departureStop?.name ? ` from ${transit.stopDetails.departureStop.name}` : "") +
      (transit.localizedValues?.departureTime?.time?.text ? ` at ${transit.localizedValues.departureTime.time.text}` : "") +
      (transit.stopDetails?.arrivalStop?.name ? `, get off at ${transit.stopDetails.arrivalStop.name}` : "") +
      (transit.stopCount ? ` (${transit.stopCount} stops)` : "")
    : stripHtml(raw.navigationInstruction?.instructions ?? "");
  return {
    instruction,
    ...(raw.localizedValues?.distance?.text ? { distance: raw.localizedValues.distance.text } : {}),
    ...(raw.localizedValues?.staticDuration?.text ? { duration: raw.localizedValues.staticDuration.text } : {}),
    ...(raw.travelMode ? { mode: String(raw.travelMode).toLowerCase() } : {}),
    ...(raw.navigationInstruction?.maneuver ? { maneuver: String(raw.navigationInstruction.maneuver) } : {}),
    ...(raw.staticDuration ? { seconds: parseInt(raw.staticDuration, 10) } : {}),
    ...(raw.distanceMeters ? { meters: raw.distanceMeters } : {}),
    ...(transit ? { transit: transitLeg(transit) } : {}),
  };
};

/** Collapse consecutive walking steps of a transit route into one, so the guest hears the rides. */
const compactTransit = (steps: RouteStep[]): RouteStep[] =>
  steps.reduce<RouteStep[]>((out, step) => {
    const last = out[out.length - 1];
    if (step.mode === "walk" && last?.mode === "walk") {
      // One walk: its time and distance are the sum of the parts.
      const seconds = (last.seconds ?? 0) + (step.seconds ?? 0), meters = (last.meters ?? 0) + (step.meters ?? 0);
      return [...out.slice(0, -1), { ...last, seconds, meters,
        ...(seconds ? { duration: `${Math.max(1, Math.round(seconds / 60))} min` } : {}),
        ...(meters ? { distance: distanceText(meters) } : {}) }];
    }
    return [...out, step.mode === "walk" ? { ...step, instruction: step.instruction || "Walk" } : step];
  }, []).filter((step) => step.instruction !== "");

export type Destination = { placeId: string; name?: string } | { query: string } | { location: LatLng; name?: string };

export type SearchOptions = { openNow?: boolean; max?: number; radius?: number; language?: string; detail?: boolean };

export type Maps = {
  readonly configured: boolean;
  /** Places matching `query`, biased to the hotel. `detail` adds hours and ratings (Enterprise SKU) while that budget lasts. */
  searchPlaces(query: string, options?: SearchOptions): Promise<Place[]>;
  /** Directions from the hotel to `destination`. */
  directions(destination: Destination, options?: { mode?: TravelMode; language?: string }): Promise<Route>;
  /** A Google map image (PNG) of the hotel, numbered places and an optional route line. */
  staticMap(request: StaticMapRequest): Promise<Uint8Array>;
  usage(): ReturnType<Budget["usage"]>;
};

export type StaticMapRequest = {
  /** Numbered pins, in list order (at most 9). The hotel is always drawn. */
  places?: LatLng[];
  /** Index into `places` drawn as the selected pin. */
  selected?: number;
  /** A route in Google's encoded polyline form. */
  encodedPath?: string;
  width?: number;
  height?: number;
};

const validLatLng = (p: unknown): p is LatLng =>
  typeof p === "object" && p !== null &&
  Number.isFinite((p as LatLng).lat) && Math.abs((p as LatLng).lat) <= 90 &&
  Number.isFinite((p as LatLng).lng) && Math.abs((p as LatLng).lng) <= 180;

/** The Static Maps query for `request`, without the key; it doubles as the cache key. */
export const staticMapQuery = (request: StaticMapRequest): URLSearchParams => {
  const clamp = (n: unknown, fallback: number) => Math.round(Math.min(Math.max(Number(n) || fallback, 120), 640));
  const places = (Array.isArray(request.places) ? request.places : []).filter(validLatLng).slice(0, 9);
  const path = typeof request.encodedPath === "string" && /^[\x3f-\x7e]{2,8000}$/.test(request.encodedPath) ? request.encodedPath : "";
  const at = (p: LatLng) => `${p.lat.toFixed(6)},${p.lng.toFixed(6)}`;
  const query = new URLSearchParams({
    size: `${clamp(request.width, 640)}x${clamp(request.height, 400)}`,
    scale: "2",
    language: "en",
    region: "CH",
  });
  // BellBot's colours on Google's map: an ink hotel pin, pine numbered places, a pine route.
  query.append("style", "feature:poi.business|visibility:off");
  query.append("markers", `color:0x1A3029|label:H|${at(HOTEL.location)}`);
  places.forEach((p, i) => query.append("markers",
    `${i === request.selected ? "color:0x1A4A3B" : "size:mid|color:0x2F8F7A"}|label:${i + 1}|${at(p)}`));
  if (path) query.append("path", `color:0x1F6F5CFF|weight:6|enc:${path}`);
  return query;
};

const bias = (radius = 3000) => ({
  circle: { center: { latitude: HOTEL.location.lat, longitude: HOTEL.location.lng }, radius },
});

export const createMaps = (options: { key: string; usageFile: string }): Maps => {
  const { key } = options;
  const budget = openBudget(options.usageFile);
  const placesMemo = memo<Place[]>(15 * 60_000);
  const idMemo = memo<string | undefined>(60 * 60_000);
  // Transit times move; a few minutes is still fine for the same guest asking twice.
  const routeMemo = memo<Route>(5 * 60_000);

  const charged = async (sku: Sku | undefined, url: string, mask: string, body: object): Promise<any> => {
    if (sku !== undefined) {
      if (!budget.has(sku)) {
        log(`maps: ${sku} reached its monthly ceiling; refusing the call`);
        throw new MapsError("The map's free monthly allowance is used up. Reception can help with directions.");
      }
      budget.spend(sku);
    }
    return post(url, key, mask, body);
  };

  const searchPlaces: Maps["searchPlaces"] = (query, search = {}) => {
    // Enterprise only while its ceiling lasts; then the same answer without hours or ratings.
    const sku: Sku = search.detail && budget.has("textSearchEnterprise") ? "textSearchEnterprise" : "textSearchPro";
    const cacheKey = JSON.stringify([sku, query.toLowerCase(), search.openNow === true, search.max ?? 6, search.language ?? "en"]);
    return placesMemo(cacheKey, async () => {
      const data = await charged(sku, "https://places.googleapis.com/v1/places:searchText",
        sku === "textSearchEnterprise" ? ENTERPRISE_FIELDS : PRO_FIELDS, {
          textQuery: query,
          languageCode: search.language ?? "en",
          regionCode: "CH",
          pageSize: Math.min(Math.max(search.max ?? 6, 1), 20),
          locationBias: bias(search.radius),
          ...(search.openNow ? { openNow: true } : {}),
        });
      return (data.places ?? []).map(toPlace);
    });
  };

  /** A free-text destination to a place id through the IDs-only search: unlimited and free. */
  const placeIdFor = (query: string): Promise<string | undefined> =>
    idMemo(query.toLowerCase(), async () => {
      const data = await charged(undefined, "https://places.googleapis.com/v1/places:searchText", IDS_FIELDS, {
        textQuery: query, regionCode: "CH", pageSize: 1, locationBias: bias(),
      });
      return data.places?.[0]?.id;
    });

  const directions: Maps["directions"] = async (destination, routeOptions = {}) => {
    const mode = routeOptions.mode ?? "walk";
    const target: Route["destination"] = "location" in destination
      ? { id: "", name: destination.name ?? "Destination", address: "", location: destination.location }
      : "placeId" in destination
        ? { id: destination.placeId, name: destination.name ?? "", address: "", location: { lat: 0, lng: 0 } }
        : { id: (await placeIdFor(destination.query)) ?? "", name: destination.query, address: "", location: { lat: 0, lng: 0 } };
    if (!target.id && target.location.lat === 0) throw new MapsError(`No place found for “${target.name}”.`);
    const cacheKey = JSON.stringify([target.id || target.location, mode, routeOptions.language ?? "en"]);
    return routeMemo(cacheKey, async () => {
      const data = await charged("computeRoutes", "https://routes.googleapis.com/directions/v2:computeRoutes", ROUTE_FIELDS, {
        origin: { location: { latLng: { latitude: HOTEL.location.lat, longitude: HOTEL.location.lng } } },
        destination: target.id
          ? { placeId: target.id }
          : { location: { latLng: { latitude: target.location.lat, longitude: target.location.lng } } },
        travelMode: MODES[mode],
        languageCode: routeOptions.language ?? "en-GB", // en-GB: 24-hour times, as Swiss timetables print them
        units: "METRIC",
        ...(mode === "transit" ? { departureTime: new Date(Date.now() + 60_000).toISOString() } : {}),
      });
      return toRoute(data, target, mode);
    });
  };

  const imageMemo = memo<Uint8Array>(30 * 60_000, 60);

  const staticMap: Maps["staticMap"] = (request) => {
    const query = staticMapQuery(request);
    return imageMemo(query.toString(), async () => {
      if (!key) throw new MapsError("Google Maps is not configured on this server (GOOGLE_MAPS_SERVER_KEY).");
      if (!budget.has("staticMaps")) throw new MapsError("The map's free monthly allowance is used up.");
      budget.spend("staticMaps");
      const url = `https://maps.googleapis.com/maps/api/staticmap?${query}&key=${encodeURIComponent(key)}`;
      const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!response.ok || !(response.headers.get("content-type") ?? "").startsWith("image/")) {
        log(`maps: staticmap ${response.status} ${(await response.text().catch(() => "")).slice(0, 160)}`);
        throw new MapsError(`Google Maps answered ${response.status} for the map image.`);
      }
      return new Uint8Array(await response.arrayBuffer());
    });
  };

  return { configured: key !== "", searchPlaces, directions, staticMap, usage: budget.usage };
};

const toRoute = (data: any, target: Route["destination"], mode: TravelMode): Route => {
  const route = data.routes?.[0];
  if (route === undefined) throw new MapsError(`Google found no ${mode} route to ${target.name || "that place"}.`);
  const raw: RouteStep[] = (route.legs ?? []).flatMap((leg: any) => (leg.steps ?? []).map(toStep));
  const steps = mode === "transit" ? compactTransit(raw) : raw.filter((step) => step.instruction !== "");
  const path = route.polyline?.encodedPolyline ? decodePolyline(route.polyline.encodedPolyline) : [];
  const end = path[path.length - 1] ?? target.location;
  // A Maps URL: free, no key, and it opens turn-by-turn navigation in the Google Maps app.
  const maps = new URL("https://www.google.com/maps/dir/");
  maps.search = new URLSearchParams({
    api: "1",
    origin: `${HOTEL.location.lat},${HOTEL.location.lng}`,
    destination: target.name ? target.name : `${end.lat},${end.lng}`,
    ...(target.id ? { destination_place_id: target.id } : {}),
    travelmode: { walk: "walking", transit: "transit", drive: "driving", bicycle: "bicycling" }[mode],
    dir_action: "navigate",
  }).toString();
  return {
    destination: { ...target, location: target.location.lat === 0 ? end : target.location },
    mode,
    duration: route.localizedValues?.duration?.text ?? `${Math.round(parseInt(route.duration ?? "0", 10) / 60)} min`,
    distance: route.localizedValues?.distance?.text ?? `${((route.distanceMeters ?? 0) / 1000).toFixed(1)} km`,
    ...(route.duration ? { seconds: parseInt(route.duration, 10) } : {}),
    steps,
    path,
    ...(route.polyline?.encodedPolyline ? { encodedPath: route.polyline.encodedPolyline } : {}),
    warnings: route.warnings ?? [],
    mapsUri: maps.toString(),
  };
};

/* ------------------------------------------------------------------- summaries for the model */

const distanceText = (meters: number): string =>
  meters < 1000 ? `${Math.round(meters / 10) * 10} m` : `${(meters / 1000).toFixed(1)} km`;

const todayHours = (hours: string[] | undefined): string | undefined => {
  if (!hours?.length) return undefined;
  // weekdayDescriptions start on Monday.
  const day = (new Date().getDay() + 6) % 7;
  return hours[day];
};

/** What the model reads from `search_places`: short, factual, no ids it might read aloud. */
export const placesForModel = (places: Place[]): string =>
  places.length === 0
    ? "No matching places found near the hotel."
    : places.map((place, i) => [
      `${i + 1}. ${place.name} (${place.category})`,
      `${distanceText(place.meters)} from the hotel, about ${Math.max(1, Math.round(place.meters / 75))} min on foot`,
      place.address,
      place.openNow === undefined ? undefined : place.openNow ? "open now" : "closed now",
      todayHours(place.hours) ? `today: ${todayHours(place.hours)}` : undefined,
      place.rating === undefined ? undefined : `rated ${place.rating} (${place.ratingCount ?? 0})`,
      place.phone ? `phone ${place.phone}` : undefined,
    ].filter(Boolean).join("; ")).join("\n");

/** What the model reads from `get_directions`. */
export const routeForModel = (route: Route): string =>
  [
    `${route.mode} from the hotel to ${route.destination.name}: ${route.duration}, ${route.distance}.`,
    ...route.steps.slice(0, 8).map((step, i) => `${i + 1}. ${step.instruction}${step.distance ? ` (${step.distance})` : ""}`),
    ...(route.steps.length > 8 ? [`…${route.steps.length - 8} more steps on the map.`] : []),
  ].join("\n");
