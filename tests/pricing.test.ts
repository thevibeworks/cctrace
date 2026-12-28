import { describe, test, expect } from "bun:test";
import { modelPricing, modelWindow, pairRates, pairCost, fmtCost, costTitle } from "../src/pricing";

describe("modelPricing", () => {
  test("current models resolve to their per-MTok sticker price", () => {
    expect(modelPricing("claude-fable-5")).toMatchObject({ input: 10, output: 50 });
    expect(modelPricing("claude-fable-5-1")).toMatchObject({ input: 10, output: 50 });
    expect(modelPricing("claude-opus-4-8")).toMatchObject({ input: 5, output: 25 });
    // Sonnet 5's $2/$10 launch price became the standard price (the
    // 2026-09-01 increase to $3/$15 was cancelled)
    expect(modelPricing("claude-sonnet-5")).toMatchObject({ input: 2, output: 10 });
    expect(modelPricing("claude-sonnet-4-6")).toMatchObject({ input: 3, output: 15 });
    expect(modelPricing("claude-haiku-4-5-20251001")).toMatchObject({ input: 1, output: 5 });
  });

  test("Fable 5.1 / Mythos 5.1 read the cache at 0.025x; Fable 5 / Mythos 5 keep 0.1x", () => {
    expect(modelPricing("claude-fable-5-1").cacheRead).toBeCloseTo(0.25);
    expect(modelPricing("claude-mythos-5-1").cacheRead).toBeCloseTo(0.25);
    expect(modelPricing("claude-fable-5-1-20260901").cacheRead).toBeCloseTo(0.25);
    expect(modelPricing("claude-fable-5").cacheRead).toBeCloseTo(1);
    expect(modelPricing("claude-mythos-5").cacheRead).toBeCloseTo(1);
    // writes are unchanged: 1.25x / 2x on $10
    expect(modelPricing("claude-fable-5-1").cacheWrite5m).toBeCloseTo(12.5);
    expect(modelPricing("claude-fable-5-1").cacheWrite1h).toBeCloseTo(20);
  });

  test("legacy opus 3/4.0/4.1 keep the old $15/$75; opus 4.5+ the new $5/$25", () => {
    expect(modelPricing("claude-opus-4-1-20250805")).toMatchObject({ input: 15, output: 75 });
    expect(modelPricing("claude-opus-4-20250514")).toMatchObject({ input: 15, output: 75 });
    expect(modelPricing("claude-3-opus-20240229")).toMatchObject({ input: 15, output: 75 });
    expect(modelPricing("claude-opus-4-5-20251101")).toMatchObject({ input: 5, output: 25 });
    expect(modelPricing("claude-opus-4-7")).toMatchObject({ input: 5, output: 25 });
  });

  test("reversed 3.x family order normalizes (3-5-haiku, 3-5-sonnet)", () => {
    expect(modelPricing("claude-3-5-haiku-20241022")).toMatchObject({ input: 0.8, output: 4 });
    expect(modelPricing("claude-3-haiku-20240307")).toMatchObject({ input: 0.25, output: 1.25 });
    expect(modelPricing("claude-3-5-sonnet-20241022")).toMatchObject({ input: 3, output: 15 });
  });

  test("wrapper forms: bedrock prefix, [1m] marker, vertex @-version", () => {
    expect(modelPricing("anthropic.claude-opus-4-8")).toMatchObject({ input: 5, output: 25 });
    expect(modelPricing("claude-sonnet-4-5[1m]")).toMatchObject({ input: 3, output: 15 });
    expect(modelPricing("claude-opus-4-5@20251101")).toMatchObject({ input: 5, output: 25 });
  });

  test("cache rates derive from input: read 0.1x, write 1.25x (5m) / 2x (1h)", () => {
    const p = modelPricing("claude-sonnet-4-6");
    expect(p.cacheRead).toBeCloseTo(0.3);
    expect(p.cacheWrite5m).toBeCloseTo(3.75);
    expect(p.cacheWrite1h).toBeCloseTo(6);
  });

  test("unknown model and empty input return null", () => {
    expect(modelPricing("gpt-4o")).toBeNull();
    expect(modelPricing("")).toBeNull();
    expect(modelPricing(null)).toBeNull();
  });

  test("opus 5.5: $4/$20 with 0.05x cache reads — its own tier, not a family-wide cut", () => {
    const p = modelPricing("claude-opus-5-5");
    expect(p).toMatchObject({ input: 4, output: 20 });
    expect(p.cacheRead).toBeCloseTo(0.2);
    expect(p.cacheWrite5m).toBeCloseTo(5);
    expect(p.cacheWrite1h).toBeCloseTo(8);
    expect(modelPricing("claude-opus-5-5[1m]")).toMatchObject({ input: 4, output: 20 });
    expect(modelPricing("claude-opus-5")).toMatchObject({ input: 5, output: 25, cacheRead: 0.5 });
    expect(modelWindow("claude-opus-5-5", {})).toBe(1000000);
  });

  test("unknown future version of a known family falls back to the family's current price", () => {
    expect(modelPricing("claude-opus-5")).toMatchObject({ input: 5, output: 25 });
    expect(modelPricing("claude-haiku-5")).toMatchObject({ input: 1, output: 5 });
  });

  // The 2026 rate card, per model id, offline (empty catalog). It agrees with
  // the Claude Code changelog (2.1.321 Fable 5.2, 2.1.296 Sonnet 5.5 reads,
  // 2.1.293 Haiku 5.5) and with ccx's table.
  const offline = (id: string) => {
    const p = modelPricing(id, {});
    return p && [p.input, p.output, p.cacheRead, p.cacheWrite5m, p.cacheWrite1h].map((v: number) => +v.toFixed(4));
  };
  test("fable 5.2 / mythos 5.2: $8/$40, $0.20 cache read", () => {
    expect(offline("claude-fable-5-2")).toEqual([8, 40, 0.2, 10, 16]);
    expect(offline("claude-mythos-5-2")).toEqual([8, 40, 0.2, 10, 16]);
    expect(offline("claude-fable-5-2-20261201")).toEqual([8, 40, 0.2, 10, 16]);
    expect(offline("claude-fable-5-2[1m]")).toEqual([8, 40, 0.2, 10, 16]);
    // its own tier, not a family-wide cut
    expect(offline("claude-fable-5-1")).toEqual([10, 50, 0.25, 12.5, 20]);
    expect(offline("claude-fable-5")).toEqual([10, 50, 1, 12.5, 20]);
    expect(offline("claude-fable-5-20")).toEqual([10, 50, 1, 12.5, 20]);
    expect(modelWindow("claude-fable-5-2", {})).toBe(1000000);
  });
  test("opus 5.5: $4/$20, $0.20 cache read", () => {
    expect(offline("claude-opus-5-5")).toEqual([4, 20, 0.2, 5, 8]);
    expect(offline("claude-opus-5-6")).toEqual([4, 20, 0.2, 5, 8]);
    expect(offline("claude-sonnet-5-6")).toEqual([2, 10, 0.1, 2.5, 4]);
  });
  test("sonnet 5.5: $2/$10, $0.10 cache read; sonnet 5 keeps $0.20", () => {
    expect(offline("claude-sonnet-5-5")).toEqual([2, 10, 0.1, 2.5, 4]);
    expect(offline("claude-sonnet-5")).toEqual([2, 10, 0.2, 2.5, 4]);
    expect(modelWindow("claude-sonnet-5-5", {})).toBe(1000000);
  });
  test("haiku 5.5: $0.10/$0.50, $0.01 cache read, 1M window", () => {
    expect(offline("claude-haiku-5-5")).toEqual([0.1, 0.5, 0.01, 0.125, 0.2]);
    expect(offline("claude-haiku-5-5-20261001")).toEqual([0.1, 0.5, 0.01, 0.125, 0.2]);
    expect(modelWindow("claude-haiku-5-5", {})).toBe(1000000);
    expect(modelWindow("claude-haiku-4-5", {})).toBe(200000);
  });
});

// platform.claude.com/docs/en/about-claude/pricing, read 2026-12-28: input,
// output, cache read, 5m write, 1h write. Every row, so an edit to the
// embedded table that breaks an old model shows here.
describe("the embedded table is the official one", () => {
  const OFFICIAL: Record<string, number[]> = {
    "claude-fable-5-2": [8, 40, 0.2, 10, 16], "claude-mythos-5-2": [8, 40, 0.2, 10, 16],
    "claude-fable-5-1": [10, 50, 0.25, 12.5, 20], "claude-mythos-5-1": [10, 50, 0.25, 12.5, 20],
    "claude-fable-5": [10, 50, 1, 12.5, 20], "claude-mythos-5": [10, 50, 1, 12.5, 20],
    "claude-opus-5-6": [4, 20, 0.2, 5, 8], "claude-opus-5-5": [4, 20, 0.2, 5, 8], "claude-opus-5": [5, 25, 0.5, 6.25, 10],
    "claude-opus-4-8": [5, 25, 0.5, 6.25, 10], "claude-opus-4-7": [5, 25, 0.5, 6.25, 10], "claude-opus-4-6": [5, 25, 0.5, 6.25, 10],
    "claude-opus-4-5": [5, 25, 0.5, 6.25, 10], "claude-opus-4-1": [15, 75, 1.5, 18.75, 30], "claude-opus-4": [15, 75, 1.5, 18.75, 30],
    "claude-sonnet-5-6": [2, 10, 0.1, 2.5, 4], "claude-sonnet-5-5": [2, 10, 0.1, 2.5, 4], "claude-sonnet-5": [2, 10, 0.2, 2.5, 4],
    "claude-sonnet-4-6": [3, 15, 0.3, 3.75, 6], "claude-sonnet-4-5": [3, 15, 0.3, 3.75, 6], "claude-sonnet-4": [3, 15, 0.3, 3.75, 6],
    "claude-haiku-5-5": [0.1, 0.5, 0.01, 0.125, 0.2], "claude-haiku-4-5": [1, 5, 0.1, 1.25, 2],
  };
  for (const [model, rates] of Object.entries(OFFICIAL)) {
    test(model, () => {
      const p = modelPricing(model, {});
      [p.input, p.output, p.cacheRead, p.cacheWrite5m, p.cacheWrite1h].forEach((v, i) => expect(v).toBeCloseTo(rates[i]!, 6));
    });
  }
  test("a web search is billed per search, on top of the tokens", () => {
    const c = pairCost({ model: "claude-opus-5-6", input: 0, output: 1000, cacheRead: 0, cacheWrite: 0, webSearches: 3 });
    expect(c.web).toBeCloseTo(0.03);
    expect(c.total).toBeCloseTo(0.05);
  });
});

describe("pairRates: the wire's pricing modifiers", () => {
  test("no modifier = the model's own rates, untouched", () => {
    expect(pairRates({ model: "claude-opus-5" })).toEqual({ ...modelPricing("claude-opus-5"), webSearch: 0.01 });
    expect(pairRates({ model: "claude-opus-5", fast: false, geoUs: false })).toEqual({ ...modelPricing("claude-opus-5"), webSearch: 0.01 });
    expect(pairRates({ model: "gpt-4o", fast: true })).toBeNull();
  });
  test("fast mode (usage.speed fast) doubles every rate — $10/$50, cache multipliers on top", () => {
    const p = pairRates({ model: "claude-opus-5", fast: true });
    expect(p).toMatchObject({ input: 10, output: 50, mods: ["fast mode"] });
    expect(p.cacheRead).toBeCloseTo(1);
    expect(p.cacheWrite5m).toBeCloseTo(12.5);
    expect(p.cacheWrite1h).toBeCloseTo(20);
  });
  test("fast mode on opus 5.5 — $8/$40, its 0.05x read doubles too", () => {
    const p = pairRates({ model: "claude-opus-5-5", fast: true });
    expect(p).toMatchObject({ input: 8, output: 40, mods: ["fast mode"] });
    expect(p.cacheRead).toBeCloseTo(0.4);
  });
  test("us inference is 1.1x on every class, and stacks with fast mode", () => {
    const g = pairRates({ model: "claude-sonnet-4-6", geoUs: true });
    expect(g.input).toBeCloseTo(3.3);
    expect(g.cacheRead).toBeCloseTo(0.33);
    expect(g.mods).toEqual(["us inference"]);
    const both = pairRates({ model: "claude-opus-4-8", fast: true, geoUs: true });
    expect(both.output).toBeCloseTo(55);
    expect(both.mods).toEqual(["fast mode", "us inference"]);
  });

  test("openai's long rates: over 272,000 input tokens the whole request costs 2x in, 1.5x out", () => {
    const prev = (globalThis as any).__PRICING__;
    const row = { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 };
    (globalThis as any).__PRICING__ = { "gpt-6.3-astra": row, "gpt-5.4": row, "gpt-5.4-mini": row, "gpt-5.2": row };
    try {
      const at = (model: string, input: number) => pairRates({ model, input, cacheRead: 200000, cacheWrite: 0 });
      expect(at("gpt-6.3-astra", 72000).mods).toBeUndefined();
      expect(at("gpt-6.3-astra", 72001)).toMatchObject({ input: 16, output: 60, cacheRead: 0.8, cacheWrite5m: 20, mods: ["prompt over 272K"] });
      expect(at("gpt-5.4", 72001).mods).toEqual(["prompt over 272K"]);
      expect(at("gpt-5.4-mini", 72001).mods).toBeUndefined();
      expect(at("gpt-5.2", 72001).mods).toBeUndefined();
    } finally {
      (globalThis as any).__PRICING__ = prev;
    }
  });

  describe("haiku 5.5 long-prompt tier (prompt = input + cache read + cache write)", () => {
    const at = (prompt: number, catalog?: any) => {
      const prev = (globalThis as any).__PRICING__;
      (globalThis as any).__PRICING__ = catalog;
      try {
        // split the prompt over all three classes: the threshold counts them all
        const input = Math.floor(prompt / 4);
        const cacheWrite = Math.floor(prompt / 4);
        return pairRates({ model: "claude-haiku-5-5", input, cacheWrite, cacheRead: prompt - input - cacheWrite });
      } finally {
        (globalThis as any).__PRICING__ = prev;
      }
    };
    const rates = (p: any) => [p.input, p.output, p.cacheRead, p.cacheWrite5m, p.cacheWrite1h].map((v: number) => +v.toFixed(4));
    test("100,000 exactly is the base rate; 100,001 is the tier", () => {
      expect(rates(at(100000))).toEqual([0.1, 0.5, 0.01, 0.125, 0.2]);
      expect(at(100000).mods).toBeUndefined();
      expect(rates(at(100001))).toEqual([0.5, 2.5, 0.05, 0.625, 1]);
      expect(at(100001).mods).toEqual(["prompt over 100K"]);
    });
    test("the tier applies even when the catalog priced the model (it carries no tier field)", () => {
      const catalog = { "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 } };
      expect(rates(at(50000, catalog))).toEqual([0.1, 0.5, 0.01, 0.125, 0.2]);
      expect(rates(at(145733, catalog))).toEqual([0.5, 2.5, 0.05, 0.625, 1]);
    });
    test("only haiku 5.5 has the tier", () => {
      const big = { input: 50000, cacheRead: 150000, cacheWrite: 0 };
      expect(pairRates({ model: "claude-haiku-4-5", ...big })).toEqual({ ...modelPricing("claude-haiku-4-5"), webSearch: 0.01 });
      expect(pairRates({ model: "claude-sonnet-5-5", ...big })).toEqual({ ...modelPricing("claude-sonnet-5-5"), webSearch: 0.01 });
    });
    test("stacks with the wire modifiers and prices the bill", () => {
      const c = pairCost({ model: "claude-haiku-5-5", input: 120000, output: 1000, cacheRead: 0, cacheWrite: 0, geoUs: true });
      expect(c.input).toBeCloseTo((120000 * 0.5 * 1.1) / 1e6);
      expect(c.output).toBeCloseTo((1000 * 2.5 * 1.1) / 1e6);
      expect(c.mods).toEqual(["prompt over 100K", "us inference"]);
      expect(costTitle(c)).toContain("\nrate: prompt over 100K, us inference\n");
    });
  });
});

describe("pairCost", () => {
  const info = (over: Record<string, unknown> = {}) => ({
    model: "claude-sonnet-4-6",
    input: 1_000_000,
    output: 100_000,
    cacheRead: 500_000,
    cacheWrite: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    ...over,
  });

  test("computes input + output + cache read at sticker rates", () => {
    const c = pairCost(info());
    expect(c.input).toBeCloseTo(3); // 1M * $3/MTok
    expect(c.output).toBeCloseTo(1.5); // 100k * $15/MTok
    expect(c.cacheRead).toBeCloseTo(0.15); // 500k * $0.30/MTok
    expect(c.total).toBeCloseTo(4.65);
  });

  test("cache write with 5m/1h breakdown bills each TTL at its rate", () => {
    const c = pairCost(info({ cacheWrite: 2_000_000, cacheWrite5m: 1_000_000, cacheWrite1h: 1_000_000 }));
    expect(c.cacheWrite).toBeCloseTo(3.75 + 6);
  });

  test("cache write without a breakdown is billed at the 5m rate", () => {
    const c = pairCost(info({ cacheWrite: 1_000_000 }));
    expect(c.cacheWrite).toBeCloseTo(3.75);
  });

  test("unknown model or missing info returns null", () => {
    expect(pairCost(info({ model: "gpt-4o" }))).toBeNull();
    expect(pairCost(null)).toBeNull();
  });
});

describe("fmtCost", () => {
  test("scales precision to magnitude", () => {
    expect(fmtCost(123.4)).toBe("$123");
    expect(fmtCost(4.656)).toBe("$4.66");
    expect(fmtCost(0.123)).toBe("$0.123");
    expect(fmtCost(0.00123)).toBe("$0.0012");
    expect(fmtCost(0.00005)).toBe("<$0.0001");
    expect(fmtCost(0)).toBe("$0");
    expect(fmtCost(NaN)).toBe("$0");
  });
});

describe("costTitle", () => {
  test("lists only non-zero components", () => {
    const t = costTitle({ total: 0.7, input: 0.5, output: 0.2, cacheRead: 0, cacheWrite: 0 });
    expect(t).toBe("Cost\t≈$0.70\nuncached: $0.50\noutput: $0.20"); // biggest first
  });
  test("names the wire's modifiers when a pair was billed under them", () => {
    const c = pairCost({ model: "claude-opus-5", input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, fast: true });
    expect(c.input).toBeCloseTo(10);
    expect(c.mods).toEqual(["fast mode"]);
    expect(costTitle(c)).toBe("Cost\t≈$10.00\nuncached: $10.00\nrate: fast mode\nprices: built in");
    // an unmodified pair carries no mods key at all
    expect("mods" in pairCost({ model: "claude-opus-5", input: 10, output: 0, cacheRead: 0, cacheWrite: 0 })).toBe(false);
  });
});
