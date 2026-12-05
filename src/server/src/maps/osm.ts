/**
 * The area tools on open data and open-source services, with no API key and no bill:
 *   - places: Nominatim (OpenStreetMap's geocoder) — categories inside a box around the hotel, named
 *     places anywhere, with OSM's own opening hours (./opening-hours.ts);
 *   - walking, cycling and driving routes: OSRM on the FOSSGIS servers (routing.openstreetmap.de);
 *   - trams, buses and trains: the Swiss public transport API (transport.opendata.ch, open timetable data).
 * Each base URL can point at a self-hosted instance (MAPS_NOMINATIM_URL, MAPS_OSRM_URL, MAPS_TRANSIT_URL).
 *
 * The public instances ask for light use, a real User-Agent and caching: requests are memoized, and
 * Nominatim calls are spaced one per 1.1 s as its usage policy requires. Only the guest's search text and
 * the hotel's coordinates are sent; never a name, booking or face.
 */
import { log } from "../log.ts";
import { memo } from "./budget.ts";
import {
  HOTEL, MapsError, decodePolyline, metersBetween,
  type Destination, type LatLng, type Maps, type Place, type Route, type RouteStep, type TravelMode,
} from "./google.ts";
import { isOpenAt, parseOpeningHours, weekdayDescriptions } from "./opening-hours.ts";

export const USER_AGENT = process.env.MAPS_USER_AGENT ?? "BellBot-demo/1.0 (hotel concierge prototype)";
const NOMINATIM = (process.env.MAPS_NOMINATIM_URL ?? "https://nominatim.openstreetmap.org").replace(/\/$/, "");
const OSRM = (process.env.MAPS_OSRM_URL ?? "https://routing.openstreetmap.de").replace(/\/$/, "");
const TRANSIT = (process.env.MAPS_TRANSIT_URL ?? "https://transport.opendata.ch/v1").replace(/\/$/, "");

const getJson = async (url: string): Promise<any> => {
  const response = await fetch(url, { headers: { "User-Agent": USER_AGENT, Accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
  if (!response.ok) {
    log(`maps: ${new URL(url).host} ${response.status}`);
    throw new MapsError(`The map service answered ${response.status}.`);
  }
  return response.json();
};

/** Nominatim's policy: at most one request a second. Calls queue behind each other. */
let nominatimTurn: Promise<unknown> = Promise.resolve();
const nominatim = (path: string, params: Record<string, string>): Promise<any> => {
  const run = nominatimTurn.then(async () => {
    try {
      return await getJson(`${NOMINATIM}${path}?${new URLSearchParams({ format: "jsonv2", ...params })}`);
    } finally {
      await new Promise((resolve) => setTimeout(resolve, 1100));
    }
  });
  nominatimTurn = run.catch(() => undefined);
  return run;
};

/* ----------------------------------------------------------------------------------- places */

/** Words a guest uses for a kind of place, as the English term Nominatim's special phrases know. */
const CATEGORIES: readonly [RegExp, string][] = [
  [/\b(pharmac(y|ies)|apotheke|chemists?|drugstores?)\b/i, "pharmacy"], [/\b(caf[eé]s?|coffee( shops?)?)\b/i, "cafe"],
  [/\b(bakery|bakeries|b[äa]ckerei)\b/i, "bakery"], [/\b(supermarkets?|grocer(y|ies))\b/i, "supermarket"],
  [/\b(restaurants?|food|dinner|lunch|somewhere to eat)\b/i, "restaurant"], [/\b(bars?|pubs?|drinks?)\b/i, "bar"],
  [/\b(atms?|cash( machine)?|bankomat)\b/i, "atm"], [/\bbanks?\b/i, "bank"], [/\b(hospitals?|emergency room)\b/i, "hospital"],
  [/\b(doctors?|clinics?)\b/i, "doctors"], [/\b(museums?|galler(y|ies))\b/i, "museum"], [/\bparks?\b/i, "park"],
  [/\b(petrol|fuel|gas station)\b/i, "fuel"], [/\b(toilets?|restrooms?)\b/i, "toilets"], [/\btram stops?\b/i, "tram stop"],
  [/\b(train|railway) stations?\b/i, "railway station"], [/\bkiosks?\b/i, "kiosk"], [/\b(hairdressers?|barbers?)\b/i, "hairdresser"],
];
/** Words that say nothing about which place: left over alone, the query is just a category. */
const FILLER = /\b(an?|the|some|any|open|now|nearby|near|nearest|closest|close|around|here|hotel|me|us|best|good|nice|cheap|find|one|today|tonight|right|in|to|by|of|for|is|there|walk|walking|distance|a few|minutes?)\b/gi;

/** A box about `radius` metres around the hotel, as Nominatim's viewbox (west,north,east,south). */
const viewbox = (radius: number): string => {
  const dLat = radius / 111_320, dLng = radius / (111_320 * Math.cos((HOTEL.location.lat * Math.PI) / 180));
  const { lat, lng } = HOTEL.location;
  return [lng - dLng, lat + dLat, lng + dLng, lat - dLat].map((n) => n.toFixed(5)).join(",");
};

const humanize = (type: string): string => {
  const text = type.replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};

const osmLink = (osmType: string, osmId: number | string): string => `https://www.openstreetmap.org/${osmType}/${osmId}`;

const toPlace = (raw: any): Place => {
  const location = { lat: Number(raw.lat), lng: Number(raw.lon) };
  const address = raw.address ?? {};
  const street = [address.road ?? address.pedestrian ?? address.footway, address.house_number].filter(Boolean).join(" ");
  const town = [address.postcode, address.city ?? address.town ?? address.village ?? address.suburb].filter(Boolean).join(" ");
  const tags = raw.extratags ?? {};
  const week = parseOpeningHours(tags.opening_hours);
  return {
    id: `osm:${String(raw.osm_type ?? "node").charAt(0).toUpperCase()}${raw.osm_id}`,
    name: raw.name || String(raw.display_name ?? "").split(",")[0] || humanize(raw.type ?? "place"),
    category: humanize(raw.type ?? raw.category ?? "place"),
    ...(tags.cuisine ? { cuisine: String(tags.cuisine).split(/[;,]/).map((c) => humanize(c.trim())).filter(Boolean).slice(0, 3).join(" · ") } : {}),
    address: [street, town].filter(Boolean).join(", "),
    location,
    meters: metersBetween(HOTEL.location, location),
    ...(week ? { openNow: isOpenAt(week), hours: weekdayDescriptions(week) } : {}),
    ...(tags.phone || tags["contact:phone"] ? { phone: tags.phone ?? tags["contact:phone"] } : {}),
    ...(tags.website || tags["contact:website"] ? { website: tags.website ?? tags["contact:website"] } : {}),
    mapsUri: osmLink(raw.osm_type ?? "node", raw.osm_id),
  };
};

/* ----------------------------------------------------------------------------------- routes */

const PROFILES: Record<Exclude<TravelMode, "transit">, { path: string; engine: string }> = {
  walk: { path: "routed-foot", engine: "fossgis_osrm_foot" },
  bicycle: { path: "routed-bike", engine: "fossgis_osrm_bike" },
  drive: { path: "routed-car", engine: "fossgis_osrm_car" },
};

const distanceText = (meters: number): string =>
  meters < 1000 ? `${Math.max(10, Math.round(meters / 10) * 10)} m` : `${(meters / 1000).toFixed(1)} km`;
const minutesText = (seconds: number): string => {
  const min = Math.max(1, Math.round(seconds / 60));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} hr ${min % 60} min`;
};
const COMPASS = ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"];

/** OSRM's maneuver as Google's enum, so the page draws the same arrows for either provider. */
const maneuverName = (type: string, modifier = ""): string => {
  if (type === "depart") return "DEPART";
  if (type === "roundabout" || type === "rotary" || type === "roundabout turn") return "ROUNDABOUT_RIGHT";
  if (type === "merge") return "MERGE";
  // Straight on, or a slight bend, where the street only changes its name or continues.
  if ((type === "new name" || type === "continue") && (!modifier || modifier === "straight" || modifier.startsWith("slight"))) return "STRAIGHT";
  const side = modifier.includes("left") ? "LEFT" : modifier.includes("right") ? "RIGHT" : "";
  if (modifier === "uturn") return "UTURN_LEFT";
  if (type === "fork" || type === "on ramp" || type === "off ramp") return side ? `FORK_${side}` : "STRAIGHT";
  if (!side) return "STRAIGHT";
  return modifier.startsWith("sharp") ? `TURN_SHARP_${side}` : modifier.startsWith("slight") ? `TURN_SLIGHT_${side}` : `TURN_${side}`;
};

/** A spoken instruction from OSRM's maneuver, in the words Google's steps use. */
const instructionFor = (step: any): string => {
  const { type, modifier, bearing_after: bearing, exit } = step.maneuver ?? {};
  const onto = step.name ? ` onto ${step.name}` : "";
  const turn = modifier === "uturn" ? "Make a U-turn" : modifier === "straight" ? "Continue straight"
    : modifier ? `Turn ${modifier}` : "Continue";
  switch (type) {
    case "depart": return `Head ${COMPASS[Math.round((bearing ?? 0) / 45) % 8]}${step.name ? ` on ${step.name}` : ""}`;
    case "new name": return /^(left|right|sharp)/.test(modifier ?? "") ? `${turn}${onto}` : `Continue${onto}`;
    case "continue": return `${!modifier || modifier === "straight" ? "Continue" : modifier.startsWith("slight") ? `Keep ${modifier.replace("slight ", "")}` : turn}${onto}`;
    case "fork": case "on ramp": case "off ramp": return `Keep ${modifier?.includes("left") ? "left" : modifier?.includes("right") ? "right" : "straight"}${onto}`;
    case "end of road": return `${turn} at the end of the road${onto}`;
    case "merge": return `Merge${onto}`;
    case "roundabout": case "rotary": return `At the roundabout, take the ${["first", "second", "third", "fourth", "fifth"][(exit ?? 1) - 1] ?? `${exit}th`} exit${onto}`;
    default: return `${turn}${onto}`;
  }
};

const directionsLink = (engine: string, to: LatLng): string =>
  `https://www.openstreetmap.org/directions?engine=${engine}&route=${HOTEL.location.lat.toFixed(5)},${HOTEL.location.lng.toFixed(5)};${to.lat.toFixed(5)},${to.lng.toFixed(5)}`;

const zurichTime = (iso: string | undefined): string | undefined =>
  iso ? new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Zurich", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso)) : undefined;

const VEHICLES: Record<string, string> = { T: "Tram", TRAM: "Tram", B: "Bus", BUS: "Bus", NFB: "Bus", NFO: "Bus", M: "Metro", BAT: "Boat", FUN: "Funicular" };
const vehicleOf = (category: string | undefined): string => VEHICLES[String(category ?? "").toUpperCase()] ?? "Train";
const stationPoint = (station: any): LatLng | undefined => {
  const c = station?.coordinate;
  return c && Number.isFinite(c.x) && Number.isFinite(c.y) ? { lat: c.x, lng: c.y } : undefined;
};
const shortStation = (name: string | undefined): string | undefined => name?.replace(/^Basel,\s*/, "");

/* ------------------------------------------------------------------------------------- maps */

export const createOsmMaps = (): Maps => {
  const placesMemo = memo<Place[]>(10 * 60_000);
  const routeMemo = memo<Route>(3 * 60_000);
  /** Places found recently, so a route to one needs no second lookup. */
  const known = new Map<string, Place>();
  const remember = (places: Place[]): Place[] => {
    for (const place of places) known.set(place.id, place);
    if (known.size > 500) known.delete(known.keys().next().value as string);
    return places;
  };

  /** A name: within about 15 km of the hotel first (the Basel area), then anywhere in the three countries. */
  const nameSearch = async (common: Record<string, string>, query: string): Promise<any[]> => {
    const near = await nominatim("/search", { ...common, q: query, viewbox: viewbox(15_000), bounded: "1", limit: "10" });
    return near.length ? near : nominatim("/search", { ...common, q: query, viewbox: viewbox(15_000), countrycodes: "ch,fr,de", limit: "10" });
  };

  const searchPlaces: Maps["searchPlaces"] = (query, options = {}) => {
    const match = CATEGORIES.find(([pattern]) => pattern.test(query));
    // "an open pharmacy" is the category; "Kunstmuseum Basel" or "vegan restaurant" is a search by name.
    const category = match && query.replace(match[0], " ").replace(FILLER, " ").replace(/[^\p{L}\p{N}]+/gu, "").length === 0 ? match[1] : undefined;
    const key = JSON.stringify([category ?? query.toLowerCase(), options.openNow === true, options.radius ?? 3500]);
    return placesMemo(key, async () => {
      const common = { limit: "40", extratags: "1", addressdetails: "1", "accept-language": options.language ?? "en" };
      // A kind of place: inside the box around the hotel. A name: biased to the box, found anywhere nearby.
      const raw: any[] = category
        ? await nominatim("/search", { ...common, amenity: category, viewbox: viewbox(options.radius ?? 3500), bounded: "1" })
        : await nameSearch(common, query);
      const places = raw.map(toPlace).filter((p) => (options.openNow ? p.openNow !== false : true));
      // Categories nearest first; a name keeps Nominatim's ranking, the best match first.
      const ordered = category ? places.sort((a, b) => a.meters - b.meters) : places;
      return remember(ordered.slice(0, Math.min(Math.max(options.max ?? 6, 1), 20)));
    });
  };

  const resolve = async (destination: Destination): Promise<Route["destination"]> => {
    if ("location" in destination) return { id: "", name: destination.name ?? "Destination", address: "", location: destination.location };
    if ("placeId" in destination) {
      const hit = known.get(destination.placeId);
      if (hit) return { id: hit.id, name: destination.name || hit.name, address: hit.address, location: hit.location };
      const m = /^osm:([NWR])(\d+)$/.exec(destination.placeId);
      if (m) {
        const [raw] = await nominatim("/lookup", { osm_ids: `${m[1]}${m[2]}`, addressdetails: "1", extratags: "1" });
        if (raw) {
          const place = remember([toPlace(raw)])[0]!;
          return { id: place.id, name: destination.name || place.name, address: place.address, location: place.location };
        }
      }
      if (destination.name) return resolve({ query: destination.name });
      throw new MapsError("That place is no longer on the map.");
    }
    const [first] = await searchPlaces(destination.query, { max: 1, radius: 8000 });
    if (!first) throw new MapsError(`No place found for “${destination.query}”.`);
    return { id: first.id, name: first.name, address: first.address, location: first.location };
  };

  const streetRoute = async (target: Route["destination"], mode: Exclude<TravelMode, "transit">): Promise<Route> => {
    const profile = PROFILES[mode];
    const coords = `${HOTEL.location.lng},${HOTEL.location.lat};${target.location.lng},${target.location.lat}`;
    const data = await getJson(`${OSRM}/${profile.path}/route/v1/driving/${coords}?steps=true&overview=full&geometries=polyline`);
    const route = data.routes?.[0];
    if (data.code !== "Ok" || !route) throw new MapsError(`No ${mode === "walk" ? "walking" : mode === "bicycle" ? "cycling" : "driving"} route to ${target.name}.`);
    const steps: RouteStep[] = (route.legs ?? []).flatMap((leg: any) => (leg.steps ?? [])
      .filter((s: any) => s.maneuver?.type !== "arrive" && s.distance > 0)
      .map((s: any): RouteStep => ({
        instruction: instructionFor(s),
        distance: distanceText(s.distance),
        duration: minutesText(s.duration),
        mode,
        maneuver: maneuverName(s.maneuver?.type, s.maneuver?.modifier),
        seconds: Math.round(s.duration),
        meters: Math.round(s.distance),
      })));
    return {
      destination: target, mode,
      duration: minutesText(route.duration), distance: distanceText(route.distance), seconds: Math.round(route.duration),
      steps, path: decodePolyline(route.geometry ?? ""), encodedPath: route.geometry,
      warnings: [], mapsUri: directionsLink(profile.engine, target.location), mapsName: "OpenStreetMap",
    };
  };

  const transitRoute = async (target: Route["destination"]): Promise<Route> => {
    const at = (p: LatLng) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`;
    const data = await getJson(`${TRANSIT}/connections?${new URLSearchParams({ from: at(HOTEL.location), to: at(target.location), limit: "1" })}`);
    const connection = data.connections?.[0];
    if (!connection) throw new MapsError(`No tram, bus or train connection to ${target.name} right now.`);
    const path: LatLng[] = [HOTEL.location];
    let meters = 0;
    const add = (point: LatLng | undefined) => {
      if (!point) return;
      meters += metersBetween(path[path.length - 1]!, point);
      path.push(point);
    };
    const steps: RouteStep[] = (connection.sections ?? []).map((section: any): RouteStep => {
      const from = section.departure?.station, to = section.arrival?.station;
      if (section.journey) {
        const j = section.journey;
        for (const stop of j.passList ?? []) add(stationPoint(stop.station));
        const seconds = Math.max(0, (section.arrival?.arrivalTimestamp ?? 0) - (section.departure?.departureTimestamp ?? 0));
        const vehicle = vehicleOf(j.category);
        const line = j.number || j.category || "";
        const stops = Math.max(0, (j.passList?.length ?? 1) - 1);
        const departs = zurichTime(section.departure?.departure), arrives = zurichTime(section.arrival?.arrival);
        return {
          instruction: `Take ${vehicle} ${line}${j.to ? ` towards ${shortStation(j.to)}` : ""}${from?.name ? ` from ${shortStation(from.name)}` : ""}` +
            `${departs ? ` at ${departs}` : ""}${to?.name ? `, get off at ${shortStation(to.name)}` : ""}${stops ? ` (${stops} stop${stops === 1 ? "" : "s"})` : ""}`,
          duration: minutesText(seconds), mode: "transit", seconds,
          transit: {
            line, vehicle,
            ...(j.to ? { headsign: shortStation(j.to) } : {}),
            ...(from?.name ? { from: shortStation(from.name) } : {}),
            ...(to?.name ? { to: shortStation(to.name) } : {}),
            ...(departs ? { departs } : {}), ...(arrives ? { arrives } : {}),
            ...(stops ? { stops } : {}),
          },
        };
      }
      const before = meters;
      add(stationPoint(to) ?? (section === connection.sections.at(-1) ? target.location : undefined));
      const walkMeters = meters - before;
      const seconds = Number(section.walk?.duration ?? 0) ||
        Math.max(0, (section.arrival?.arrivalTimestamp ?? 0) - (section.departure?.departureTimestamp ?? 0));
      return {
        instruction: `Walk to ${shortStation(to?.name) ?? target.name}`,
        ...(walkMeters ? { distance: distanceText(walkMeters), meters: walkMeters } : {}),
        ...(seconds ? { duration: minutesText(seconds), seconds } : {}),
        mode: "walk",
      };
    });
    add(target.location);
    const [, d = "0", h = "0", m = "0"] = /(\d+)d(\d+):(\d+)/.exec(connection.duration ?? "") ?? [];
    const seconds = (Number(d) * 24 * 60 + Number(h) * 60 + Number(m)) * 60;
    const rides = steps.filter((s) => s.transit);
    const timetable = new URL("https://search.ch/fahrplan/");
    timetable.search = new URLSearchParams({ from: rides[0]?.transit?.from ?? HOTEL.address, to: target.name }).toString();
    return {
      destination: target, mode: "transit",
      duration: minutesText(seconds), distance: distanceText(meters), seconds,
      steps: steps.filter((s) => s.mode !== "walk" || (s.seconds ?? 0) > 0), path,
      warnings: rides.length === 0 ? ["No tram or bus is faster than walking here."] : [],
      mapsUri: timetable.toString(), mapsName: "the Swiss timetable",
    };
  };

  const directions: Maps["directions"] = async (destination, options = {}) => {
    const mode = options.mode ?? "walk";
    const target = await resolve(destination);
    const key = JSON.stringify([target.id || target.location, mode]);
    return routeMemo(key, () => (mode === "transit" ? transitRoute(target) : streetRoute(target, mode)));
  };

  return {
    configured: true,
    source: "OpenStreetMap",
    attribution: "© OpenStreetMap contributors",
    searchPlaces,
    directions,
    usage: () => ({ provider: "openstreetmap", nominatim: NOMINATIM, osrm: OSRM, transit: TRANSIT }),
  };
};
