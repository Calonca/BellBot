/**
 * Map tiles for the page's map, fetched here so the iPad's page (loaded from file:, CSP connect-src
 * 'self') needs no tile host of its own. OpenStreetMap's standard tiles by default; MAPS_TILE_URL points
 * at another raster source or a self-hosted tile server ({z}/{x}/{y}).
 *
 * The OSM tile policy asks for a real User-Agent, caching and light use: tiles are kept for a day,
 * at most 24 per request, two downloads at a time.
 */
import { log } from "../log.ts";
import { memo } from "./budget.ts";
import { MapsError } from "./google.ts";
import { USER_AGENT } from "./osm.ts";

const TILE_URL = process.env.MAPS_TILE_URL ?? "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
export const TILE_ATTRIBUTION = process.env.MAPS_TILE_ATTRIBUTION ?? "© OpenStreetMap contributors";

const tileMemo = memo<string>(24 * 60 * 60_000, 600);

const fetchTile = (z: number, x: number, y: number): Promise<string> =>
  tileMemo(`${z}/${x}/${y}`, async () => {
    const url = TILE_URL.replace("{z}", String(z)).replace("{x}", String(x)).replace("{y}", String(y));
    const response = await fetch(url, { headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(8000) });
    const type = response.headers.get("content-type") ?? "";
    if (!response.ok || !type.startsWith("image/")) {
      log(`maps: tile ${z}/${x}/${y} ${response.status}`);
      throw new MapsError(`The map tiles answered ${response.status}.`);
    }
    return `data:${type.split(";")[0]};base64,${Buffer.from(await response.arrayBuffer()).toString("base64")}`;
  });

export type TileRequest = { z: number; tiles: [number, number][] };

/** The tiles asked for, as data URLs; a tile that fails is left out (the page draws its plain ground there). */
export const loadTiles = async (request: TileRequest): Promise<{ x: number; y: number; image: string }[]> => {
  const z = Math.round(request.z);
  if (!(z >= 2 && z <= 18)) throw new MapsError("Unsupported zoom.");
  const max = 2 ** z;
  const wanted = request.tiles
    .filter(([x, y]) => Number.isInteger(x) && Number.isInteger(y) && y >= 0 && y < max)
    .map(([x, y]) => [((x % max) + max) % max, y] as const)
    .slice(0, 24);
  const out: { x: number; y: number; image: string }[] = [];
  // Two at a time, as the tile policy asks.
  for (let i = 0; i < wanted.length; i += 2) {
    const pair = await Promise.allSettled(wanted.slice(i, i + 2).map(([x, y]) => fetchTile(z, x, y).then((image) => ({ x, y, image }))));
    for (const result of pair) if (result.status === "fulfilled") out.push(result.value);
  }
  return out;
};
