// Claude model pricing + cost estimation for captured /v1/messages pairs.
//
// Like summarize.ts, every exported function is inlined into the web UI via
// Function.prototype.toString() — keep them self-contained (no imports, no
// module state; cross-calls only to other inlined functions by name).
//
// Prices are USD per million tokens, embedded so snapshots work offline.
// Source: platform.claude.com/docs/en/about-claude/pricing, read 2026-12-28;
// every row of it is pinned in tests/pricing.test.ts. At run time the live
// lists win (src/pricing-catalog.ts): Anthropic's own, then models.dev.
// Cache rates follow Anthropic's multipliers: read = 0.1x input — 0.025x on
// Claude Fable 5.1 / Mythos 5.1 / Fable 5.2 / Mythos 5.2, 0.05x on Opus 5.5
// and Sonnet 5.5 — write = 1.25x (5m TTL) or 2x (1h TTL).
// Long context is standard-rate on Claude 4.6+ (a 900k request bills like a
// 9k one), with ONE exception: Haiku 5.5 prompts over 100K tokens (input +
// cache read + cache write) bill at $0.50/$2.50, every cache rate scaling
// with input. models.dev carries no tier field, so pairRates applies it from
// its own table, catalog or not. Two modifiers are read off the wire too:
// fast mode — the response's usage.speed says "fast" — doubles every rate on
// Opus 5.5 / Opus 5 / Opus 4.8; US-only inference (request inference_geo: "us") is 1.1x
// on every token class. Every figure shown in the UI is an estimate, not a
// bill.

/**
 * Per-MTok pricing for a model id, or null when unrecognized. Consults the
 * models.dev catalog first (src/pricing-catalog.ts — passed as `catalog`, or
 * ambient as globalThis.__PRICING__, which the web page sets from
 * META.pricing), then falls back to the embedded Claude table so snapshots
 * and offline runs still price Claude traffic. Catalog lookup normalizes:
 * exact id, then without the date suffix, then progressively without
 * trailing "-segment"s (gpt-5.6-sol -> gpt-5.6). Catalog cache rates default
 * to Anthropic's universal multipliers when the entry has no explicit ones;
 * an entry's cache_write is the 5m rate (1h = input x2, ccusage convention);
 * a missing cache rate means the provider doesn't bill that operation (0).
 * Handles date suffixes (-20251001), bedrock prefixes (anthropic.), vertex
 * @-versions, and Claude Code's [1m] context marker. Unknown versions of a
 * known family fall back to the family's current price.
 */
export function modelPricing(model: unknown, catalog?: any): any {
  let m = String(model || "").toLowerCase();
  if (!m) return null;
  const cat = catalog || (typeof globalThis !== "undefined" && (globalThis as any).__PRICING__) || null;
  if (cat) {
    const id = m.replace(/\[.*\]$/, "");
    const tries = [id, id.replace(/[-@]\d{8}$/, "")];
    for (let i = 0; i < 2; i++) {
      const base = tries[tries.length - 1].replace(/-[a-z0-9.]+$/, "");
      if (!base || base === tries[tries.length - 1]) break;
      tries.push(base);
    }
    for (const t of tries) {
      const e = cat[t];
      if (e && typeof e.input === "number" && typeof e.output === "number") {
        const w = typeof e.cacheWrite === "number" ? e.cacheWrite : 0;
        const rates: any = {
          input: e.input,
          output: e.output,
          cacheRead: typeof e.cacheRead === "number" ? e.cacheRead : 0,
          cacheWrite5m: w,
          cacheWrite1h: typeof e.cacheWrite1h === "number" ? e.cacheWrite1h : w > 0 ? e.input * 2 : 0,
          source: e.official ? "Anthropic" : "models.dev",
        };
        // What only the provider's own list states (pricing-catalog.ts).
        if (typeof e.webSearch === "number") rates.webSearch = e.webSearch;
        if (e.fast) rates.fast = e.fast;
        if (e.long) rates.long = e.long;
        return rates;
      }
    }
  }
  m = m
    .replace(/^anthropic\./, "")
    .replace(/\[.*\]$/, "")
    .replace(/@\d{8}$/, "")
    .replace(/-\d{8}$/, "")
    .replace(/^claude-/, "")
    .replace(/^(\d(?:-\d)?)-(opus|sonnet|haiku)/, "$2-$1"); // claude-3-opus -> opus-3
  let io: number[] | null = null;
  // Cache reads are 0.1x input everywhere except Fable 5.1 / Mythos 5.1
  // (0.025x — $0.25 on $10 input; Fable 5 / Mythos 5 stay at $1), Fable 5.2
  // / Mythos 5.2 (0.025x — $0.20 on $8), Opus 5.5 / 5.6 (0.05x — $0.20 on $4)
  // and Sonnet 5.5 / 5.6 (0.05x — $0.10 on $2).
  let readX = 0.1;
  if (/(fable|mythos)-5-2(?!\d)/.test(m)) { io = [8, 40]; readX = 0.025; } // 5.2: cheaper than 5.1, not a family-wide cut
  else if (/fable|mythos/.test(m)) {
    io = [10, 50];
    if (/(fable|mythos)-5-1(?!\d)/.test(m)) readX = 0.025;
  }
  else if (/^opus-(3|4|4-0|4-1)$/.test(m)) io = [15, 75]; // opus 3 / 4.0 / 4.1
  else if (/^opus-5-[56](?!\d)/.test(m)) { io = [4, 20]; readX = 0.05; } // opus 5.5, 5.6: cheaper than 5, not a family-wide cut
  else if (/opus/.test(m)) io = [5, 25]; // opus 4.5 through 5
  else if (/^sonnet-5-[56](?!\d)/.test(m)) { io = [2, 10]; readX = 0.05; } // sonnet 5.5, 5.6: same sticker as 5, half the cache read
  else if (/^sonnet-5(?!\d)/.test(m)) io = [2, 10]; // sonnet 5: the launch price is the standard price
  else if (/sonnet/.test(m)) io = [3, 15];
  else if (/^haiku-5-5(?!\d)/.test(m)) io = [0.1, 0.5]; // haiku 5.5; its >100K tier lives in pairRates
  else if (/haiku-3-5/.test(m)) io = [0.8, 4];
  else if (/haiku-3/.test(m)) io = [0.25, 1.25];
  else if (/haiku/.test(m)) io = [1, 5];
  if (!io) return null;
  return {
    input: io[0],
    output: io[1],
    cacheRead: io[0] * readX,
    cacheWrite5m: io[0] * 1.25,
    cacheWrite1h: io[0] * 2,
    source: "built in",
  };
}

/**
 * The rates ONE pair is billed at: modelPricing for its model, then the
 * modifiers the wire states for that request — read here, in one place,
 * so pairCost and the cost-bump arithmetic price the same request the
 * same way:
 *   - fast mode: the response's `usage.speed` is "fast" (Opus 5.5 / Opus 5 /
 *     Opus 4.8 research preview; a request that asked and was downgraded reports
 *     "standard" and is not a modifier) — 2x the base rates ($8/$40 on
 *     Opus 5.5, $10/$50 on Opus 5 / 4.8),
 *     and the cache multipliers stack on top, so every rate doubles;
 *   - US-only inference: the request's `inference_geo` is "us" — 1.1x on
 *     every token class (Claude 4.6+; earlier models reject the parameter,
 *     so a captured pair carrying it is a 4.6+ pair);
 *   - Haiku 5.5's long-prompt tier: a prompt over 100K tokens (input + cache
 *     read + cache write) replaces the base rates with $0.50/$2.50, cache
 *     read $0.05, write $0.625 (5m) / $1 (1h). This is the table's own entry,
 *     applied whether or not the catalog priced the model: models.dev has
 *     no tier field, so a catalog rate would under-price these calls 5x.
 *   - OpenAI's long rates: over 272K input tokens, cached ones included, the
 *     whole request costs 2x on input and 1.5x on output (gpt-5.4 and later,
 *     not mini or nano). Same reason: the catalog has no field for it.
 * `mods` names the modifiers applied, for the cost tooltip. Null when the
 * model has no price.
 */
export function pairRates(m: any): any {
  const list = modelPricing(m && m.model);
  if (!list) return null;
  let p = list;
  let f = 1;
  const mods: string[] = [];
  const prompt = (m.input || 0) + (m.cacheRead || 0) + (m.cacheWrite || 0);
  const name = String(m.model).toLowerCase();
  const long = list.long || (/haiku-5-5(?!\d)/.test(name) ? { above: 100000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite5m: 0.625, cacheWrite1h: 1 } : null);
  if (long && prompt > long.above) {
    p = long;
    mods.push("prompt over " + long.above / 1000 + "K");
  }
  if (/^gpt-(5\.[4-9]|[6-9])(?!.*(mini|nano))/.test(name) && prompt > 272000) {
    p = { input: p.input * 2, output: p.output * 1.5, cacheRead: p.cacheRead * 2, cacheWrite5m: p.cacheWrite5m * 2, cacheWrite1h: p.cacheWrite1h * 2 };
    mods.push("prompt over 272K");
  }
  if (m && m.fast) {
    if (list.fast && p === list) p = list.fast; else f *= 2;
    mods.push("fast mode");
  }
  if (m && m.geoUs) { f *= 1.1; mods.push("us inference"); }
  const out: any = {
    input: p.input * f,
    output: p.output * f,
    cacheRead: p.cacheRead * f,
    cacheWrite5m: p.cacheWrite5m * f,
    cacheWrite1h: p.cacheWrite1h * f,
    // Per search, whatever the tokens cost.
    webSearch: typeof list.webSearch === "number" ? list.webSearch : /claude/.test(name) ? 0.01 : 0,
    source: list.source,
  };
  if (mods.length) out.mods = mods;
  return out;
}

/**
 * Context-window size (tokens) for a model id, or 0 when unknown. Same
 * resolution ladder as modelPricing over the models.dev catalog (which now
 * carries limit.context — src/pricing-catalog.ts); the embedded fallback
 * covers Claude models at their standard 200k so offline pages still anchor.
 * The caller applies the 1m-context beta override (a wire header fact, not
 * a model fact). 0 = don't pretend — occupancy renders without a % then.
 */
export function modelWindow(model: unknown, catalog?: any): number {
  let m = String(model || "").toLowerCase();
  if (!m) return 0;
  const cat = catalog || (typeof globalThis !== "undefined" && (globalThis as any).__PRICING__) || null;
  if (cat) {
    const id = m.replace(/\[.*\]$/, "");
    const tries = [id, id.replace(/[-@]\d{8}$/, "")];
    for (let i = 0; i < 2; i++) {
      const base = tries[tries.length - 1].replace(/-[a-z0-9.]+$/, "");
      if (!base || base === tries[tries.length - 1]) break;
      tries.push(base);
    }
    for (const t of tries) {
      const e = cat[t];
      if (e && typeof e.context === "number" && e.context > 0) return e.context;
    }
  }
  // Embedded fallback, the docs' rule (2026-09): Claude 4.6 and later ship
  // the full 1M window at standard rates — Opus 4.6/4.7/4.8/5/5.5, Sonnet
  // 4.6/5/5.5, Fable, Mythos and Haiku 5.5. Earlier tiers are 200k (Opus 4.5
  // and before, Sonnet 4.5 and before, Haiku 4.5 and before); the caller's context-1m header
  // override covers Sonnet 4.5's beta. An unversioned family name is not
  // guessed at — 0 renders no %, never a wrong one.
  m = m
    .replace(/^anthropic\./, "")
    .replace(/\[.*\]$/, "")
    .replace(/@\d{8}$/, "")
    .replace(/-\d{8}$/, "")
    .replace(/^claude-/, "")
    .replace(/^(\d(?:-\d)?)-(opus|sonnet|haiku)/, "$2-$1");
  if (/^(fable|mythos)/.test(m)) return 1000000;
  const v = m.match(/^(opus|sonnet|haiku)-(\d+)(?:-(\d+))?/);
  if (!v) return 0;
  const major = +v[2];
  const minor = v[3] != null ? +v[3] : 0;
  if (v[1] === "haiku") return major > 5 || (major === 5 && minor >= 5) ? 1000000 : 200000; // haiku 5.5 ships 1M
  return major >= 5 || (major === 4 && minor >= 6) ? 1000000 : 200000;
}

/**
 * Estimated USD cost of one /v1/messages pair, from its extractMessageInfo
 * result. Returns {total, input, output, cacheRead, cacheWrite, source}, plus
 * `web` when the reply searched ($10 per 1,000 searches), or null when
 * the model is unknown. Cache writes without a 5m/1h breakdown (older traces)
 * are billed at the 5m rate — the cheaper assumption, same as ccusage.
 */
export function pairCost(m: any): any {
  if (!m) return null;
  const p = pairRates(m);
  if (!p) return null;
  const w5 = m.cacheWrite5m || 0;
  const w1 = m.cacheWrite1h || 0;
  const rest = Math.max(0, (m.cacheWrite || 0) - w5 - w1);
  const M = 1e6;
  const input = ((m.input || 0) * p.input) / M;
  const output = ((m.output || 0) * p.output) / M;
  const cacheRead = ((m.cacheRead || 0) * p.cacheRead) / M;
  const cacheWrite = ((w5 + rest) * p.cacheWrite5m + w1 * p.cacheWrite1h) / M;
  const web = (m.webSearches || 0) * (p.webSearch || 0);
  const out: any = { total: input + output + cacheRead + cacheWrite + web, input, output, cacheRead, cacheWrite, source: p.source };
  if (web) out.web = web;
  if (p.mods && p.mods.length) out.mods = p.mods;
  return out;
}

/** "$0.0123" — cost label with precision scaled to magnitude. */
export function fmtCost(n: unknown): string {
  if (typeof n !== "number" || !isFinite(n) || n <= 0) return "$0";
  if (n < 0.0001) return "<$0.0001";
  if (n >= 100) return "$" + n.toFixed(0);
  if (n >= 1) return "$" + n.toFixed(2);
  const s = n >= 0.01 ? n.toFixed(3) : n.toFixed(4);
  // Trim trailing zeros but keep the conventional two decimals ($0.500 -> $0.50)
  return "$" + (s.endsWith("0") ? s.replace(/0+$/, "").padEnd(4, "0") : s);
}

/** The tip behind a cost: what it is made of, biggest first, and whose
 * prices it was worked out from. */
export function costTitle(c: any): string {
  if (!c) return "";
  const parts: any[] = [["output", c.output], ["cache read", c.cacheRead], ["cache write", c.cacheWrite], ["uncached", c.input], ["web search", c.web]];
  return "Cost\t\u2248" + fmtCost(c.total) + "\n" +
    parts.filter((x) => x[1] > 0).sort((a, b) => b[1] - a[1]).map((x) => x[0] + ": " + fmtCost(x[1])).join("\n") +
    (c.mods && c.mods.length ? "\nrate: " + c.mods.join(", ") : "") +
    (c.source ? "\nprices: " + c.source : "");
}
