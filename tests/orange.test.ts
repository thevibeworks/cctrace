import { describe, expect, test } from "bun:test";
import { contextComposition, contextItems, ctxEnvelope, ctxParts, trajectoryRecords } from "../src/context";
import { createShapeAcc } from "../src/run-shape";
import { buildSession, loopTurns, mainThread, midRunWords } from "../src/session";
import { renderTranscript } from "../src/transcript";

// Orange is the human (docs/design/house.md). What a page counts or paints
// as theirs must be their words, all of them, and nothing else.

const WORDS = "Run the tests too.\n\nAnd be brief.";
const WRAP = `The user sent a new message while you were working:\n${WORDS}\n\nThis is how Claude Code surfaces messages the user sends mid-turn — within the running turn. Address the message above as you continue this turn.`;
const OLD_WRAP = `The user sent a new message while you were working:\n${WORDS}\n\nIMPORTANT: After completing your current task, you MUST address the user's message above. Do not ignore it.`;
const NUDGES = "<system-reminder>\n<total_tokens>14994443 tokens left</total_tokens>\n</system-reminder>";
const IN_REMINDER = `<system-reminder>\n${WRAP}\n</system-reminder>\n\n${NUDGES}`;

const call = (id: string) => ({ role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: "ls" } }] });
const result = (id: string) => ({ type: "tool_result", tool_use_id: id, content: "ok" });
const pair = (id: string, at: number, messages: any[], reply: any): any => ({
  id,
  request: { timestamp: at, method: "POST", url: "https://api.anthropic.com/v1/messages", headers: {}, body: { model: "claude-opus-5-6", tools: [{ name: "Bash" }, { name: "Read" }], messages } },
  response: { timestamp: at + 1, status: 200, headers: {}, body: { ...reply, model: "claude-opus-5-6", usage: { input_tokens: 9, output_tokens: 1 } } },
});

/** Ask, one call, words typed mid-run, one more call, the answer. */
function run(typed: any[]) {
  const m1 = [{ role: "user", content: "Fix it." }];
  const m2 = [...m1, call("c1"), ...typed];
  const m3 = [...m2, call("c2"), { role: "user", content: [result("c2")] }];
  return [
    pair("p1", 1, m1, call("c1")), pair("p2", 3, m2, call("c2")),
    pair("p3", 5, m3, { role: "assistant", content: [{ type: "text", text: "Done." }] }),
  ];
}
const shapes: Record<string, any[]> = {
  "in a system message": [{ role: "user", content: [result("c1")] }, { role: "system", content: [{ type: "text", text: IN_REMINDER }] }],
  "beside the tool results": [{ role: "user", content: [result("c1"), { type: "text", text: WRAP }] }],
  "in a user message of its own": [{ role: "user", content: [result("c1")] }, { role: "user", content: OLD_WRAP }],
};

describe("what the human typed while the agent worked", () => {
  for (const [where, typed] of Object.entries(shapes)) {
    test(where + ": theirs, whole, and not a turn", () => {
      const pairs = run(typed);
      const main = mainThread(buildSession(pairs).threads);
      const vis = main.turns.filter((t: any) => !t.toolResultsOnly);
      const loops = loopTurns(vis);
      expect(loops.length).toBe(1);
      expect(loops[0].stepCount).toBe(3);
      expect(Object.values(loops[0].said)).toEqual([WORDS]);

      const mine = Math.ceil("Fix it.".length / 4) + Math.ceil(WORDS.length / 4);
      expect(Math.abs(contextComposition(pairs[2]).sums.user - mine)).toBeLessThanOrEqual(1);
      expect(contextItems(pairs[2]).cats.user.map((x: any) => x.b.text)).toEqual(["Fix it.", WORDS]);
      expect(trajectoryRecords(main).filter((r: any) => r.kind === "user").map((r: any) => r.block.text)).toEqual(["Fix it.", WORDS]);

      const acc = createShapeAcc();
      for (const p of pairs) acc.add(p);
      expect(acc.acts.filter((a) => a === "u").length).toBe(2);
      expect(renderTranscript(pairs)).toContain("> Run the tests too.\n> \n> And be brief.");
    });
  }

  test("only the client's own sentence opens it, and an automatic message is not a human", () => {
    expect(midRunWords("Why does it say 'The user sent a new message while you were working:' here?")).toBe("");
    expect(midRunWords("The user sent a new message while you were working:\n[SYSTEM NOTIFICATION - NOT USER INPUT]\ndone")).toBe("");
  });
});

describe("what is not the human's", () => {
  test("a system message, whatever it says, and the client's echo of a command", () => {
    for (const text of ["# Environment\nYou have been invoked in", "A line nobody has seen before."]) expect(ctxParts("system", text).map((p) => p.cat)).toEqual(["inject"]);
    for (const text of ["# Environment\nYou have been invoked in", "<local-command-stdout>Set model</local-command-stdout>", "[SUGGESTION MODE: Suggest what the user might type]"]) {
      expect(ctxParts("user", text).map((p) => p.cat)).toEqual(["inject"]);
    }
    expect(ctxParts("user", "Fix the [SUGGESTION MODE: text").map((p) => p.cat)).toEqual(["user"]);
  });
});

test("a tool the model has to search for is not carried for nothing", () => {
  const { tools } = ctxEnvelope({ tools: [{ name: "Bash" }, { name: "mcp__docs__get", defer_loading: true }] }, "anthropic");
  expect(tools.map((t: any) => t.deferred)).toEqual([false, true]);
});
