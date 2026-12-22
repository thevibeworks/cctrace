import { describe, test, expect } from "bun:test";
import { renderSnapshot, jsonForScript } from "../src/ui";
import type { TracePair } from "../src/types";

// Regression: a captured payload containing "</script>" (common when Claude is
// discussing HTML) must not close the inline <script> early. Before the fix,
// renderSnapshot embedded raw JSON.stringify and the browser threw
// "Invalid or unexpected token" at load.

const SEP_2028 = String.fromCharCode(0x2028);
const SEP_2029 = String.fromCharCode(0x2029);

function pairWith(body: string): TracePair {
  return {
    id: "p1",
    request: { timestamp: 1, method: "POST", url: "https://api.anthropic.com/v1/messages", headers: {}, body: { text: body } },
    response: { timestamp: 2, status: 200, headers: {}, body: {} },
    duration: 1,
    loggedAt: "x",
  } as unknown as TracePair;
}

describe("jsonForScript", () => {
  test("escapes < so no tag can close or open early", () => {
    const out = jsonForScript({ a: "</script><script>alert(1)</script>" });
    expect(out.includes("<")).toBe(false);
    expect(out.includes("\\u003c")).toBe(true);
  });

  test("escapes the JS-only line separators U+2028 / U+2029", () => {
    const out = jsonForScript({ a: `x${SEP_2028}y${SEP_2029}z` });
    expect(out.includes(SEP_2028)).toBe(false);
    expect(out.includes(SEP_2029)).toBe(false);
  });

  test("round-trips to the identical value", () => {
    const value = { a: "</script>", b: `sep${SEP_2028}`, c: [1, "<b>", null] };
    expect(JSON.parse(jsonForScript(value))).toEqual(value);
  });
});

describe("renderSnapshot", () => {
  test("embedded __PAIRS__ has no raw < and parses as JSON", () => {
    const html = renderSnapshot([pairWith("please close this: </script> now")]);
    const m = html.match(/window\.__PAIRS__ = (.*?);\n?<\/script>/s);
    expect(m).not.toBeNull();
    const payload = m![1];
    expect(payload.includes("<")).toBe(false);
    const parsed = JSON.parse(payload);
    expect(parsed).toHaveLength(1);
    expect((parsed[0].request.body as { text: string }).text).toContain("</script>");
  });

  // Regression: the </head> injection must use a function replacement — a
  // string replacement $-substitutes the payload ($$ collapses, $& / $` / $'
  // splice document text into the JSON), and captured conversations about
  // code (Makefiles, regexes) contain those daily.
  test("payload with $-substitution patterns survives injection intact", () => {
    const text = "make: $$(CC) regex: $& before: $` after: $'";
    const html = renderSnapshot([pairWith(text)]);
    const m = html.match(/window\.__PAIRS__ = (.*?);\n?<\/script>/s);
    expect(m).not.toBeNull();
    const parsed = JSON.parse(m![1]);
    expect((parsed[0].request.body as { text: string }).text).toBe(text);
  });
});

// The header shows run identity: project (server-injected META) + session id
// (extracted from pairs in the page, so snapshots get it too).
describe("page meta", () => {
  const metaPayload = (html: string) => {
    const m = html.match(/const META = (.*?);\n/);
    expect(m).not.toBeNull();
    return m![1];
  };

  test("meta embeds project name + path", () => {
    const html = renderSnapshot([pairWith("hi")], { project: "cctrace", projectPath: "/w/cctrace" });
    expect(JSON.parse(metaPayload(html))).toEqual({ project: "cctrace", projectPath: "/w/cctrace" });
  });

  test("meta carries the traced client for the header chip + title", () => {
    const html = renderSnapshot([pairWith("hi")], { client: "codex" });
    expect(JSON.parse(metaPayload(html))).toEqual({ client: "codex" });
    expect(html).toContain("CLIENT_ICONS"); // the bar draws the glyph from the page's own set
  });

  test("meta defaults to {} when unknown", () => {
    expect(JSON.parse(metaPayload(renderSnapshot([pairWith("hi")])))).toEqual({});
  });

  test("meta carries the producing version + update notice for the header", () => {
    const html = renderSnapshot([], { version: "1.2.3", latestVersion: "1.3.0" });
    expect(JSON.parse(metaPayload(html))).toEqual({ version: "1.2.3", latestVersion: "1.3.0" });
    // Rendered top-right in its own mount, not inside the run-identity ctx.
    expect(html).toContain('id="ver"');
    expect(html).toContain("ver-badge");
    expect(html).toContain("ver-upd");
  });

  test("hostile project path cannot break out of the script tag", () => {
    const evil = "/tmp/</script><script>alert(1)</script>";
    const payload = metaPayload(renderSnapshot([], { project: "x", projectPath: evil }));
    expect(payload.includes("<")).toBe(false);
    expect(JSON.parse(payload).projectPath).toBe(evil);
  });

  test("the page inlines extractSessionId and the ctx mount point", () => {
    const html = renderSnapshot([]);
    expect(html).toContain('id="ctx"');
    expect(html).toContain("function extractSessionId");
  });

  // Client-scoped categorization: the page needs the wire tables (data) and
  // a categorize that accepts (url, client, wire).
  test("the page embeds CLIENT_WIRE and passes pair.client to categorize", () => {
    const html = renderSnapshot([]);
    expect(html).toContain("const CLIENT_WIRE = ");
    expect(html).toContain("categorize(p.request.url, p.client, CLIENT_WIRE)");
    expect(html).toContain("cli-chat-proxy.grok.com");
  });

  // The session view + chips for codex/grok depend on the OpenAI dialect
  // adapters being inlined (src/dialects/openai.ts).
  test("the page inlines the OpenAI dialect adapters", () => {
    const html = renderSnapshot([]);
    for (const fn of ["wireDialect", "openaiCompleted", "openaiBlocks", "normalizeOpenaiTurns", "extractOpenaiInfo", "extractCallInfo"]) {
      expect(html).toContain("function " + fn);
    }
  });

  // Cost chips depend on the pricing helpers being inlined into the page.
  test("the page inlines the pricing/cost helpers", () => {
    const html = renderSnapshot([]);
    expect(html).toContain("function modelPricing");
    expect(html).toContain("function pairCost");
    expect(html).toContain("function fmtCost");
  });

  // The models.dev catalog rides in as META.pricing and becomes the ambient
  // __PRICING__ that modelPricing consults; absent -> embedded table only.
  test("META.pricing wires the ambient catalog; absent stays fail-soft", () => {
    const priced = renderSnapshot([], { pricing: { "grok-4.5": { input: 2, output: 6 } } });
    expect(priced).toContain("window.__PRICING__ = META.pricing");
    expect(JSON.parse(priced.match(/const META = (.*?);\n/)![1]).pricing["grok-4.5"].output).toBe(6);
    expect(JSON.parse(renderSnapshot([]).match(/const META = (.*?);\n/)![1]).pricing).toBeUndefined();
  });

  // Cache hit/miss chips + dots depend on these being inlined.
  test("the page inlines the cache-verdict helpers", () => {
    const html = renderSnapshot([]);
    expect(html).toContain("function summarizeCache");
    expect(html).toContain("function hasCacheControl");
  });

  // The session view tails like tail -f in live mode; the pill and the
  // snapshot/live switch live in the inline script — guard their presence.
  test("the page wires the live-tail machinery", () => {
    const html = renderSnapshot([]);
    expect(html).toContain('id="tail-pill"');
    expect(html).toContain("function convoAtBottom");
    expect(html).toContain("const IS_SNAPSHOT");
  });

  // The instance switcher polls /api/instances in live mode only.
  test("the page wires the instance switcher", () => {
    const html = renderSnapshot([]);
    expect(html).toContain('id="inst"');
    expect(html).toContain("/api/instances");
    expect(html).toContain("function renderInstances");
  });

  // Session replay is a time cursor over the same page — the trajectory
  // strip, the transport bar and the inlined primitives must all ship.
  test("the page wires the replay machinery", () => {
    const html = renderSnapshot([]);
    expect(html).toContain('id="replay-bar"');
    expect(html).toContain('id="rp-lanes"');
    expect(html).toContain('id="rp-lanes-track"');
    expect(html).toContain('id="replay-toggle"');
    expect(html).toContain("function visibleAt");
    expect(html).toContain("function nextTick");
    expect(html).toContain("function anchorAt");
    // the stage data layer rides along, inlined from src/replay.ts
    expect(html).toContain("function sessionLanes");
    expect(html).toContain("function beatAt");
    expect(html).not.toContain("function loopAt"); // the loop row went (rev 4)
    expect(html).toContain("function chaptersOf");
  });
});
