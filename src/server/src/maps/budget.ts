/**
 * Keeps the hosted Google Maps calls inside Google's free monthly caps (per SKU, since March 2025:
 * Essentials 10,000 (Routes, Static Maps), Pro 5,000, Enterprise 1,000; Text Search IDs-only is unlimited). Each SKU gets a
 * ceiling below its cap; past it the call is refused before it reaches Google. Counts persist in a JSON
 * file per calendar month (UTC; Google's month is Pacific, the margin covers the hours between).
 *
 * This is a per-process guard, not billing truth: set per-API quotas in the Cloud console as the hard stop.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { log } from "../log.ts";

export type Sku = "textSearchPro" | "textSearchEnterprise" | "computeRoutes" | "staticMaps";

/** Free cap minus a margin for other clients of the same key. */
export const CEILINGS: Readonly<Record<Sku, number>> = {
  textSearchPro: Number(process.env.MAPS_CAP_TEXT_SEARCH_PRO ?? 4000),
  textSearchEnterprise: Number(process.env.MAPS_CAP_TEXT_SEARCH_ENTERPRISE ?? 800),
  computeRoutes: Number(process.env.MAPS_CAP_COMPUTE_ROUTES ?? 8000),
  // Maps Static API: Essentials, 10,000 free a month.
  staticMaps: Number(process.env.MAPS_CAP_STATIC_MAPS ?? 8000),
};

type Usage = { month: string; counts: Partial<Record<Sku, number>> };

const thisMonth = (): string => new Date().toISOString().slice(0, 7);

export type Budget = {
  /** Whether one more call of `sku` stays under its ceiling. */
  has(sku: Sku): boolean;
  /** Count one call. Call only right before the request goes out. */
  spend(sku: Sku): void;
  usage(): { month: string; counts: Partial<Record<Sku, number>>; ceilings: Record<Sku, number> };
};

export const openBudget = (file: string): Budget => {
  const read = (): Usage => {
    try {
      const saved = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Usage : undefined;
      return saved?.month === thisMonth() ? saved : { month: thisMonth(), counts: {} };
    } catch {
      return { month: thisMonth(), counts: {} };
    }
  };
  let state = read();
  const current = (): Usage => (state.month === thisMonth() ? state : (state = { month: thisMonth(), counts: {} }));
  return {
    has: (sku) => (current().counts[sku] ?? 0) < CEILINGS[sku],
    spend: (sku) => {
      const usage = current();
      usage.counts[sku] = (usage.counts[sku] ?? 0) + 1;
      try {
        writeFileSync(file, JSON.stringify(usage));
      } catch (error) {
        log("maps budget: could not save usage:", error instanceof Error ? error.message : String(error));
      }
    },
    usage: () => ({ ...current(), ceilings: { ...CEILINGS } }),
  };
};

/** A small time-boxed memo, so the same question asked twice in a minute costs one call. */
export const memo = <T>(ttlMs: number, max = 200) => {
  const entries = new Map<string, { at: number; value: Promise<T> }>();
  return (key: string, load: () => Promise<T>): Promise<T> => {
    const hit = entries.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value;
    const value = load();
    entries.set(key, { at: Date.now(), value });
    value.catch(() => entries.delete(key));
    if (entries.size > max) entries.delete(entries.keys().next().value as string);
    return value;
  };
};
