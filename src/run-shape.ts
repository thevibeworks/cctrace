import type { TracePair } from "./types";
import { ctxTextCat } from "./context";
import { openaiTools } from "./dialects/openai";
import { midRunSaid, responseBlocks, threadPrevId, turnSnippet } from "./session";
import { toolWeight, type Weight } from "./shape";

// The acts of a run, one model call at a time, for the strip the runs page
// draws (src/shape.ts folds and draws it). Only the main conversation
// counts, as in ccx: a subagent's calls are its own, and the client's side
// calls (titles, probes, web search) are nobody's.

type Act = "u" | Weight;

export function createShapeAcc() {
  const acts: Act[] = [];
  let lastAsk = "";
  return {
    acts,
    add(pair: TracePair) {
      const body = pair.request?.body as any;
      if (!body || typeof body !== "object" || !pair.response || pair.response.status >= 400) return;
      const headers = (pair.request.headers || {}) as Record<string, string>;
      if (headers["x-claude-code-agent-id"]) return;
      // Codex sends its tools as an item of the input, not beside it.
      if (openaiTools(body).length < 2 && !threadPrevId(pair)) return;
      const ask = humanAsk(body);
      // A retry, or a call that only adds context, sends the same words again.
      if (ask && ask !== lastAsk) acts.push("u");
      lastAsk = ask;
      for (const b of responseBlocks(pair) || []) {
        if (!b) continue;
        if (b.type === "text" && b.text) acts.push(1);
        else if (b.type === "tool_use" || b.type === "server_tool_use") acts.push(toolWeight(b.name || "", b.input));
      }
    },
  };
}

/** What the human said in the message this request adds; "" when it adds
 * tool results or the harness's own text. */
function humanAsk(body: any): string {
  const list = Array.isArray(body.messages) ? body.messages : Array.isArray(body.input) ? body.input : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (!m) continue;
    if (m.role === "system" || m.role === "developer") {
      const said = midRunSaid(typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content);
      if (said) return said;
      continue;
    }
    if (m.role !== "user" || m.type === "function_call_output") return "";
    const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : Array.isArray(m.content) ? m.content : [];
    const typed = midRunSaid(blocks);
    if (typed) return typed;
    if (blocks.some((b: any) => b?.type === "tool_result")) return "";
    const own = blocks.filter((b: any) => typeof b?.text === "string" && ctxTextCat(b.text) === "user").map((b: any) => ({ type: "text", text: b.text }));
    const said = own.length ? turnSnippet(own) : "";
    if (said) return said;
    // codex sends its context as user messages of their own; look past them.
  }
  return "";
}
