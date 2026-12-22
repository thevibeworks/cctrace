// A synthetic message-thread session (Claude Code >= 2.1.289, beta
// message-threads-2026-08-12), built from OBSERVED wire shapes only — every
// id, path and text below is made up. Real 2.1.337 bodies carry home dirs,
// cwd, git state and identity strings; none of that belongs in a fixture.
//
// The shapes: a `create` carries system + tools + the full history; a
// `continue` carries `thread: {type: "continue", previous_message_id}`,
// a single billing-header system block, no tools, and only the messages
// new since the response it names (tool_result deltas, role:"system"
// harness notes). Response ids ride the SSE message_start.
//
// Wire order (main = the session's conversation):
//   m1  main create              -> Bash
//   m2  main continue(m1)        -> Agent dispatch (Explore)
//   a1  Agent subagent create    -> Read
//   a2  Agent subagent continue  -> answer
//   m3  main continue(m2)        -> Workflow (script)
//   m4  main continue(m3)        <- "launched in background" result
//   w1  workflow-subagent create -> Bash
//   s1  summary-extraction side query: no thread, the full history re-sent
//   w2  workflow-subagent continue
//   m5  main continue(m4)        <- <task-notification> closes the Workflow
//   m6  main create, a REPLAY after a gap: the whole history re-sent
//   m7  main continue(m6)
//   m8  main continue of a response not in this trace (unresolvable)

export const SID = "5e551011-0000-4000-8000-00000000c0de";
const BILLING = { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.337.synthetic; cc_entrypoint=cli;" };
const REMINDER = "<system-reminder>\nAs you answer the user's questions, you can use the following context:\n# claudeMd\nSynthetic project notes. " + "n".repeat(600) + "\n</system-reminder>";

const MAIN_SYSTEM = [
  BILLING,
  { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude.", cache_control: { type: "ephemeral" } },
  { type: "text", text: "# Synthetic system prompt\n" + "s".repeat(4000) },
];
const tool = (name: string, extra = 0) => ({
  name,
  description: "Synthetic " + name + " tool. " + "d".repeat(400 + extra),
  input_schema: { type: "object", properties: { arg: { type: "string" } } },
});
const MAIN_TOOLS = [tool("Bash"), tool("Read"), tool("Agent", 200), tool("Workflow", 200)];

type Block = Record<string, unknown>;
let clock = 1_800_000_000;

/** SSE for an assistant reply, id in message_start (the shape mitm stores in bodyRaw). */
function sse(id: string, blocks: Block[], usage: { input: number; read: number; write: number; output: number }): string {
  const ev: unknown[] = [
    { type: "message_start", message: { model: "claude-opus-5-5", id, type: "message", role: "assistant", content: [],
      usage: { input_tokens: usage.input, cache_read_input_tokens: usage.read, cache_creation_input_tokens: usage.write, output_tokens: 1 } } },
  ];
  blocks.forEach((b, index) => {
    if (b.type === "tool_use") {
      ev.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
      ev.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
    } else {
      ev.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      ev.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: b.text } });
    }
    ev.push({ type: "content_block_stop", index });
  });
  ev.push({ type: "message_delta", delta: { stop_reason: "end_turn" },
    usage: { input_tokens: usage.input, cache_read_input_tokens: usage.read, cache_creation_input_tokens: usage.write, output_tokens: usage.output } });
  ev.push({ type: "message_stop" });
  return ev.map((e) => "event: " + (e as { type: string }).type + "\ndata: " + JSON.stringify(e) + "\n").join("\n");
}

interface PairOpts {
  id: string;
  body: Record<string, unknown>;
  reply: Block[];
  cls: [string, string];
  agent?: { id: string; type: string };
  usage?: { input: number; read: number; write: number; output: number };
  status?: number;
  gap?: number;
}

function pair(o: PairOpts): any {
  clock += o.gap ?? 10;
  const headers: Record<string, string> = {
    "anthropic-beta": "claude-code-20250219,message-threads-2026-08-12,interleaved-thinking-2025-05-14",
    "x-claude-code-session-id": SID,
    "x-claude-code-request-class": o.cls[0],
    "x-claude-1p-request-class": o.cls[1],
  };
  if (o.agent) {
    headers["x-claude-code-agent-id"] = o.agent.id;
    headers["x-claude-code-agent-type"] = o.agent.type;
  }
  const rid = "msg_synth_" + o.id;
  return {
    id: "synth-" + o.id,
    client: "claude",
    request: {
      timestamp: clock,
      method: "POST",
      url: "https://api.anthropic.com/v1/messages?beta=true",
      headers,
      body: {
        model: "claude-opus-5-5",
        max_tokens: 64000,
        stream: true,
        metadata: { user_id: JSON.stringify({ device_id: "synthetic-device", session_id: SID }) },
        ...o.body,
      },
    },
    response: {
      timestamp: clock + 2,
      status: o.status ?? 200,
      headers: { "content-type": "text/event-stream" },
      bodyRaw: sse(rid, o.reply, o.usage ?? { input: 6, read: 9000, write: 400, output: 120 }),
    },
    duration: 2000,
    loggedAt: "2026-12-07T00:00:00.000Z",
  };
}

const user = (...content: unknown[]) => ({ role: "user", content });
const text = (t: string) => ({ type: "text", text: t });
const result = (id: string, content: string) => ({ type: "tool_result", tool_use_id: id, content });
const use = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input });
const create = (system: unknown, tools: unknown, messages: unknown[]) => ({ system, tools, messages, thread: { type: "create" } });
const cont = (prev: string, messages: unknown[]) => ({ system: [BILLING], messages, thread: { type: "continue", previous_message_id: "msg_synth_" + prev } });

export interface ThreadFixtureOpts {
  /** Launch a second Workflow beside the first, so two are open when the workflow subagent starts. */
  overlappingWorkflows?: boolean;
  /** Start the workflow subagent only after the notification closed the Workflow. */
  lateWorkflowAgent?: boolean;
}

/** The fixture's pairs in wire order, plus the reply blocks keyed by step (for window assertions). */
export function threadFixture(opts: ThreadFixtureOpts = {}): { pairs: any[]; reply: Record<string, Block[]> } {
  clock = 1_800_000_000;
  const reply: Record<string, Block[]> = {
    m1: [text("I'll look at the report code first."), use("tu_m1", "Bash", { command: "ls src" })],
    m2: [use("tu_agent", "Agent", { description: "find the table renderer", prompt: "Find where the report page renders its table.", subagent_type: "Explore" })],
    a1: [use("tu_a1", "Read", { file_path: "src/report.ts" })],
    a2: [text("renderTable in src/report.ts renders it.")],
    m3: opts.overlappingWorkflows
      ? [use("tu_wf", "Workflow", { script: "export default async () => 'export'" }), use("tu_wf2", "Workflow", { script: "export default async () => 'docs'" })]
      : [use("tu_wf", "Workflow", { script: "export default async () => 'export'" })],
    m4: [text("The workflow is running; I will wait for it.")],
    w1: [use("tu_w1", "Bash", { command: "bun test" })],
    s1: [text("Summary: the user wants a CSV export of the report table.")],
    w2: [text("Exporter written; 3 tests pass.")],
    m5: [text("The CSV export is done.")],
    m6: [use("tu_m6", "Edit", { file_path: "src/export.ts", old_string: "a", new_string: "b" })],
    m7: [text("Header row added.")],
    m8: [text("You're welcome.")],
  };
  const first = user(text(REMINDER), text("Add a CSV export to the report page."));
  const m2msgs = [user(result("tu_m1", "report.ts\nexport.ts\n" + "f".repeat(2000))), { role: "system", content: "Only you see that command's output. Summarize anything relevant." }];
  const m3msgs = [user(result("tu_agent", "renderTable in src/report.ts renders it."))];
  const m4msgs = [user(result("tu_wf", "Workflow launched in background. Task ID: wsynth01"))];
  const m5msgs = [
    user(text("Continue.")),
    { role: "system", content: "[SYSTEM NOTIFICATION - NOT USER INPUT] This is an automated background-task event.\n<task-notification>\n<task-id>wsynth01</task-id>\n<tool-use-id>tu_wf</tool-use-id>\n<status>completed</status>\n<summary>Workflow finished</summary>\n</task-notification>" },
  ];
  const asst = (k: string) => ({ role: "assistant", content: reply[k] });
  // The full history through m4's reply — what the side query re-sends.
  const thruM4 = [first, asst("m1"), ...m2msgs, asst("m2"), ...m3msgs, asst("m3"), ...m4msgs, asst("m4")];
  const thruM5 = [...thruM4, ...m5msgs, asst("m5")];

  const main = { cls: ["main", "main"] as [string, string] };
  const ex = { agent: { id: "agent-explore-synth", type: "Explore" }, cls: ["subagent", "blocking-subagent"] as [string, string] };
  const wf = { agent: { id: "agent-workflow-synth", type: "workflow-subagent" }, cls: ["workflow", "background-task"] as [string, string] };
  const AGENT_SYSTEM = [BILLING, { type: "text", text: "You are an agent for Claude Code. cc_is_subagent=true " + "a".repeat(1500) }];

  const pairs: any[] = [
    pair({ id: "m1", ...main, body: create(MAIN_SYSTEM, MAIN_TOOLS, [first]), reply: reply.m1!, usage: { input: 6, read: 0, write: 3200, output: 80 } }),
    pair({ id: "m2", ...main, body: cont("m1", m2msgs), reply: reply.m2!, usage: { input: 6, read: 3200, write: 700, output: 90 } }),
    pair({ id: "a1", ...ex, body: create(AGENT_SYSTEM, [tool("Read"), tool("Bash")], [user(text(REMINDER), text("Find where the report page renders its table."))]), reply: reply.a1! }),
    pair({ id: "a2", ...ex, body: cont("a1", [user(result("tu_a1", "export function renderTable() {}"))]), reply: reply.a2! }),
    pair({ id: "m3", ...main, body: cont("m2", m3msgs), reply: reply.m3!, usage: { input: 6, read: 3900, write: 60, output: 70 } }),
    pair({ id: "m4", ...main, body: cont("m3", m4msgs), reply: reply.m4!, usage: { input: 6, read: 3960, write: 50, output: 40 } }),
  ];
  const w1 = () => pair({ id: "w1", ...wf, body: create([BILLING, { type: "text", text: "You are a workflow agent. " + "w".repeat(800) }], [tool("Bash")], [user(text("Write the CSV exporter and its test."))]), reply: reply.w1! });
  const s1 = () => pair({ id: "s1", cls: ["auxiliary", "summary-extraction"], body: { system: MAIN_SYSTEM, tools: MAIN_TOOLS, messages: [...thruM4, user(text("Summarize the conversation so far."))] }, reply: reply.s1! });
  const w2 = () => pair({ id: "w2", ...wf, body: cont("w1", [user(result("tu_w1", "3 pass"))]), reply: reply.w2! });
  const m5 = () => pair({ id: "m5", ...main, body: cont("m4", m5msgs), reply: reply.m5!, usage: { input: 6, read: 4010, write: 90, output: 30 } });
  // Timestamps follow construction order.
  if (opts.lateWorkflowAgent) pairs.push(s1(), m5(), w1(), w2());
  else pairs.push(w1(), s1(), w2(), m5());
  pairs.push(
    pair({ id: "m6", ...main, gap: 900, body: create(MAIN_SYSTEM, MAIN_TOOLS, [...thruM5, user(text("Now add a header row."))]), reply: reply.m6!, usage: { input: 6, read: 0, write: 4200, output: 60 } }),
    pair({ id: "m7", ...main, body: cont("m6", [user(result("tu_m6", "ok"))]), reply: reply.m7!, usage: { input: 6, read: 4200, write: 30, output: 20 } }),
    pair({ id: "m8", ...main, body: { system: [BILLING], messages: [user(text("Thanks"))], thread: { type: "continue", previous_message_id: "msg_synth_not_in_this_trace" } }, reply: reply.m8! }),
  );
  return { pairs, reply };
}
