import { describe, expect, test } from "bun:test";
import { createShapeAcc } from "../src/run-shape";
import { foldShape } from "../src/shape";
import type { TracePair } from "../src/types";

const TOOLS = [{ name: "Bash" }, { name: "Edit" }];
let n = 0;
/** One model call: what the request adds last, and what the reply does. */
const call = (last: any, reply: any[], over: { headers?: any; tools?: any[]; status?: number } = {}) => ({
  id: "p" + n++,
  request: { timestamp: n, method: "POST", url: "https://api.anthropic.com/v1/messages", headers: over.headers ?? {},
    body: { model: "m", tools: over.tools ?? TOOLS, messages: [{ role: "user", content: "first" }, { role: "assistant", content: "ok" }, last] } },
  response: { status: over.status ?? 200, headers: {}, body: { content: reply } },
}) as unknown as TracePair;
const said = { type: "text", text: "ok" };
const ran = (command: string) => ({ type: "tool_use", id: "t", name: "Bash", input: { command } });
const results = { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "x" }] };
const human = (text: string) => ({ role: "user", content: text });
const shape = (...pairs: TracePair[]) => { const a = createShapeAcc(); pairs.forEach(a.add); return foldShape(a.acts); };

describe("the shape of a run", () => {
  test("prompts and calls, in order", () => {
    expect(shape(call(human("fix it"), [said, ran("ls")]), call(results, [{ type: "tool_use", name: "Edit", input: {} }]),
      call(human("thanks"), [said]))).toBe("u039u0");
  });
  test("a retry is one prompt, and a failed call did nothing", () => {
    expect(shape(call(human("go"), [], { status: 529 }), call(human("go"), [said]), call(human("go"), [said]))).toBe("u00");
  });
  test("the harness, subagents and side calls are not the human", () => {
    expect(shape(
      call(human("go"), [ran("make")]),
      call(human("CRITICAL: Respond with TEXT ONLY. Do NOT call any tools."), [said]),
      call(human("dig into it"), [ran("ls")], { headers: { "x-claude-code-agent-id": "a1" } }),
      call(human("<session>go</session>"), [said], { tools: [] }),
    )).toBe("u60");
  });
});
