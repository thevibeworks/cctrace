import { describe, test, expect } from "bun:test";
import { join } from "path";
import { buildSession, mainThread, turnContentSig, responseBlocks } from "../src/session";
import { readTraceText } from "../src/history";
import { wireTables } from "../src/clients";

// Regression fixture cut from a real controlled session (sanitized —
// equality-preserving hash tokens, zero original text): one chat thread
// that walked through five models via /model, with Claude Code's ephemeral
// notice turns repacking history between requests (hist lengths on the
// wire: 2,4,5,10,9,11,18,... — non-monotonic and gapped), one /rewind
// (three same-length requests at hist=69), and one client-side-edited
// tool_use reply. Devlog: docs/devlog/2026-07-17-multi-model-session-attribution.org
const pairs = readTraceText(join(import.meta.dir, "fixtures", "multi-model-session.jsonl.zst"))
  .split("\n").filter(Boolean).map((l) => JSON.parse(l));

const REWOUND_OKAY = "1784270691702_4m";   // the /rewind'd "okay" exchange
const REWOUND_ORIG = "1784270145971_4e";   // the pre-rewind original reply
// Two replies whose tool_use command was edited client-side before it
// entered history. In the live trace the second (_1u) edit sits beyond
// turnContentSig's 160-char cap, so the capped-prefix compare (the devlog's
// accepted CPU tradeoff) still attributes it; sanitization hashes whole
// strings and cannot preserve prefix-equality classes, so the fixture is
// strictly harsher and classifies both as unattributed.
const EDITED_REPLIES = ["1784266008784_1k", "1784266062530_1u"];

const calls = (blocks: any[]) => blocks.filter((b) => b.type === "tool_use").map((b) => b.id);
const sharesCall = (a: any[], b: any[]) => calls(a).some((id) => calls(b).includes(id));

describe("multi-model session attribution (devlog 2026-07-17)", () => {
  const { threads } = buildSession(pairs, wireTables());
  const main = mainThread(threads);
  const byId = new Map(pairs.map((p: any) => [p.id, p]));

  test("all five models are reported, primary by output tokens", () => {
    expect(Object.keys(main.models).sort()).toEqual([
      "claude-fable-5", "claude-haiku-4-5-20251001", "claude-opus-4-6",
      "claude-opus-4-8", "claude-sonnet-5",
    ]);
    expect(main.model).toBe("claude-fable-5");
    // the label names the conversation; the model set is its own attribute
    // (the UI renders it as a "+N" chip built from t.models)
    expect(main.label).toMatch(/^\d+ turns$/);
    expect(Object.keys(main.models).length).toBe(5);
    // per-model buckets carry their own request counts and output tokens
    expect(main.models["claude-haiku-4-5-20251001"].requests).toBe(2);
    expect(main.models["claude-opus-4-6"].output).toBe(33);
  });

  test("every assistant turn is attributed, a reply the client edited by its call id", () => {
    const holes = main.turns
      .map((t: any, i: number) => ({ t, i }))
      .filter(({ t }: any) => t.role === "assistant" && !t.pairId);
    expect(holes).toEqual([]);
    for (const id of EDITED_REPLIES) {
      const t = main.turns.find((x: any) => x.pairId === id);
      expect(sharesCall(t.blocks, responseBlocks(byId.get(id)))).toBe(true);
    }
  });

  test("model switches and repacked notice turns attribute despite index drift", () => {
    // The devlog's three silent holes: opus-4.6's reply (index pointed at a
    // user turn) and both haiku replies (indices 9/11 landed on system/user
    // turns). Content-scan must recover all three.
    for (const model of ["claude-opus-4-6", "claude-haiku-4-5-20251001"]) {
      const attributed = main.turns.filter((t: any) =>
        t.role === "assistant" && t.usage && t.usage.model === model && t.pairId);
      expect(attributed.length).toBeGreaterThanOrEqual(1);
    }
  });

  test("no misattribution: every verified claim matches its pair's response content", () => {
    for (const t of main.turns) {
      if (t.role !== "assistant" || !t.pairId) continue;
      const rsig = turnContentSig(responseBlocks(byId.get(t.pairId)));
      if (!rsig) continue; // unverifiable pair — index attribution allowed
      if (sharesCall(t.blocks, responseBlocks(byId.get(t.pairId)))) continue;
      expect(turnContentSig(t.blocks)).toBe(rsig);
    }
  });

  test("rewound exchanges are kept and classified, never silently lost", () => {
    const rewoundIds = main.rewound.map((r: any) => r.pairId);
    expect(rewoundIds).toContain(REWOUND_OKAY);
    expect(rewoundIds).toContain(REWOUND_ORIG);
    const okay = main.rewound.find((r: any) => r.pairId === REWOUND_OKAY);
    expect(okay.at).toBe(69); // diverged at the rewritten history index
    expect(main.usage.rewound).toBe(main.rewound.length);
    // rewound pairs still count in the thread's wire pairs — nothing dropped
    expect(main.pairIds).toContain(REWOUND_OKAY);
  });

  test("nothing is left over, and an edited reply is not rewound", () => {
    expect(main.unattributed).toEqual([]);
    expect(main.usage.unattributed).toBe(0);
    for (const id of EDITED_REPLIES) expect(main.rewound.some((r: any) => r.pairId === id)).toBe(false);
  });

  test("a reply that only looks the same does not take a turn from the one with its call id", () => {
    const say = (id: string, call?: string) => ({ role: "assistant", content: [{ type: "text", text: "Next." }, ...(call ? [{ type: "tool_use", id: call, name: "Bash", input: { command: id } }] : [])] });
    const pair = (id: string, at: number, messages: any[], reply: any) => ({
      id, request: { timestamp: at, method: "POST", url: "https://api.anthropic.com/v1/messages", headers: {}, body: { model: "claude-opus-5-6", tools: [{ name: "Bash" }], messages } },
      response: { timestamp: at + 1, status: 200, headers: {}, body: { ...reply, model: "claude-opus-5-6", usage: { input_tokens: 1, output_tokens: 1 } } },
    });
    const ask = { role: "user", content: "go" };
    const done = (call: string) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: call, content: "ok" }] });
    const first = pair("first", 1, [ask], say("a", "c1"));
    const twin = pair("twin", 2, [ask], say("b")); // the same words, retried, no call
    const last = pair("last", 3, [ask, say("a", "c1"), done("c1")], say("c", "c2"));
    const main = mainThread(buildSession([first, twin, last] as any, wireTables()).threads);
    expect(main.turns.filter((t: any) => t.role === "assistant").map((t: any) => t.pairId)).toEqual(["first", "last"]);
  });

  test("usage totals aggregate across all models into one thread", () => {
    const perModel = Object.values(main.models) as any[];
    const sum = perModel.reduce((s, m) => s + m.output, 0);
    expect(sum).toBe(main.usage.output);
    expect(main.usage.requests).toBe(44);
  });

  test("model epochs: each /model switch opens one, contiguous over the visible turns", () => {
    // Session-tab design: epochs are sub-structure INSIDE the conversation
    // — five models, six runs (fable-5 returns at the end), one thread.
    expect(main.epochs.map((e: any) => e.model)).toEqual([
      "claude-fable-5", "claude-opus-4-8", "claude-opus-4-6",
      "claude-sonnet-5", "claude-haiku-4-5-20251001", "claude-fable-5",
    ]);
    const vis = main.turns.filter((t: any) => !t.toolResultsOnly).length;
    expect(main.epochs[0].from).toBe(0);
    expect(main.epochs[main.epochs.length - 1].to).toBe(vis - 1);
    for (let i = 1; i < main.epochs.length; i++) {
      expect(main.epochs[i].from).toBe(main.epochs[i - 1].to + 1); // no gaps, no overlap
    }
  });
});

describe("sessions layer over the fixture", () => {
  const { threads } = buildSession(pairs, wireTables());

  test("every thread carries the sanitized session id", () => {
    const main = mainThread(threads);
    expect(main.sessionId).toMatch(/^[0-9a-f]{8}-/);
    expect(main.key.lastIndexOf(main.sessionId + "|", 0)).toBe(0);
    expect(main.lastAt).toBeGreaterThan(main.firstAt);
  });
});
