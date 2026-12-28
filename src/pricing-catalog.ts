import { readFileSync, writeFileSync, mkdirSync } from "fs";
import { join } from "path";

// Live model pricing. Two sources, the better one wins per model:
//   1. Anthropic's own list. Claude Code fetches it at every start
//      (/api/claude_cli/bootstrap, additional_model_costs) and the capture
//      sees it: exact, current, with the fast-mode, long-prompt and
//      web-search prices nobody else carries, and no request of ours.
//   2. models.dev, for every other provider and for Claude models the list
//      leaves out (user decision 2026-07-14; ccusage uses the same data). Same boring pattern as the update checker (version.ts): startup
// reads a small cache file synchronously, a background task refreshes it at
// most once per TTL, network failure keeps the previous cache. The filtered
// catalog is injected into the page as META.pricing; modelPricing consults
// it first and falls back to the embedded Claude table (pricing.ts), so
// everything still renders offline — just without costs for foreign models.

const MODELS_DEV_URL = "https://models.dev/api.json";
/**
 * Providers whose models cctrace can actually meet on the wire. Order is
 * trust order (first repeat of an id wins in filterCatalog): "opencode"
 * (the OpenCode Zen gateway, #89) goes LAST — zen resells claude/gpt/grok
 * models under their original ids, so the originating provider's rates win
 * and only zen-exclusive ids (deepseek-v4-flash-free, big-pickle, ...) are
 * added at zen's own prices.
 */
export const PRICING_PROVIDERS = ["anthropic", "openai", "xai", "moonshotai", "opencode"];

/**
 * Coding-plan wire ids -> the models.dev id carrying real per-token rates.
 * Kimi's coding plan sends bare ids (`k3`, `kimi-for-coding`) that models.dev
 * lists only under its `kimi-for-coding` provider — priced $0 (subscription).
 * The cost chip is an ESTIMATE, not a bill (it already prices Claude Max
 * OAuth traffic at API rates), so subscription traffic estimates at the
 * pay-per-token rate of the same model under `moonshotai`.
 */
export const CATALOG_ALIASES: Record<string, string> = {
  k3: "kimi-k3",
  "kimi-for-coding": "kimi-k2.7-code",
  "kimi-for-coding-highspeed": "kimi-k2.7-code-highspeed",
};

export const PRICING_TTL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10000; // the full api.json is ~3MB

/** USD per MTok. cacheWrite is the provider's 5m-equivalent write rate.
 * context is the model's context-window size in tokens (models.dev
 * limit.context) — the anchor for the Context view's occupancy figures. */
export interface CatalogEntry {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  context?: number;
  /** Below: only Anthropic's own list has these. */
  cacheWrite1h?: number;
  /** USD per request, not per MTok. */
  webSearch?: number;
  fast?: Rates;
  /** Replaces every rate once the prompt is over `above` tokens. */
  long?: Rates & { above: number };
  official?: true;
}
export interface Rates { input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number }

export interface PricingCache {
  /** When models.dev last answered; the epoch when it never has. */
  checkedAt: string;
  catalog: Record<string, CatalogEntry>;
  official?: { at: string; catalog: Record<string, CatalogEntry> };
}

function cacheFile(dataDir: string): string {
  return join(dataDir, "pricing.json");
}

export function readPricingCache(dataDir: string): PricingCache | null {
  try {
    const c = JSON.parse(readFileSync(cacheFile(dataDir), "utf8"));
    return c && typeof c.checkedAt === "string" && c.catalog && typeof c.catalog === "object" ? c : null;
  } catch {
    return null;
  }
}

/**
 * Anthropic's price list out of a captured pair, or null. Only from the
 * first-party host, and only entries whose five rates are all plain numbers:
 * a half-read price is worse than an older whole one.
 */
export function officialPrices(pair: any): Record<string, CatalogEntry> | null {
  const url = String(pair?.request?.url || "");
  if (!/^https:\/\/api\.anthropic\.com\/api\/claude_cli\/bootstrap(\?|$)/.test(url) || pair.response?.status !== 200) return null;
  const list = pair.response.body?.additional_model_costs;
  if (!list || typeof list !== "object") return null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  const rates = (c: any): Rates | null => {
    const [input, output, cacheRead, cacheWrite5m, cacheWrite1h] =
      [c?.input_tokens, c?.output_tokens, c?.prompt_cache_read_tokens, c?.prompt_cache_write_tokens, c?.prompt_cache_write_1h_tokens].map(num);
    return input == null || output == null || cacheRead == null || cacheWrite5m == null || cacheWrite1h == null
      ? null : { input, output, cacheRead, cacheWrite5m, cacheWrite1h };
  };
  const out: Record<string, CatalogEntry> = {};
  for (const [id, c] of Object.entries<any>(list)) {
    const r = rates(c);
    if (!r || !/^claude-[a-z0-9.-]+$/.test(id)) continue;
    const { cacheWrite5m, ...rest } = r;
    const e: CatalogEntry = { ...rest, cacheWrite: cacheWrite5m, official: true };
    if (num(c.web_search_requests) != null) e.webSearch = c.web_search_requests;
    const fast = rates(c.fast), long = rates(c.long_prompt), above = num(c.long_prompt?.above_prompt_tokens);
    if (fast) e.fast = fast;
    if (long && above) e.long = { ...long, above };
    out[id] = e;
  }
  return Object.keys(out).length ? out : null;
}

/** Keep Anthropic's list beside the models.dev one. */
export function saveOfficialPrices(dataDir: string, catalog: Record<string, CatalogEntry>, now = new Date()): void {
  const cache = readPricingCache(dataDir) ?? { checkedAt: new Date(0).toISOString(), catalog: {} };
  writePricingCache(dataDir, { ...cache, official: { at: now.toISOString(), catalog } });
}

export function writePricingCache(dataDir: string, cache: PricingCache): void {
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(cacheFile(dataDir), JSON.stringify(cache) + "\n");
  } catch {
    // a failed cache write only costs an extra fetch next run
  }
}

/**
 * models.dev api.json -> flat { modelId: CatalogEntry } for the providers we
 * care about. Ids don't collide across anthropic/openai/xai; when a later
 * provider repeats an id the first one wins (provider order is trust order).
 */
export function filterCatalog(api: any): Record<string, CatalogEntry> {
  const out: Record<string, CatalogEntry> = {};
  for (const provider of PRICING_PROVIDERS) {
    const models = api && api[provider] && api[provider].models;
    if (!models || typeof models !== "object") continue;
    for (const [id, m] of Object.entries<any>(models)) {
      const c = m && m.cost;
      if (!c || typeof c.input !== "number" || typeof c.output !== "number") continue;
      if (out[id]) continue;
      const entry: CatalogEntry = { input: c.input, output: c.output };
      if (typeof c.cache_read === "number") entry.cacheRead = c.cache_read;
      if (typeof c.cache_write === "number") entry.cacheWrite = c.cache_write;
      const lim = m && m.limit;
      if (lim && typeof lim.context === "number" && lim.context > 0) entry.context = lim.context;
      out[id] = entry;
    }
  }
  for (const [alias, target] of Object.entries(CATALOG_ALIASES)) {
    if (!out[alias] && out[target]) out[alias] = out[target];
  }
  return out;
}

/**
 * Refresh the pricing cache from models.dev if stale. Never throws; network
 * failure keeps the previous cache. `fetcher` is injectable for tests.
 */
export async function refreshPricingCache(
  dataDir: string,
  now: Date = new Date(),
  fetcher: typeof fetch = fetch,
): Promise<PricingCache | null> {
  const existing = readPricingCache(dataDir);
  if (existing && now.getTime() - Date.parse(existing.checkedAt) < PRICING_TTL_MS) {
    return existing;
  }
  try {
    const resp = await fetcher(MODELS_DEV_URL, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { accept: "application/json" },
    });
    if (!resp.ok) return existing;
    const catalog = filterCatalog(await resp.json());
    if (!Object.keys(catalog).length) return existing; // schema drift — keep what we have
    // Read again: a run may have saved Anthropic's list while this was on its way.
    const official = readPricingCache(dataDir)?.official;
    const next: PricingCache = { checkedAt: now.toISOString(), catalog, ...(official ? { official } : {}) };
    writePricingCache(dataDir, next);
    return next;
  } catch {
    return existing;
  }
}

/** Both lists as one, or undefined when neither was ever read. models.dev
 * still says how big a window is: Anthropic's list has prices only. */
export function pricingCatalog(dataDir: string): Record<string, CatalogEntry> | undefined {
  const c = readPricingCache(dataDir);
  if (!c) return undefined;
  const out = { ...c.catalog };
  for (const [id, e] of Object.entries(c.official?.catalog ?? {})) {
    const context = out[id]?.context ?? out[id.replace(/-\d{8}$/, "")]?.context;
    out[id] = { ...e, ...(context ? { context } : {}) };
  }
  return out;
}

/** When each list was read, for the page to say how old its prices are. */
export function pricingAges(dataDir: string): { official?: string; catalog?: string } | undefined {
  const c = readPricingCache(dataDir);
  if (!c) return undefined;
  return { ...(c.official ? { official: c.official.at } : {}), ...(Date.parse(c.checkedAt) > 0 ? { catalog: c.checkedAt } : {}) };
}
