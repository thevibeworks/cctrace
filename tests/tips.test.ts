import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { summarizeCache } from "../src/summarize";
import { costTitle, pairCost } from "../src/pricing";
import tipJs from "../src/web/tip.js" with { type: "text" };

// A tip is read in one look (docs/design/ui.md, Hover). What is easy to let
// slip back in is a sentence, so the limits are held here.

const WEB = join(import.meta.dir, "../src/web");
const sources = [
  ...readdirSync(join(WEB, "page")).map((f) => join(WEB, "page", f)),
  join(WEB, "dashboard.js"), join(WEB, "../ui.ts"), join(WEB, "../dashboard.ts"), join(WEB, "../perf-view.ts"),
].map((f) => [f.slice(f.indexOf("src/")), readFileSync(f, "utf8")] as const);

describe("a tip is a glance", () => {
  test("no fixed hover text is a sentence or longer than a line", () => {
    const long: string[] = [];
    for (const [file, text] of sources) {
      for (const m of text.matchAll(/title="([^"'$]+)"/g)) {
        for (const line of m[1]!.replace(/&#10;|\\n/g, "\n").split("\n")) {
          if (line.length > 58 || /[a-z]\. [A-Z]/.test(line) && line.length > 40) long.push(`${file}: ${line}`);
        }
      }
    }
    expect(long).toEqual([]);
  });

  test("the cache tip that started this: a name and its figure, a bar, four rows", () => {
    const tip = summarizeCache({ model: "claude-opus-5-6", input: 2, cacheRead: 50309, cacheWrite: 14042, cacheWrite1h: 14042, cachePct: 78, output: 1 }, {}, 1798449600000).title as string;
    const lines = tip.split("\n");
    expect(lines.slice(0, 4)).toEqual(["Cache\t78% hit", "= 50309 14042 2", "read: 50.3k\t$0.01", "written, 1h: 14.0k\t$0.112"]);
    expect(lines).toHaveLength(6);
    for (const line of lines) expect(line.length).toBeLessThan(40);
    // a model's own multiplier is in the price; the text no longer quotes one
    // (it said "0.1x input" for a model that charges 0.05x)
    expect(tip).not.toMatch(/\dx|input price/);
  });

  test("a cost tip has its parts biggest first, and says whose prices", () => {
    const tip = costTitle(pairCost({ model: "claude-opus-5-6", input: 10, output: 100, cacheRead: 1_000_000, cacheWrite: 0 }));
    expect(tip.split("\n")).toEqual(["Cost\t≈$0.202", "cache read: $0.20", "output: $0.002", "uncached: <$0.0001", "prices: built in"]);
  });
});

describe("the grammar", () => {
  const tipHtml = new Function(tipJs.slice(0, tipJs.indexOf("if (document.createElement")) + "\nreturn tipHtml;")() as (s: string) => string;
  test("head with a figure, bar, rows in columns, rule, hint", () => {
    const h = tipHtml("Cache\t78% hit\n= 3 1 0\nread: 50.3k\t$0.010\n---\n> click copies it");
    expect(h).toContain('<div class="tip-head"><span>Cache</span><b>78% hit</b></div>');
    expect(h).toContain('<div class="tip-bar"><i style="flex:3"></i><i style="flex:1"></i><i style="flex:0"></i></div>');
    expect(h).toContain('<div class="tip-rows"><span>read</span><span>50.3k</span><span>$0.010</span></div>');
    expect(h).toEndWith('<div class="tip-sep"></div><div class="tip-hint">click copies it</div>');
  });
  test("wire text can't open a tag, and words the row cut are set as text, not as a heading", () => {
    expect(tipHtml("<img src=x>\nkey: <b>")).not.toMatch(/<img|<b>(?!<\/b>)</);
    expect(tipHtml("w".repeat(61))).toBe('<div class="tip-text">' + "w".repeat(61) + "</div>");
  });
});
