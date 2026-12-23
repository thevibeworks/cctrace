import { describe, test, expect } from "bun:test";
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { buildSession, mainThread, pairIndex, responseMessageId, threadPrevId, responseBlocks } from "../src/session";
import { ctxEffectiveBody, contextComposition, contextTimeline, contextItems } from "../src/context";
import { createFold } from "../src/fold";
import { planDecisions, stubPair } from "../src/compact";
import { createLiveBodies } from "../src/live-bodies";
import { diagnoseSession } from "../src/doctor";
import { categorizeUrl } from "../src/categorize";
import { wireTables } from "../src/clients";
import { renderSnapshot, getLiveHtml } from "../src/ui";
import { bootSnapshotPage, bootPage } from "./dom-stub";
import { threadFixture } from "./fixtures/threads";

// Message threads (Claude Code >= 2.1.289): most requests are `continue`s
// that carry only their delta. These tests pin the thread model: grouping,
// chain arithmetic, materialized windows, folds, doctor and the page. The
// fixture is synthetic (tests/fixtures/threads.ts documents its shapes).

const WIRE = wireTables();
const byId = (pairs: any[]) => Object.fromEntries(pairs.map((p) => [p.id.replace("synth-", ""), p]));
const fresh = () => threadFixture();

describe("message threads: grouping", () => {
  test("the main conversation is ONE chat thread: continues never split it", () => {
    const { pairs } = fresh();
    const { threads } = buildSession(pairs, WIRE);
    const chats = threads.filter((t: any) => t.kind === "chat");
    expect(chats).toHaveLength(1);
    expect(mainThread(threads)).toBe(chats[0]);
    expect(chats[0].pairIds).toEqual(["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8"].map((k) => "synth-" + k));
    // main + Agent subagent + workflow subagent + side query
    expect(threads).toHaveLength(4);
  });

  test("turns come from the materialized spine; every reply lands at its chain index", () => {
    const { pairs } = fresh();
    const main = mainThread(buildSession(pairs, WIRE).threads);
    expect(main.turns).toHaveLength(16);
    const at: Record<string, number> = {};
    main.turns.forEach((t: any, i: number) => { if (t.pairId) at[t.pairId.replace("synth-", "")] = i; });
    expect(at).toEqual({ m1: 1, m2: 4, m3: 6, m4: 8, m5: 11, m6: 13, m7: 15 });
    expect(main.tools.map((t: any) => t.name)).toEqual(["Bash", "Read", "Agent", "Workflow"]);
    expect(main.system).toHaveLength(3);
  });

  test("a full-history side query becomes a utility thread, never the main spine", () => {
    const { pairs } = fresh();
    const { threads } = buildSession(pairs, WIRE);
    const side = threads.find((t: any) => t.pairIds.includes("synth-s1"));
    expect(side.kind).toBe("utility");
    expect(side.label).toBe("summary extraction");
    expect(side.pairIds).toEqual(["synth-s1"]);
  });

  test("side queries are one-shot calls: a second one is neither unplaced nor superseded", () => {
    const { pairs } = fresh();
    const at = pairs.findIndex((p) => p.id === "synth-s1");
    const s2 = structuredClone(pairs[at]);
    s2.id = "synth-s2";
    s2.request.timestamp += 1;
    const msgs = s2.request.body.messages;
    msgs[msgs.length - 1] = { role: "user", content: [{ type: "text", text: "Summarize the work so far for a status line." }] };
    s2.response.bodyRaw = s2.response.bodyRaw.replaceAll("msg_synth_s1", "msg_synth_s2").replace("Summary: the user wants", "Status: the user asked for");
    pairs.splice(at + 1, 0, s2);
    const side = buildSession(pairs, WIRE).threads.find((t: any) => t.pairIds.includes("synth-s1"));
    expect(side.kind).toBe("utility");
    expect(side.pairIds).toEqual(["synth-s1", "synth-s2"]);
    expect(side.unattributed).toEqual([]);
    expect(side.rewound).toEqual([]);
    expect(side.usage.unattributed).toBe(0);
  });

  test("the Agent subagent links to its dispatch through its materialized first message", () => {
    const { pairs } = fresh();
    const { threads } = buildSession(pairs, WIRE);
    const main = mainThread(threads);
    const agent = threads.find((t: any) => t.pairIds.includes("synth-a1"));
    expect(agent.kind).toBe("agent");
    expect(agent.pairIds).toEqual(["synth-a1", "synth-a2"]);
    expect(agent.turns).toHaveLength(4);
    expect(agent.agentOf).toEqual({ thread: main.key, toolUseId: "tu_agent", agentType: "Explore", description: "find the table renderer" });
  });

  test("a workflow subagent links to the ONE Workflow call open across its first request", () => {
    const { pairs } = fresh();
    const { threads } = buildSession(pairs, WIRE);
    const main = mainThread(threads);
    const wf = threads.find((t: any) => t.pairIds.includes("synth-w1"));
    expect(wf.kind).toBe("agent");
    expect(wf.pairIds).toEqual(["synth-w1", "synth-w2"]);
    expect(wf.agentOf).toEqual({ thread: main.key, toolUseId: "tu_wf", agentType: "workflow-subagent", description: "" });
    expect(wf.label).toMatch(/^\[workflow-subagent\] /);
  });

  test("two Workflow calls open at once leave the workflow subagent unlinked, labeled from its header", () => {
    const { pairs } = threadFixture({ overlappingWorkflows: true });
    const wf = buildSession(pairs, WIRE).threads.find((t: any) => t.pairIds.includes("synth-w1"));
    expect(wf.agentOf).toBeUndefined();
    expect(wf.kind).toBe("agent");
    expect(wf.label).toMatch(/^\[workflow-subagent\] \d+ turns$/);
  });

  test("a workflow subagent that starts after the Workflow's task-notification stays unlinked", () => {
    const { pairs } = threadFixture({ lateWorkflowAgent: true });
    const wf = buildSession(pairs, WIRE).threads.find((t: any) => t.pairIds.includes("synth-w1"));
    expect(wf.agentOf).toBeUndefined();
  });

  test("a continue whose predecessor is not in the trace stays in its session's thread, unplaced", () => {
    const { pairs } = fresh();
    const main = mainThread(buildSession(pairs, WIRE).threads);
    expect(main.pairIds).toContain("synth-m8");
    expect(main.unattributed).toEqual(["synth-m8"]);
    // Two unresolved chains (m7's create and m8's predecessor both missing)
    // with no conversation to join gather in ONE thread, never one per request.
    const { pairs: lone } = fresh();
    const m = byId(lone);
    const solo = [m.m7, m.m8];
    const { threads } = buildSession(solo, WIRE);
    expect(threads).toHaveLength(1);
  });

  test("a trace that opens mid-thread keeps the unresolved head with its conversation", () => {
    const { pairs } = fresh();
    const m = byId(pairs);
    // m1 (the create) is gone: m2..m5 chain to nothing on the page, then the replay arrives.
    const cut = pairs.filter((p) => p !== m.m1);
    const chats = buildSession(cut, WIRE).threads.filter((t: any) => t.kind === "chat");
    expect(chats).toHaveLength(1);
    expect(chats[0].pairIds).toContain("synth-m2");
    expect(chats[0].pairIds).toContain("synth-m7");
  });
});

describe("message threads: windows", () => {
  test("a continue's window is the chain: create + each reply + each delta, blocks shared", () => {
    const { pairs, reply } = fresh();
    const m = byId(pairs);
    const pairOf = pairIndex(pairs);
    expect(responseMessageId(m.m1)).toBe("msg_synth_m1");
    expect(threadPrevId(m.m2)).toBe("msg_synth_m1");
    expect(threadPrevId(m.m1)).toBe("");
    const eff = ctxEffectiveBody(m.m4, pairOf);
    expect(eff.threadFrom).toBe("synth-m1");
    const msgs = eff.body.messages;
    expect(msgs.map((x: any) => x.role)).toEqual(["user", "assistant", "user", "system", "assistant", "user", "assistant", "user"]);
    // The request bodies' message objects, by identity — never copies.
    expect(msgs[0]).toBe(m.m1.request.body.messages[0]);
    expect(msgs[2]).toBe(m.m2.request.body.messages[0]);
    expect(msgs[3]).toBe(m.m2.request.body.messages[1]);
    expect(msgs[7]).toBe(m.m4.request.body.messages[0]);
    expect(msgs[1].content).toEqual(reply.m1);
    // A later window extends the earlier one with the same objects.
    const next = ctxEffectiveBody(m.m5, pairOf).body.messages;
    for (let i = 0; i < msgs.length; i++) expect(next[i]).toBe(msgs[i]);
    // System and tools come from the create: a continue carries only the billing block.
    expect(eff.body.system).toBe(m.m1.request.body.system);
    expect(eff.body.tools).toBe(m.m1.request.body.tools);
  });

  test("a continue that re-sends tools changes them from there on", () => {
    const { pairs } = fresh();
    const m = byId(pairs);
    const tools = [...m.m1.request.body.tools, { name: "Edit", description: "x", input_schema: {} }];
    m.m3.request.body.tools = tools;
    const pairOf = pairIndex(pairs);
    expect(ctxEffectiveBody(m.m2, pairOf).body.tools).toHaveLength(4);
    expect(ctxEffectiveBody(m.m3, pairOf).body.tools).toBe(tools);
    expect(ctxEffectiveBody(m.m5, pairOf).body.tools).toBe(tools);
  });

  test("composition rises across the main steps; an unresolved continue has none, never its delta's", () => {
    const { pairs } = fresh();
    const pairOf = pairIndex(pairs);
    const main = mainThread(buildSession(pairs, WIRE).threads);
    const tl = contextTimeline(main.pairIds.map(pairOf), main.compactions, pairOf);
    const steps = tl.steps.filter((s: any) => s.sums);
    expect(steps.map((s: any) => s.pairId.replace("synth-", ""))).toEqual(["m1", "m2", "m3", "m4", "m5", "m6", "m7"]);
    for (let i = 1; i < steps.length; i++) expect(steps[i].est).toBeGreaterThan(steps[i - 1].est);
    expect(steps.every((s: any) => s.sums.system > 1000 && s.sums.tools > 400)).toBe(true);
    const m8 = tl.steps.find((s: any) => s.pairId === "synth-m8");
    expect(m8.sums).toBeNull();
    expect(m8.unresolved).toBe(true);
    expect(tl.steps.find((s: any) => s.pairId === "synth-m5").threadFrom).toBe("synth-m1");
    expect(tl.steps.find((s: any) => s.pairId === "synth-m7").threadFrom).toBe("synth-m6");
    expect(tl.steps.find((s: any) => s.pairId === "synth-m6").threadFrom).toBeUndefined();
    expect(contextComposition(pairOf("synth-m8"), pairOf)).toBeNull();
    // Without a resolver nothing can be derived — and the delta is not passed off as the window.
    expect(contextComposition(threadFixture().pairs[1])).toBeNull();
    // No compaction is invented at the replay create.
    expect(tl.steps.some((s: any) => s.mark)).toBe(false);
    expect(main.compactions).toEqual([]);
  });

  test("contextItems walks the materialized window", () => {
    const { pairs } = fresh();
    const pairOf = pairIndex(pairs);
    const items = contextItems(pairOf("synth-m3"), pairOf);
    expect(items.cats.tools).toHaveLength(4);
    expect(items.cats.toolResult.map((i: any) => i.toolName)).toEqual(["Bash", "Agent"]);
  });

  test("a chain's added-up sums equal its materialized window's, step for step", () => {
    const { pairs } = fresh();
    const m = byId(pairs);
    // A mid-thread tool change and an image in a delta exercise every field.
    m.m3.request.body.tools = [...m.m1.request.body.tools, { name: "Edit", description: "e".repeat(300), input_schema: {} }];
    m.m4.request.body.messages[0].content.push({ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } });
    const ROOT: Record<string, string> = { m2: "synth-m1", m3: "synth-m1", m4: "synth-m1", m5: "synth-m1", m7: "synth-m6", a2: "synth-a1", w2: "synth-w1" };
    const pairOf = pairIndex(pairs);
    for (const p of pairs) {
      if (!threadPrevId(p) || p.id === "synth-m8") continue;
      const added = contextComposition(p, pairOf);
      // The same window, read as one full-history body.
      const { thread, ...whole } = ctxEffectiveBody(p, pairOf).body;
      const read = contextComposition({ ...p, request: { ...p.request, body: whole } });
      const { threadFrom, ...sums } = added;
      expect(sums).toEqual(read);
      expect(threadFrom).toBe(ROOT[p.id.replace("synth-", "")]);
    }
    expect(contextComposition(m.m4, pairOf).images).toBe(1);
    expect(contextComposition(m.m5, pairOf).toolCount).toBe(5);
    expect(contextComposition(m.m2, pairOf).toolCount).toBe(4);
  });

  test("a 400-step chain of large windows shares its blocks: one array per step, no copies", () => {
    const sid = JSON.stringify({ session_id: "5e551011-0000-4000-8000-0000000c4a1e" });
    const sse = (id: string, text: string) =>
      'event: message_start\ndata: {"type":"message_start","message":{"id":"' + id + '","model":"claude-opus-5-5","usage":{"input_tokens":5,"output_tokens":1}}}\n\n' +
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"' + text + '"}}\n\n';
    const mk = (i: number, body: any) => ({
      id: "c" + i, client: "claude",
      request: { timestamp: 1000 + i, method: "POST", url: "https://api.anthropic.com/v1/messages", headers: {}, body: { model: "claude-opus-5-5", metadata: { user_id: sid }, ...body } },
      response: { timestamp: 1000.5 + i, status: 200, headers: {}, bodyRaw: sse("msg_c" + i, "step " + i + " " + "r".repeat(400)) },
      duration: 500, loggedAt: "x",
    });
    const N = 400;
    const pairs: any[] = [mk(0, { system: [{ type: "text", text: "S".repeat(8000) }], tools: [], messages: [{ role: "user", content: "start" }], thread: { type: "create" } })];
    for (let i = 1; i <= N; i++) {
      pairs.push(mk(i, { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t" + i, content: "x".repeat(1000) }] }], thread: { type: "continue", previous_message_id: "msg_c" + (i - 1) } }));
    }
    const pairOf = pairIndex(pairs);
    Bun.gc(true);
    const before = process.memoryUsage().heapUsed;
    let est = 0;
    for (const p of pairs) est = contextComposition(p, pairOf).est;
    Bun.gc(true);
    const grew = process.memoryUsage().heapUsed - before;
    expect(est).toBeGreaterThan(100_000); // the last window is ~100k tokens
    const last = ctxEffectiveBody(pairs[N], pairOf).body.messages;
    expect(last).toHaveLength(1 + 2 * N);
    for (let i = 1; i <= N; i++) expect(last[2 * i]).toBe(pairs[i].request.body.messages[0]);
    const mid = ctxEffectiveBody(pairs[N / 2], pairOf).body.messages;
    for (let i = 0; i < mid.length; i++) expect(last[i]).toBe(mid[i]);
    // Copying would hold ~N/2 windows of ~550 KB each (>100 MB); sharing holds pointers.
    expect(grew).toBeLessThan(40 * 1024 * 1024);
    // A deep chain resolves without recursion.
    const deep = pairs.slice();
    for (let i = N + 1; i <= N + 3000; i++) deep.push(mk(i, { messages: [], thread: { type: "continue", previous_message_id: "msg_c" + (i - 1) } }));
    const deepOf = pairIndex(deep);
    expect(ctxEffectiveBody(deep[deep.length - 1], deepOf).body).not.toBeNull();
  });

  test("memos never ride a pair into a serialized page", () => {
    const { pairs } = fresh();
    buildSession(pairs, WIRE);
    const pairOf = pairIndex(pairs);
    for (const p of pairs) contextComposition(p, pairOf);
    for (const p of pairs) {
      const json = JSON.stringify(p);
      expect(json).not.toContain("_ctxBody");
      expect(json).not.toContain("_rid");
    }
  });
});

describe("message threads: folds keep the chain derivable, or say it is not", () => {
  const categorize = (url: string, client?: string) => categorizeUrl(url, client, WIRE);
  const traceFile = (pairs: any[]) => {
    const dir = mkdtempSync(join(tmpdir(), "cctrace-threads-"));
    const path = join(dir, "trace-threads.jsonl");
    writeFileSync(path, pairs.map((p) => JSON.stringify(p)).join("\n") + "\n");
    return path;
  };
  const compositions = (pairs: any[]) => {
    const pairOf = pairIndex(pairs);
    const main = mainThread(buildSession(pairs, WIRE).threads);
    return main.pairIds.map((id: string) => {
      const c = contextComposition(pairOf(id), pairOf);
      return c ? c.est : null;
    });
  };

  // Every main and agent step's sums, keyed by pair id (null = none).
  const allSteps = (pairs: any[]) => {
    const pairOf = pairIndex(pairs);
    const out: Record<string, unknown> = {};
    for (const t of buildSession(pairs, WIRE).threads) {
      if (t.kind === "utility") continue;
      for (const id of t.pairIds) {
        const c = contextComposition(pairOf(id), pairOf);
        out[id] = c ? { sums: c.sums, histLen: c.histLen, toolCount: c.toolCount } : null;
      }
    }
    return out;
  };

  test("the render fold spends its budget on side bodies first; every main step still composes", async () => {
    const { pairs } = fresh();
    const want = compositions(threadFixture().pairs);
    // Room for the thread bodies, not for the side query on top of them.
    const threadBytes = pairs.filter((p) => p.request.body.thread).reduce((n, p) => n + JSON.stringify(p.request.body).length, 0);
    const fold = createFold({ categorize, wire: WIRE, bodyBytes: threadBytes + 1000 });
    await fold.addFile(traceFile(pairs));
    const out = fold.finish().pairs;
    const m = byId(out);
    expect(m.s1.request.body._cctrace_stub).toBe(1);
    for (const k of ["m2", "m3", "m4", "m5", "m7", "a2", "w2"]) expect(m[k].request.body._cctrace_stub).toBeUndefined();
    expect(compositions(out)).toEqual(want);
    expect(buildSession(out, WIRE).threads.map((t: any) => t.pairIds)).toEqual(buildSession(threadFixture().pairs, WIRE).threads.map((t: any) => t.pairIds));
  });

  test("a create the replay superseded still derives through its keeper", async () => {
    const { pairs } = fresh();
    const want = compositions(threadFixture().pairs);
    const fold = createFold({ categorize, wire: WIRE, bodyBytes: Infinity });
    await fold.addFile(traceFile(pairs));
    const m = byId(fold.finish().pairs);
    expect(m.m1.request.body.kind).toBe("superseded");
    // Continues are deltas: nothing re-sends them, so nothing supersedes them.
    for (const k of ["m2", "m3", "m4", "m5", "m7"]) expect(m[k].request.body._cctrace_stub).toBeUndefined();
    expect(compositions(Object.values(m).sort((a: any, b: any) => a.request.timestamp - b.request.timestamp))).toEqual(want);
  });

  test("with no budget left every step in the trace keeps its exact sums; only its window's items go", async () => {
    const { pairs } = fresh();
    const want = allSteps(threadFixture().pairs);
    const fold = createFold({ categorize, wire: WIRE, bodyBytes: 0 });
    await fold.addFile(traceFile(pairs));
    const out = fold.finish().pairs;
    const m = byId(out);
    // Every thread body folded: creates keep their composition, continues their delta.
    for (const k of ["m2", "m3", "m4", "m5", "m7", "m8", "a2", "w2"]) {
      expect(m[k].request.body._cctrace_stub).toBe(1);
      expect(m[k].request.body.delta).toBeDefined();
    }
    expect(m.m4.request.body.thread).toEqual({ type: "continue", previous_message_id: "msg_synth_m3" });
    expect(allSteps(out)).toEqual(want);
    const pairOf = pairIndex(out);
    const main = mainThread(buildSession(out, WIRE).threads);
    expect(main.pairIds).toHaveLength(8);
    const tl = contextTimeline(main.pairIds.map(pairOf), main.compactions, pairOf);
    for (const s of tl.steps) {
      if (s.pairId === "synth-m8") {
        // Its predecessor is in no loaded trace: nothing to add up, and never the delta.
        expect(s.sums).toBeNull();
        expect(s.unresolved).toBe(true);
        continue;
      }
      expect(s.sums).not.toBeNull();
      expect(s.stamped).toBe(true);
    }
    expect(tl.steps.find((s: any) => s.pairId === "synth-m5").threadFrom).toBe("synth-m1");
    // The window itself cannot be drawn without the bodies, and says so.
    expect(ctxEffectiveBody(m.m5, pairOf).unresolved).toBe(true);
    expect(contextItems(m.m5, pairOf)).toBeNull();
    expect(tl.steps.some((s: any) => s.mark)).toBe(false);
  });

  test("thread bodies past the budget: every step still has sums, files read newest first", async () => {
    // Split the session across two runs: the newer file carries the
    // continues whose predecessors are in the older one, read second.
    const { pairs } = fresh();
    const want = allSteps(threadFixture().pairs);
    const cut = pairs.findIndex((p) => p.id === "synth-m4");
    const older = traceFile(pairs.slice(0, cut));
    const newer = traceFile(pairs.slice(cut));
    const threadBytes = pairs.filter((p) => p.request.body.thread).reduce((n, p) => n + JSON.stringify(p.request.body).length, 0);
    const fold = createFold({ categorize, wire: WIRE, bodyBytes: Math.floor(threadBytes / 3) });
    await fold.addFile(newer);
    await fold.addFile(older);
    const res = fold.finish();
    expect(res.budgeted).toBeGreaterThan(4);
    const out = res.pairs.sort((a: any, b: any) => a.request.timestamp - b.request.timestamp);
    expect(allSteps(out)).toEqual(want);
  });

  test("the live fold drops side bodies before thread bodies", () => {
    const { pairs } = fresh();
    const threadBytes = pairs.filter((p) => p.request.body.thread).reduce((n, p) => n + Buffer.byteLength(JSON.stringify(p.request.body)), 0);
    const bodies = createLiveBodies(threadBytes + 1000, WIRE);
    const live = structuredClone(pairs);
    for (const p of live) bodies.add(p);
    const m = byId(live);
    expect(m.s1.request.body._cctrace_stub).toBe(1);
    for (const k of ["m2", "m3", "m4", "m5", "m7"]) expect(m[k].request.body._cctrace_stub).toBeUndefined();
    expect(compositions(live)).toEqual(compositions(threadFixture().pairs));
  });

  test("the live fold past its budget: every step keeps its sums, in whatever order the pairs land", () => {
    const want = allSteps(threadFixture().pairs);
    const { pairs } = fresh();
    const threadBytes = pairs.filter((p) => p.request.body.thread).reduce((n, p) => n + Buffer.byteLength(JSON.stringify(p.request.body)), 0);
    for (const order of ["wire", "newest first"]) {
      const live = structuredClone(pairs);
      const bodies = createLiveBodies(Math.floor(threadBytes / 3), WIRE);
      for (const p of order === "wire" ? live : live.slice().reverse()) bodies.add(p);
      expect(live.filter((p: any) => p.request.body._cctrace_stub && p.request.body.delta).length).toBeGreaterThan(3);
      expect(allSteps(live)).toEqual(want);
    }
  });
});

describe("message threads: compact", () => {
  const categorize = (url: string, client?: string) => categorizeUrl(url, client, WIRE);
  // What the Sessions and Context views read off a pair set.
  const reading = (pairs: any[]) => {
    const pairOf = pairIndex(pairs);
    return buildSession(pairs, WIRE).threads.map((t: any) => ({
      key: t.key, kind: t.kind, pairIds: t.pairIds, system: t.system,
      tools: (t.tools || []).map((x: any) => x.name),
      turns: t.turns.map((x: any) => [x.role, x.pairId || "", (x.blocks || []).length]),
      steps: t.pairIds.map((id: string) => contextComposition(pairOf(id), pairOf)?.sums ?? null),
    }));
  };
  const compact = (pairs: any[]) => {
    const dec = planDecisions(pairs, categorize, WIRE);
    return { dec, out: pairs.map((p, i) => (dec.stub.has(i) ? stubPair(p, dec.stub.get(i)!) : p)) };
  };

  test("a side query never keeps a thread's root: every window reads the same after compact", () => {
    // The trace ends before the replay, so the summary extraction carries
    // the longest history of its first message's group — with its own
    // system prompt and tools, as real ones do.
    const build = () => {
      const pairs = threadFixture().pairs.filter((p) => !["synth-m6", "synth-m7", "synth-m8"].includes(p.id));
      const s1 = pairs.find((p) => p.id === "synth-s1");
      s1.request.body.system = [s1.request.body.system[0], { type: "text", text: "You summarize conversations. " + "z".repeat(900) }];
      s1.request.body.tools = [...s1.request.body.tools, { name: "Summarize", description: "q".repeat(1200), input_schema: {} }];
      return pairs;
    };
    const { dec, out } = compact(build());
    for (const keptId of dec.stub.values()) expect(keptId).not.toBe("synth-s1");
    expect(reading(out)).toEqual(reading(build()));
  });

  test("a replay create keeps the create it re-sent; the chain still reads the same", () => {
    const { dec, out } = compact(threadFixture().pairs);
    const m = byId(out);
    expect(m.m1.request.body._cctrace_stub).toBe(1);
    expect(m.m1.request.body.keptPairId).toBe("synth-m6");
    expect([...dec.stub.values()]).toEqual(["synth-m6"]);
    expect(reading(out)).toEqual(reading(threadFixture().pairs));
  });
});

describe("message threads: readers", () => {
  test("doctor diagnoses the latest materialized main window, not the side query", () => {
    const { pairs } = fresh();
    const dx = diagnoseSession(pairs, WIRE)!;
    expect(dx.report.window.pairId).toBe("synth-m7");
    expect(dx.report.window.histLen).toBe(16 - 1);
    const steps = dx.report.session.threads.filter((t: any) => t.kind === "chat");
    expect(steps).toHaveLength(1);
    expect(steps[0].steps).toBe(8);
  });

  test("the page renders the thread model with no runtime errors", () => {
    const { pairs } = fresh();
    const page = bootSnapshotPage(renderSnapshot(pairs));
    page.goto("#/session");
    page.goto("#/context");
    expect(page.errors).toEqual([]);
    const threads = page.fragments.filter((f) => f.id === "threads").pop()!.html;
    expect(threads).toContain("[workflow-subagent]");
    // The latest main step (m8) continues a response that is not in the
    // trace: the context view says so instead of drawing its delta.
    const ctx = page.fragments.filter((f) => f.route === "#/context").map((f) => f.html).join("\n");
    expect(ctx).toContain("Window not on this page");
    expect(ctx).not.toContain("request not loaded");
  });

  test("a step whose thread bodies were folded keeps its sums on the page and says why it cannot draw", async () => {
    const { pairs } = fresh();
    const fold = createFold({ categorize: (url: string, client?: string) => categorizeUrl(url, client, WIRE), wire: WIRE, bodyBytes: 0 });
    const dir = mkdtempSync(join(tmpdir(), "cctrace-threads-"));
    const path = join(dir, "trace-threads.jsonl");
    // Without m8 the latest main step is m7: a folded continue whose chain is all in the trace.
    writeFileSync(path, pairs.filter((p) => p.id !== "synth-m8").map((p) => JSON.stringify(p)).join("\n") + "\n");
    await fold.addFile(path);
    const page = bootSnapshotPage(renderSnapshot(fold.finish().pairs));
    page.goto("#/context");
    expect(page.errors).toEqual([]);
    const ctx = page.fragments.filter((f) => f.route === "#/context").map((f) => f.html).join("\n");
    expect(ctx).toContain("Request body folded");
    expect(ctx).toContain("Its sums were measured before the bytes went");
    expect(ctx).not.toContain("composition cannot be derived");
    expect(ctx).not.toContain("reported usage retained");
  });

  test("a live page follows the thread pair by pair, through live folds", () => {
    const { pairs } = fresh();
    const page = bootPage(getLiveHtml({ liveBodies: "folded" }), { hash: "#/context" });
    const ws = page.sockets[0]!;
    ws.onmessage!({ data: JSON.stringify({ type: "init", pairs: pairs.slice(0, 2) }) });
    // A budget that forces folds while the thread grows.
    const bodies = createLiveBodies(20_000, WIRE);
    for (const p of structuredClone(pairs.slice(0, 2))) bodies.add(p);
    for (const p of pairs.slice(2, 12)) {
      const copy = structuredClone(p);
      const changed = bodies.add(copy);
      ws.onmessage!({ data: JSON.stringify({ type: "pair", pair: copy }) });
      if (changed.length) ws.onmessage!({ data: JSON.stringify({ type: "fold", requests: changed.map((c: any) => ({ id: c.id, body: c.request.body, callInfo: c._ci })) }) });
    }
    page.goto("#/session");
    page.goto("#/context");
    expect(page.errors).toEqual([]);
    const threads = page.fragments.filter((f) => f.id === "threads").pop()!.html;
    expect(threads).toContain("[workflow-subagent]");
  });

  test("responseBlocks of the predecessor is what the window carries as its reply", () => {
    const { pairs } = fresh();
    const m = byId(pairs);
    const w = ctxEffectiveBody(m.m2, pairIndex(pairs)).body.messages;
    expect(w[1]).toEqual({ role: "assistant", content: responseBlocks(m.m1) });
  });
});
